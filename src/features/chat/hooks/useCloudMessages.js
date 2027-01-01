/**
 * A live conversation owns one authoritative, bounded history window, not an
 * accumulating cache of pages admitted at different times. The scoped
 * submission ledger has a separate lifetime and only explicit sends use it.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { getCloud, loadTokens } from '../../../api/cloud-adapter';
import { readCloudConversationScope, useCloudConversationScope } from './useCloudConversationScope';
import { cloudMessageBook, mergeMessageRows, PAGE_LIMIT } from './cloudMessageLedger';
import { earlierWindow, laterWindow, LATEST_WINDOW, LIVE_MESSAGE_POLL_MS, LIVE_MESSAGE_READ_TIMEOUT_MS, RESTORED_PAGE_FETCH_LIMIT, readMessageWindow, refreshWindow } from './cloudMessageWindow';
import { boundedCloudRead } from './cloudReadLifecycle';
import { canQuoteMessage, normalizeQuoteId, resolveReplyPreview, resolveSelectedQuote } from './cloudQuoteProjection';

const emptyView = { key: null, status: 'loading', items: [], actors: [], page: null, error: null, refreshing: false, replyPreviews: new Map() };
const changed = () => ({ success: false, error: 'Conversation unavailable' });
const ACTOR_REFRESH_MS = 60_000;

function createViewLifetime(_viewKey) {
    let active = false, authorized = false, pending = null;
    let selection = LATEST_WINDOW, view = null, following = true;
    let pollEnabled = false, navigationVersion = 0, lastReadAt = 0;
    return {
        isActive: () => active,
        canSend: () => active && authorized,
        getPending: () => pending,
        getSelection: () => selection,
        getView: () => view,
        isFollowing: () => following,
        shouldPoll: () => pollEnabled,
        lastReadAt: () => lastReadAt,
        nextNavigation: (edge, focusId) => ({ version: ++navigationVersion, edge, ...(focusId ? { focusId } : {}) }),
        connect() { active = true; },
        disconnect() {
            active = false;
            authorized = false;
            pending?.controller.abort();
            pending = null;
            view = null;
            pollEnabled = false;
        },
        begin(request) {
            pending?.controller.abort();
            pending = request;
            selection = request.target;
            lastReadAt = Date.now();
        },
        pin(request, target) {
            if (pending !== request) return;
            selection = target;
            request.target = target;
        },
        finish(request) {
            if (pending === request) pending = null;
        },
        commit(nextView, poll) {
            authorized = true;
            pollEnabled = poll;
            view = nextView;
        },
        deny(stopPolling, fallbackLatest) {
            authorized = false;
            view = null;
            if (stopPolling || fallbackLatest) pollEnabled = false;
            if (fallbackLatest) selection = LATEST_WINDOW;
        },
        setFollowing(value) {
            if (active) following = value;
        },
    };
}

export function useCloudMessages(conversationId, firstSequence, draftQuoteId) {
    const scope = useCloudConversationScope(conversationId);
    const currentActorId = scope ? loadTokens().actorId : null;
    const writable = Boolean(scope && currentActorId && firstSequence === undefined);
    const selectedQuoteId = writable ? normalizeQuoteId(draftQuoteId) : null;
    // Draft edits do not remount or move the timeline. The next actual page
    // read verifies the selected ID in the same snapshot, and a late result
    // for a different ID can never be shown as the current selection.
    const requestedQuote = useRef(selectedQuoteId);
    useLayoutEffect(() => { requestedQuote.current = selectedQuoteId; }, [selectedQuoteId]);
    const viewKey = JSON.stringify([scope, conversationId, firstSequence]);
    const cloud = useMemo(() => getCloud(), []);
    const book = useMemo(
        () => cloudMessageBook(writable ? scope : null, conversationId, currentActorId),
        [writable, scope, conversationId, currentActorId],
    );
    const life = useMemo(() => createViewLifetime(viewKey), [viewKey]);
    const operations = useSyncExternalStore(book.subscribe, book.getSnapshot, book.getSnapshot);
    const [loaded, setLoaded] = useState(emptyView);
    const view = loaded.key === viewKey ? loaded : emptyView;

    useLayoutEffect(() => {
        life.connect();
        book.connect();
        return () => {
            life.disconnect();
            book.disconnect();
        };
    }, [life, book]);

    const isCurrent = useCallback(() => life.isActive() && readCloudConversationScope(conversationId) === scope,
        [life, conversationId, scope]);

    const read = useCallback((requested, navigationEdge, navigationFocusId) => {
        if (!isCurrent()) return Promise.resolve();
        // Polls, focus events and manual refresh coalesce. Explicit navigation
        // supersedes the old page; a transport that ignores cancellation still
        // cannot commit it after its request identity changes.
        const pending = life.getPending();
        if (pending && (!requested || (
            pending.target.window === requested.window &&
            pending.target.anchor === requested.anchor &&
            pending.navigationEdge === navigationEdge && pending.navigationFocusId === navigationFocusId
        ))) return pending.promise;
        let target = requested ?? refreshWindow(life.getView(), life.getSelection(), life.isFollowing());
        const previous = life.getView();
        const controller = new AbortController();
        const quoteId = requestedQuote.current;
        const request = { controller, promise: null, target, navigationEdge, navigationFocusId };
        life.begin(request);
        const current = () => isCurrent() && life.getPending() === request && !controller.signal.aborted;
        setLoaded(old => old.key === viewKey && old.status === 'ready'
            ? { ...old, refreshing: true }
            : { ...emptyView, key: viewKey });

        const navigation = navigationEdge
            ? life.nextNavigation(navigationEdge, navigationFocusId)
            : previous?.navigation;

        request.promise = boundedCloudRead(controller, LIVE_MESSAGE_READ_TIMEOUT_MS, async () => {
            try {
                let startedAt = book.stamp();
                const options = () => ({
                    limit: firstSequence === undefined ? PAGE_LIMIT : RESTORED_PAGE_FETCH_LIMIT, replyPreviews: true,
                    ...(quoteId ? { quoteId } : {}),
                    ...(firstSequence === undefined ? target : { cursor: firstSequence }),
                    signal: controller.signal,
                });
                const refreshActors = !previous || Date.now() - previous.actorReadAt >= ACTOR_REFRESH_MS;
                let [envelope, actors] = await Promise.all([
                    cloud.getMessages(conversationId, options()),
                    refreshActors ? cloud.listActors({ signal: controller.signal }) : Promise.resolve(previous.actors),
                ]);
                if (!current()) return;
                if (!scope) throw Error('Sign in to the current account');
                let history = readMessageWindow(envelope, conversationId, target, firstSequence, quoteId);

                let actorReadAt = refreshActors ? Date.now() : previous.actorReadAt;
                const refreshUnknownActors = async () => {
                    if (refreshActors || !previous) return;
                    const known = new Set(actors.map(actor => actor.id));
                    const seen = new Set(previous.items.map(row => row.senderActorId));
                    if (history.items.some(row => !known.has(row.senderActorId) && !seen.has(row.senderActorId))) {
                        actors = await cloud.listActors({ signal: controller.signal });
                        actorReadAt = Date.now();
                    }
                };
                await refreshUnknownActors();
                if (!current()) return;
                // The reader may scroll away while a rolling-tail poll (or
                // its actor lookup) is in flight. Re-read the previously
                // displayed boundary instead of applying a tail that could
                // evict every bubble they were reading.
                if (!requested && target.window === 'latest' && history.page && !life.isFollowing() &&
                    previous?.page?.window === 'latest' && previous.items.length) {
                    target = { window: 'through', anchor: previous.items.at(-1).sequence };
                    life.pin(request, target);
                    startedAt = book.stamp();
                    envelope = await cloud.getMessages(conversationId, options());
                    if (!current()) return;
                    history = readMessageWindow(envelope, conversationId, target, firstSequence, quoteId);
                    await refreshUnknownActors();
                }
                if (!current()) return;
                if (writable) book.reconcile(history.items, startedAt, history.covers, history);
                const missingQuote = Boolean(navigationFocusId && !history.items.some(row =>
                    row.id === navigationFocusId && row.sequence === target.anchor && !row.deletedAt));
                const nextView = {
                    key: viewKey, status: 'ready', ...history, actors, actorReadAt,
                    error: null, refreshing: false,
                    navigation: missingQuote ? { version: navigation.version, edge: 'tail' } : navigation,
                    quoteJumpUnavailable: missingQuote,
                };
                life.commit(nextView, writable && history.page !== null);
                setLoaded(nextView);
            } catch (error) {
                if (!current()) return;
                // A rolling deployment may downgrade the endpoint. Retry
                // latest explicitly; never mislabel a legacy first page as an
                // authoritative historical window.
                const fallbackLatest = firstSequence === undefined && target.window !== 'latest' &&
                    error?.message === 'Cloud server does not support message windows';
                life.deny([401, 403, 404].includes(error?.status), fallbackLatest);
                controller.abort();
                setLoaded({ ...emptyView, key: viewKey, status: 'error', error: error?.message || String(error) });
            } finally {
                life.finish(request);
            }
        }, () => {
            if (!current()) return;
            life.deny(false, false);
            life.finish(request);
            controller.abort();
            setLoaded({ ...emptyView, key: viewKey, status: 'error', error: 'Message history request timed out' });
        });
        return request.promise;
    }, [life, isCurrent, book, cloud, conversationId, firstSequence, scope, viewKey, writable]);

    useEffect(() => {
        let cancelled = false;
        queueMicrotask(() => { if (!cancelled) void read(LATEST_WINDOW); });
        if (firstSequence !== undefined) return () => { cancelled = true; };
        const refresh = (returning = false) => {
            if (life.shouldPoll() && document.visibilityState !== 'hidden' &&
                (returning || Date.now() - life.lastReadAt() >= 1000)) void read();
        };
        const timer = setInterval(() => refresh(), LIVE_MESSAGE_POLL_MS);
        const visibilityChanged = () => {
            if (document.visibilityState !== 'hidden') refresh(true);
        };
        const focus = () => refresh();
        document.addEventListener('visibilitychange', visibilityChanged);
        globalThis.addEventListener('focus', focus);
        return () => {
            cancelled = true;
            clearInterval(timer);
            document.removeEventListener('visibilitychange', visibilityChanged);
            globalThis.removeEventListener('focus', focus);
        };
    }, [life, read, firstSequence]);

    const refetch = useCallback(() => { void read(); }, [read]);
    const setFollowing = useCallback(value => life.setFollowing(value), [life]);
    const earlier = useCallback(() => {
        const target = earlierWindow(life.getView());
        if (!target) return Promise.resolve();
        life.setFollowing(false);
        return read(target, 'tail');
    }, [life, read]);
    const later = useCallback(() => {
        const target = laterWindow(life.getView());
        if (!target) return Promise.resolve();
        life.setFollowing(target.window === 'latest');
        return read(target, target.window === 'latest' ? 'tail' : 'start');
    }, [life, read]);
    const latest = useCallback(() => {
        if (firstSequence !== undefined) return Promise.resolve();
        life.setFollowing(true);
        return read(LATEST_WINDOW, 'tail');
    }, [firstSequence, life, read]);

    const currentViewAllowsSend = useCallback(() => writable && life.canSend() && isCurrent(),
        [writable, life, isCurrent]);

    const selectQuoteMessage = useCallback(id => {
        if (!currentViewAllowsSend()) return null;
        const row = life.getView()?.items.find(message => message.id === id);
        return canQuoteMessage(row) ? normalizeQuoteId(row.id) : null;
    }, [life, currentViewAllowsSend]);

    const jumpToReply = useCallback(sourceId => {
        if (!isCurrent() || firstSequence !== undefined) return Promise.resolve();
        const current = life.getView();
        if (!current?.page) return Promise.resolve();
        const byId = new Map(current.items.filter(row => !row.deletedAt).map(row => [row.id, row]));
        const source = byId.get(sourceId);
        const target = source && resolveReplyPreview(source, byId, current.replyPreviews, current.quoteTarget);
        // No caller-supplied sequence or arbitrary ID becomes a new window:
        // the current authorized reply supplies the exact earlier target.
        if (!target) return Promise.resolve();
        life.setFollowing(false);
        return read({ window: 'through', anchor: target.sequence }, 'focus', target.id);
    }, [firstSequence, life, isCurrent, read]);

    const dispatch = useCallback(payload => {
        if (!currentViewAllowsSend()) throw Error('Conversation unavailable');
        return cloud.sendMessage(conversationId, payload);
    }, [currentViewAllowsSend, cloud, conversationId]);

    const sendMessage = useCallback((content, submission) => {
        if (!currentViewAllowsSend() || typeof content !== 'string' || !content.trim() ||
            (submission?.quotedMessageId != null && !normalizeQuoteId(submission.quotedMessageId))) {
            return Promise.resolve(changed());
        }
        // A deliberate send returns to latest, not a disconnected local bubble
        // appended to a historical page. The original submission remains the
        // only POST and its receipt survives a concurrent older GET.
        if (life.getSelection().window !== 'latest') void latest();
        return book.submit(content.trim(), submission, dispatch);
    }, [book, dispatch, currentViewAllowsSend, life, latest]);

    const retryMessage = useCallback(key => {
        if (!currentViewAllowsSend()) return Promise.resolve(changed());
        if (life.getSelection().window !== 'latest') void latest();
        return book.retry(key, dispatch);
    }, [book, dispatch, currentViewAllowsSend, life, latest]);

    const messages = useMemo(() => {
        if (view.status !== 'ready') return [];
        // Only the live tail receives optimistic/local rows. An earlier
        // snapshot may reconcile an exact receipt, but cannot render a
        // pending operation or falsely remove a receipt outside its coverage.
        const atTail = view.legacy || view.page?.window === 'latest';
        const overlay = writable && atTail ? operations.rows.filter(row =>
            row.sequence < 0 || view.legacy || view.covers(row.sequence)) : [];
        return mergeMessageRows(view.items, overlay);
    }, [view, writable, operations]);
    const actorMap = useMemo(() => new Map(view.actors.map(actor => [actor.id, actor])), [view.actors]);
    const selectedQuote = useMemo(() => resolveSelectedQuote(selectedQuoteId,
        new Map(view.items.filter(row => !row.deletedAt).map(row => [row.id, row])), view.quoteTarget),
    [selectedQuoteId, view.items, view.quoteTarget]);

    return {
        status: view.status,
        refreshing: view.refreshing,
        messages,
        error: view.error,
        page: view.page,
        restoredPage: view.restoredPage,
        legacy: Boolean(view.legacy),
        navigation: view.navigation,
        replyPreviews: view.replyPreviews,
        quoteTarget: view.quoteTarget,
        quoteJumpUnavailable: Boolean(view.quoteJumpUnavailable),
        selectedQuote,
        selectQuoteMessage,
        jumpToReply,
        sendStatus: view.status === 'ready' && writable ? operations.sendStatus : 'idle',
        sendError: view.status === 'ready' && writable ? operations.sendError : null,
        sendMessage,
        retryMessage,
        refetch,
        older: earlier,
        newer: later,
        latest,
        setFollowing,
        actorMap,
        currentActorId,
    };
}

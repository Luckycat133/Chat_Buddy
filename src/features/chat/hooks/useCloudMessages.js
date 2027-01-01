/**
 * Cloud message view: server history and explicitly submitted local
 * operations have different lifetimes. A fresh authorized page replaces
 * history; message receipts/retries remain tied to their original operation.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { getCloud, loadTokens } from '../../../api/cloud-adapter';
import { readCloudConversationScope, useCloudConversationScope } from './useCloudConversationScope';
import { cloudMessageBook, mergeMessageRows, normalizeMessagePage, PAGE_LIMIT } from './cloudMessageLedger';

const emptyView = { key: null, status: 'loading', items: [], actors: [], error: null, refreshing: false };
const changed = () => ({ success: false, error: 'Conversation unavailable' });

function createViewLifetime(_viewKey) {
    let active = false;
    let authorized = false;
    return {
        isActive: () => active,
        canSend: () => active && authorized,
        connect() { active = true; },
        disconnect() { active = false; authorized = false; },
        setAuthorized(value) { authorized = value; },
    };
}

export function useCloudMessages(conversationId, firstSequence) {
    const scope = useCloudConversationScope(conversationId);
    const currentActorId = scope ? loadTokens().actorId : null;
    const writable = Boolean(scope && currentActorId && firstSequence === undefined);
    const viewKey = JSON.stringify([scope, conversationId, firstSequence]);
    const cloud = useMemo(() => getCloud(), []);
    const book = useMemo(
        () => cloudMessageBook(writable ? scope : null, conversationId, currentActorId),
        [writable, scope, conversationId, currentActorId],
    );
    const life = useMemo(() => createViewLifetime(viewKey), [viewKey]);
    const operations = useSyncExternalStore(book.subscribe, book.getSnapshot, book.getSnapshot);
    const [loaded, setLoaded] = useState(emptyView);
    const [reloadToken, setReloadToken] = useState(0);
    const view = loaded.key === viewKey ? loaded : emptyView;

    useLayoutEffect(() => {
        life.connect();
        book.connect();
        return () => {
            life.disconnect();
            book.disconnect();
        };
    }, [life, book]);

    useEffect(() => {
        let ignored = false;
        const startedAt = book.stamp();
        const stillCurrent = () => !ignored && life.isActive() && readCloudConversationScope(conversationId) === scope;
        async function run() {
            try {
                const [messageEnvelope, actorList] = await Promise.all([
                    cloud.getMessages(conversationId, {
                        limit: PAGE_LIMIT,
                        ...(firstSequence !== undefined ? { cursor: firstSequence } : {}),
                    }),
                    cloud.listActors(),
                ]);
                if (!stillCurrent()) return;
                if (!scope) throw Error('Sign in to the current account');
                const items = normalizeMessagePage(messageEnvelope.items, conversationId);
                if (writable) book.reconcile(items, startedAt);
                life.setAuthorized(true);
                setLoaded({ key: viewKey, status: 'ready', items, actors: actorList, error: null, refreshing: false });
            } catch (err) {
                if (!stillCurrent()) return;
                life.setAuthorized(false);
                setLoaded({ ...emptyView, key: viewKey, status: 'error', error: err?.message || String(err) });
            }
        }
        run();
        return () => { ignored = true; };
    }, [cloud, conversationId, firstSequence, reloadToken, book, life, scope, viewKey, writable]);

    const refetch = useCallback(() => {
        if (!life.isActive()) return;
        setLoaded(previous => previous.key === viewKey && previous.status === 'ready'
            ? { ...previous, refreshing: true }
            : { ...emptyView, key: viewKey });
        setReloadToken(token => token + 1);
    }, [life, viewKey]);

    const currentViewAllowsSend = useCallback(() =>
        writable && life.canSend() && readCloudConversationScope(conversationId) === scope,
    [writable, life, conversationId, scope]);

    // A retained callback cannot dispatch using a newer account, backend or
    // view. The shared authenticated transport also fences actual responses.
    const dispatch = useCallback(payload => {
        if (!currentViewAllowsSend()) throw Error('Conversation unavailable');
        return cloud.sendMessage(conversationId, payload);
    }, [currentViewAllowsSend, cloud, conversationId]);

    const sendMessage = useCallback((content, submission) => {
        if (!currentViewAllowsSend() || typeof content !== 'string' || !content.trim()) {
            return Promise.resolve(changed());
        }
        return book.submit(content.trim(), submission, dispatch);
    }, [book, dispatch, currentViewAllowsSend]);

    const retryMessage = useCallback(key => {
        if (!currentViewAllowsSend()) return Promise.resolve(changed());
        return book.retry(key, dispatch);
    }, [book, dispatch, currentViewAllowsSend]);

    const messages = useMemo(() => view.status === 'ready'
        ? mergeMessageRows(view.items, writable ? operations.rows : [])
        : [], [view, writable, operations]);
    const actorMap = useMemo(() => new Map(view.actors.map(actor => [actor.id, actor])), [view.actors]);

    return {
        status: view.status,
        refreshing: view.refreshing,
        messages,
        error: view.error,
        sendStatus: view.status === 'ready' && writable ? operations.sendStatus : 'idle',
        sendError: view.status === 'ready' && writable ? operations.sendError : null,
        sendMessage,
        retryMessage,
        refetch,
        actorMap,
        currentActorId,
    };
}

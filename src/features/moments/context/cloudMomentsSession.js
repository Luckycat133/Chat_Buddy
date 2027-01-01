import { cloudAccountChangedEvent } from '../../../api/cloud-session';
import { readCloudAccountScope } from '../../chat/hooks/useCloudConversationScope';
import { boundedCloudRead } from '../../chat/hooks/cloudReadLifecycle';
import {
    cloudAudience, createCloudInteraction, createCloudMoment, deleteCloudMoment, fetchCloudActorNames,
    fetchCloudMomentFeed, HEART_REACTION, isUuid, mapCloudFeedItem, mapCloudMoment, newClientInteractionKey,
} from '../services/momentsCloudService';
import { buildCloudPendingMomentPost, buildMomentComment } from '../services/momentsPostBuilder';

const LIMIT = 20;
const DEADLINE_MS = 30_000;
const unavailable = () => ({ success: false, error: 'Cloud moments unavailable' });
const denied = error => [401, 403, 404].includes(error?.status);
const unknownWrite = error => !error?.status || error.status >= 500;

/** A feed, draft, and its writes belong to one in-memory account/backend
 * lifetime. No cloud snapshot is a local backup or an offline writable feed. */
export function createCloudMomentsSession(scope, viewerActorId) {
    const listeners = new Set();
    const operations = new Map();
    const uncertainInteractions = new Map();
    let generation = 0, active = false, pendingRead = null;
    const initial = () => ({ generation, posts: [], actorNames: {}, cloudFeedCursor: null,
        cloudFeedLoading: Boolean(scope), cloudFeedError: scope ? null : 'Sign in to the current account',
        cloudReady: false, cloudMutating: false, cloudNeedsRefresh: false, draft: null });
    let state = initial();
    function publish(update) {
        state = { ...state, ...update, generation, cloudMutating: operations.size > 0 };
        for (const listener of listeners) listener();
    }
    function current(expected = generation) {
        return active && Boolean(scope && viewerActorId) && expected === generation && readCloudAccountScope() === scope;
    }
    function invalidate() {
        ++generation;
        pendingRead?.controller.abort();
        pendingRead = null;
        for (const job of operations.values()) job.controller.abort();
        operations.clear();
        uncertainInteractions.clear();
        publish(initial());
    }
    function replacement() {
        // Includes explicit replacement of the same account and A→B→A before
        // a React render. Neither can revive a previous write or draft.
        invalidate();
        if (current()) void read(false);
    }
    function hide(error) {
        publish({ posts: [], actorNames: {}, cloudFeedCursor: null, cloudReady: false,
            cloudFeedLoading: false, cloudFeedError: error, cloudNeedsRefresh: false });
    }
    function read(more = false) {
        if (!current() || operations.size || (more && (!state.cloudReady || !state.cloudFeedCursor))) return Promise.resolve();
        if (pendingRead) return pendingRead.promise;
        const expected = generation;
        const cursor = more ? state.cloudFeedCursor : null;
        const controller = new AbortController();
        const request = { controller, promise: null };
        pendingRead = request;
        const stillCurrent = () => current(expected) && pendingRead === request && !controller.signal.aborted;
        publish({ cloudFeedLoading: true, cloudFeedError: null, ...(more ? {} : { cloudReady: false }) });
        function fail(error) {
            if (!stillCurrent()) return;
            pendingRead = null;
            const message = error?.message || 'Failed to load cloud moments';
            if (!more || denied(error)) hide(message);
            else publish({ cloudFeedLoading: false, cloudFeedError: message });
        }
        request.promise = boundedCloudRead(controller, DEADLINE_MS, async () => {
            try {
                const [actors, feed] = await Promise.all([
                    fetchCloudActorNames({ signal: controller.signal }),
                    fetchCloudMomentFeed({ cursor, limit: LIMIT, signal: controller.signal }),
                ]);
                if (!stillCurrent()) return;
                if (!(actors instanceof Map) || !Array.isArray(feed?.items) || feed.items.length > LIMIT ||
                    (feed.nextCursor !== null && (typeof feed.nextCursor !== 'string' || !feed.nextCursor || feed.nextCursor.length > 512 ||
                        !feed.items.length || feed.nextCursor === cursor))) throw new Error('Invalid cloud moments page');
                const page = feed.items.map(item => mapCloudFeedItem(item, viewerActorId, actors));
                if (page.some(post => !post) || new Set(page.map(post => post.id)).size !== page.length) throw new Error('Invalid cloud moments page');
                // Preserve the server's keyset order, including ties within a
                // millisecond. Appending a page never overwrites a confirmed row.
                const existing = more ? state.posts : [];
                const seen = new Set(existing.map(post => post.id));
                pendingRead = null;
                publish({ posts: [...existing, ...page.filter(post => !seen.has(post.id))],
                    actorNames: { ...(more ? state.actorNames : {}), ...Object.fromEntries(actors) },
                    cloudFeedCursor: feed.nextCursor, cloudFeedLoading: false, cloudReady: true, cloudFeedError: null,
                    cloudNeedsRefresh: more ? state.cloudNeedsRefresh : false });
            } catch (error) { fail(error); }
        }, () => { fail(new Error('Cloud moments request timed out')); controller.abort(); });
        return request.promise;
    }
    const canWrite = expected => current(expected) && state.cloudReady && !pendingRead && !state.cloudNeedsRefresh;
    const reject = (expected, message) => {
        if (current(expected)) publish({ cloudFeedError: message });
        return Promise.resolve({ success: false, error: message });
    };
    function updatePost(id, update) {
        return state.posts.map(post => post.id === id ? update(post) : post);
    }
    // Serialize writes touching the same post, keep separate posts usable,
    // and fence late success, rollback and timeout by job and generation.
    function write(expected, key, optimistic, execute, commit, rollback, description, rememberUnknown, signature = null) {
        if (!canWrite(expected)) return Promise.resolve(unavailable());
        if (operations.has(key)) return Promise.resolve({ success: false, error: 'Another interaction is pending' });
        const controller = new AbortController();
        const job = { controller, promise: null, outcome: null, signature };
        operations.set(key, job);
        const stillCurrent = () => current(expected) && operations.get(key) === job && !controller.signal.aborted;
        publish({ posts: optimistic(), cloudFeedError: null });
        const fail = error => {
            if (!stillCurrent()) return unavailable();
            const uncertain = unknownWrite(error);
            const message = (uncertain ? `${description} not confirmed; refresh the feed before retrying. ` : '') + (error?.message || 'Cloud write failed');
            const posts = rollback();
            if (uncertain) rememberUnknown?.();
            operations.delete(key);
            job.outcome = { success: false, error: message, uncertain };
            if (denied(error)) {
                // Revocation invalidates the view, not only the button.
                for (const other of operations.values()) other.controller.abort();
                operations.clear();
                hide(message);
            } else publish({ posts, cloudFeedError: message, cloudNeedsRefresh: state.cloudNeedsRefresh || uncertain });
            return job.outcome;
        };
        job.promise = boundedCloudRead(controller, DEADLINE_MS, async () => {
            try {
                const response = await execute(controller.signal);
                if (!stillCurrent()) return unavailable();
                const result = commit(response);
                operations.delete(key);
                publish({ posts: result.posts });
                return { success: true, postId: result.postId, comment: result.comment };
            } catch (error) { return fail(error); }
        }, () => { fail(new Error('Cloud write timed out')); controller.abort(); }).then(result => result ?? job.outcome ?? unavailable());
        return job.promise;
    }
    function createPost(expected, content, images, video, authorId, options) {
        if (authorId !== 'user-me') return reject(expected, 'Only the current human can write a cloud moment here');
        if (images?.length || video || options.location || options.visibleTo?.length || options.hiddenFrom?.length) {
            return reject(expected, 'Cloud moments currently support text and supported audiences only');
        }
        const text = typeof content === 'string' ? content.trim() : '';
        if (!text || text.length > 8000) return reject(expected, 'Cloud moment text must contain 1–8000 characters');
        let audiencePolicy;
        try { audiencePolicy = cloudAudience(options.visibility); }
        catch (error) { return reject(expected, error.message); }
        if (!canWrite(expected)) return Promise.resolve(unavailable());
        const signature = JSON.stringify([text, audiencePolicy.class]);
        const pending = operations.get('create');
        if (pending) return pending.signature === signature ? pending.promise : Promise.resolve({ success: false, error: 'Another post is pending' });
        const placeholder = { ...buildCloudPendingMomentPost(text, [], null, options, options.language),
            content: text, visibility: audiencePolicy.class, cloudActorId: viewerActorId, cloudActorType: 'human', reactionCount: 0, commentCount: 0 };
        return write(expected, 'create', () => [placeholder, ...state.posts],
            signal => createCloudMoment({ content: text, audiencePolicy, mediaAssets: [], signal }), moment => {
                const mapped = mapCloudMoment(moment, viewerActorId, new Map(Object.entries(state.actorNames)));
                const actualAudience = moment?.audiencePolicy;
                if (!mapped || moment.actorId !== viewerActorId || moment.content !== text || actualAudience?.class !== audiencePolicy.class ||
                    !Array.isArray(actualAudience.allowedActorIds) || actualAudience.allowedActorIds.length !== 0) throw new Error('Invalid cloud post receipt');
                return { posts: state.posts.map(post => post.id === placeholder.id ? mapped : post), postId: mapped.id };
            }, () => state.posts.filter(post => post.id !== placeholder.id), 'Post', undefined, signature);
    }
    function ownReceipt(result, postId, payload) {
        const row = result?.interaction;
        if (!isUuid(row?.id) || row.momentId !== postId || row.actorId !== viewerActorId || row.type !== payload.type ||
            row.content !== (payload.content ?? null) || (row.parentInteractionId ?? null) !== (payload.parentInteractionId ?? null) ||
            row.clientIdempotencyKey !== payload.clientIdempotencyKey || !Number.isFinite(Date.parse(row.createdAt))) {
            throw new Error('Invalid cloud interaction receipt');
        }
        return row;
    }
    function reaction(expected, postId, emoji, userId) {
        if (userId !== 'user-me') return reject(expected, 'Cloud reactions require the current human');
        if (!canWrite(expected)) return Promise.resolve(unavailable());
        const key = `post:${postId}`;
        const signature = JSON.stringify([postId, 'reaction', emoji]);
        const pending = operations.get(key);
        if (pending) return pending.signature === signature ? pending.promise : Promise.resolve({ success: false, error: 'Another interaction is pending' });
        const original = state.posts.find(post => post.id === postId && !post.pending);
        if (!original || !isUuid(postId) || typeof emoji !== 'string' || !emoji || emoji.length > 32) return reject(expected, 'Cloud reaction unavailable');
        if (original.reactions?.[emoji]?.includes?.('user-me') || (emoji === HEART_REACTION && original.likes.includes('user-me'))) {
            // Existing API supports additions, not deletion of reactions.
            return Promise.resolve({ success: true, unchanged: true });
        }
        const payload = { type: 'reaction', content: emoji, clientIdempotencyKey: uncertainInteractions.get(signature) || newClientInteractionKey('react') };
        const next = { ...original, reactions: { ...original.reactions, [emoji]: ['user-me'] },
            likes: emoji === HEART_REACTION ? ['user-me'] : original.likes, reactionCount: original.reactionCount + 1 };
        return write(expected, key, () => updatePost(postId, () => ({ ...next, pendingAction: 'reaction' })),
            signal => createCloudInteraction(postId, payload, { signal }), response => {
                ownReceipt(response, postId, payload);
                uncertainInteractions.delete(signature);
                return { posts: updatePost(postId, () => next) };
            }, () => updatePost(postId, () => original), 'Reaction', () => uncertainInteractions.set(signature, payload.clientIdempotencyKey), signature);
    }
    function comment(expected, postId, content, authorId, replyTo, language) {
        if (authorId !== 'user-me') return reject(expected, 'Cloud comments require the current human');
        if (!canWrite(expected)) return Promise.resolve(unavailable());
        const key = `post:${postId}`;
        if (operations.has(key)) return Promise.resolve({ success: false, error: 'Another interaction is pending' });
        const original = state.posts.find(post => post.id === postId && !post.pending);
        const text = typeof content === 'string' ? content.trim() : '';
        if (!original || !isUuid(postId) || !text || text.length > 2000) return reject(expected, 'Cloud comment unavailable');
        const parent = replyTo && original.comments.find(row => row.id === replyTo.commentId && isUuid(row.cloudInteractionId));
        if (replyTo && !parent) return reject(expected, 'This reply target is unavailable');
        const signature = JSON.stringify([postId, parent ? 'reply' : 'comment', text, parent?.cloudInteractionId ?? null]);
        const priorKey = uncertainInteractions.get(signature);
        const already = priorKey && original.comments.find(row => row.cloudClientKey === priorKey);
        if (already) { uncertainInteractions.delete(signature); return Promise.resolve({ success: true, comment: already }); }
        const payload = { type: parent ? 'reply' : 'comment', content: text,
            ...(parent ? { parentInteractionId: parent.cloudInteractionId } : {}), clientIdempotencyKey: priorKey || newClientInteractionKey('comment') };
        const pending = { ...buildMomentComment(text, 'user-me', replyTo, language), content: text, pending: true };
        const next = { ...original, comments: [...original.comments, pending], commentCount: original.commentCount + 1 };
        return write(expected, key, () => updatePost(postId, () => ({ ...next, pendingAction: 'comment' })),
            signal => createCloudInteraction(postId, payload, { signal }), response => {
                const row = ownReceipt(response, postId, payload);
                const confirmed = { id: row.id, content: row.content, authorId: 'user-me', createdAt: row.createdAt,
                    replyTo, parentInteractionId: row.parentInteractionId ?? null, cloudInteractionId: row.id, cloudClientKey: row.clientIdempotencyKey };
                uncertainInteractions.delete(signature);
                return { posts: updatePost(postId, () => ({ ...next, comments: [...original.comments, confirmed] })), comment: confirmed };
            }, () => updatePost(postId, () => original), 'Comment', () => uncertainInteractions.set(signature, payload.clientIdempotencyKey));
    }
    function remove(expected, postId) {
        if (!canWrite(expected)) return Promise.resolve(unavailable());
        const key = `post:${postId}`;
        if (operations.has(key)) return Promise.resolve({ success: false, error: 'Another interaction is pending' });
        const original = state.posts.find(post => post.id === postId && post.authorId === 'user-me' && !post.pending);
        if (!original || !isUuid(postId)) return reject(expected, 'Cloud post cannot be deleted here');
        return write(expected, key, () => updatePost(postId, () => ({ ...original, pendingAction: 'delete' })),
            signal => deleteCloudMoment(postId, { signal }), result => {
                if (result?.ok !== true || result.id !== postId) throw new Error('Invalid cloud deletion receipt');
                return { posts: state.posts.filter(post => post.id !== postId) };
            }, () => updatePost(postId, () => original), 'Deletion');
    }
    return {
        getSnapshot: () => state,
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        connect() { active = true; globalThis.addEventListener(cloudAccountChangedEvent, replacement); },
        disconnect() { active = false; globalThis.removeEventListener(cloudAccountChangedEvent, replacement); invalidate(); },
        start: () => read(false), refresh: () => read(false), loadMore: () => read(true),
        createPost, reaction, comment, remove,
        saveDraft(expected, draft) { if (current(expected)) publish({ draft }); },
        clearDraft(expected) { if (current(expected)) publish({ draft: null }); },
        unsupported(expected, message) { return reject(expected, message); },
    };
}

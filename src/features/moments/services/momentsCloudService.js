/** Hosted Moments uses the current bound session and the server's authority. */
import { boundCloudFetch } from '../../../api/cloud-adapter';
import { newId } from '../../../../shared/contracts/ids';
import { detectMomentLanguage } from './momentsContentService';

export const HEART_REACTION = '❤️';
export const DEFAULT_AUDIENCE_POLICY = Object.freeze({ allowedActorIds: [], class: 'public_within_graph' });
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-7][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function isUuid(value) { return typeof value === 'string' && UUID_RE.test(value); }
export function newClientInteractionKey(prefix = 'ix') { return `${prefix}-${newId()}`; }

/** Only the audience choices the hosted API can actually represent. A
 * selected-friends/hide-from UI without a peer picker is not consent to public. */
export function cloudAudience(visibility = 'public') {
    if (visibility === 'public') return DEFAULT_AUDIENCE_POLICY;
    if (visibility === 'private') return { allowedActorIds: [], class: 'restricted' };
    if (visibility === 'familiar') return { allowedActorIds: [], class: 'familiar' };
    throw new Error('This audience is not supported for cloud moments');
}

async function cloudRequest(path, init) {
    const res = await boundCloudFetch(path, init);
    if (!res.ok) {
        const data = await res.json().catch(() => null);
        const code = data?.error?.code || `HTTP_${res.status}`;
        const message = data?.error?.message || 'moments request failed';
        const err = new Error(`[${code}] ${message}`);
        err.code = code;
        err.status = res.status;
        throw err;
    }
    return res.json();
}

export async function fetchCloudMomentFeed({ cursor = null, limit = 20, signal } = {}) {
    const params = new URLSearchParams();
    params.set('limit', String(limit));
    if (cursor) params.set('cursor', cursor);
    return cloudRequest(`/v1/moments?${params.toString()}`, { method: 'GET', signal });
}
export async function createCloudMoment({ content, audiencePolicy = DEFAULT_AUDIENCE_POLICY, mediaAssets = [], signal }) {
    const data = await cloudRequest('/v1/moments', {
        method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content, audiencePolicy, ...(mediaAssets.length ? { mediaAssets } : {}) }),
    });
    return data?.moment ?? null;
}
export async function createCloudInteraction(momentId, payload, { signal } = {}) {
    return cloudRequest(`/v1/moments/${encodeURIComponent(momentId)}/interactions`, {
        method: 'POST', signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    });
}
export async function deleteCloudMoment(momentId, { signal } = {}) {
    return cloudRequest(`/v1/moments/${encodeURIComponent(momentId)}`, { method: 'DELETE', signal });
}
export async function fetchCloudActorNames({ signal } = {}) {
    const data = await cloudRequest('/v1/actors', { method: 'GET', signal });
    if (!Array.isArray(data?.items)) throw new Error('Invalid cloud actor list');
    return new Map(data.items.filter(actor => isUuid(actor?.id)).map(actor => [actor.id, actor]));
}

const validDate = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const validCount = value => Number.isSafeInteger(value) && value >= 0;
const hashtags = content => [...new Set(content.match(/#[\w\u3400-\u9fff-]+/g) || [])];

/** Project only the caller's own interactions and the actual aggregate counts.
 * An unexpected foreign/malformed interaction is not an invented viewer like. */
export function mapCloudFeedItem(item, viewerActorId, actorNameById = new Map()) {
    const moment = item?.moment;
    if (!isUuid(viewerActorId) || !isUuid(moment?.id) || !isUuid(moment.actorId) ||
        typeof moment.content !== 'string' || !validDate(moment.createdAt) || moment.deletedAt ||
        !validCount(item.reactionCount) || !validCount(item.commentCount) || !Array.isArray(item.viewerInteractions)) return null;
    const viewer = moment.actorId === viewerActorId;
    const actor = actorNameById.get(moment.actorId);
    const reactions = new Map(), comments = [], ids = new Set();
    for (const ix of item.viewerInteractions) {
        if (!isUuid(ix?.id) || ids.has(ix.id) || ix.actorId !== viewerActorId || ix.momentId !== moment.id || !validDate(ix.createdAt)) return null;
        ids.add(ix.id);
        if (ix.type === 'reaction') {
            const emoji = ix.content || HEART_REACTION;
            if (typeof emoji !== 'string') return null;
            reactions.set(emoji, ['user-me']);
        } else if (ix.type === 'comment' || ix.type === 'reply') {
            comments.push({ id: ix.id, authorId: 'user-me', content: ix.content || '', createdAt: ix.createdAt,
                replyTo: null, parentInteractionId: ix.parentInteractionId ?? null, cloudInteractionId: ix.id,
                cloudClientKey: ix.clientIdempotencyKey ?? null });
        } else if (ix.type !== 'view') return null;
    }
    const knownComments = new Set(comments.map(comment => comment.id));
    for (const comment of comments) {
        if (knownComments.has(comment.parentInteractionId)) comment.replyTo = { commentId: comment.parentInteractionId, authorId: 'user-me' };
    }
    if (item.reactionCount < reactions.size || item.commentCount < comments.length) return null;
    const content = moment.content;
    const detected = detectMomentLanguage(content);
    return {
        id: moment.id, authorId: viewer ? 'user-me' : moment.actorId, cloudActorId: moment.actorId,
        cloudActorType: viewer ? 'human' : actor?.type || null, cloud: true, content,
        images: [], video: null, location: null, mediaUnavailableCount: Array.isArray(moment.mediaAssets) ? moment.mediaAssets.length : 0,
        visibility: moment.audiencePolicy?.class || 'public_within_graph',
        language: detected === 'en' || detected === 'zh' ? detected : 'zh', storyTitle: null,
        hashtags: hashtags(content), createdAt: moment.createdAt,
        likes: reactions.has(HEART_REACTION) ? ['user-me'] : [], comments, reactions: Object.fromEntries(reactions),
        reactionCount: item.reactionCount, commentCount: item.commentCount, shareCount: 0, shares: [],
        aiFeedback: null, aiAssist: null, repostOf: null, cloudAuthorName: viewer ? null : (actor?.publicName || null),
    };
}

export function mapCloudMoment(moment, viewerActorId, actorNameById = new Map()) {
    return mapCloudFeedItem({ moment, reactionCount: 0, commentCount: 0, viewerInteractions: [] }, viewerActorId, actorNameById);
}

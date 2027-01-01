import { z } from 'zod';
import { boundCloudFetch } from '../../api/cloud-adapter';
import { FriendRequestSchema, RelationshipSchema } from '../../../shared/contracts/social';

const actorSchema = z.object({
    id: z.guid(), publicName: z.string(), type: z.enum(['human', 'character']),
    status: z.enum(['active', 'unavailable', 'blocked', 'retired']),
});
const actorsSchema = z.object({ items: z.array(actorSchema) });
const relationshipsSchema = z.object({ items: z.array(RelationshipSchema).max(200) });
const requestsSchema = z.object({ items: z.array(FriendRequestSchema).max(200) });
const sentSchema = z.object({ id: z.guid(), deduped: z.boolean() });
const decisionSchema = z.object({ id: z.guid(), status: z.enum(['accepted', 'declined', 'ignored', 'cancelled', 'expired']), idempotent: z.boolean().optional() });
const relationshipReceiptSchema = z.object({ id: z.guid(), state: z.enum(['requested', 'accepted', 'declined', 'deleted', 'blocked']), idempotent: z.boolean() });

async function requestJson(path, init, schema) {
    const response = await boundCloudFetch(path, init);
    if (!response.ok) {
        const body = await response.json().catch(() => null);
        const error = new Error(body?.error?.message || `Cloud contacts request failed (HTTP ${response.status})`);
        error.status = response.status;
        throw error;
    }
    const parsed = schema.safeParse(await response.json());
    if (!parsed.success) throw new Error('Invalid cloud contacts response');
    return parsed.data;
}
function unique(rows) {
    if (new Set(rows.map(row => row.id)).size !== rows.length) throw new Error('Duplicate cloud contact records');
    return rows;
}
function memberPeer(a, b, viewer) {
    if (a === b || (a !== viewer && b !== viewer)) throw new Error('Cloud contact record does not belong to this account');
    return a === viewer ? b : a;
}

/** Project the actual directory separately from the caller's relationship and
 * request authority. A cross-graph peer may be a real contact without a
 * directory row. Never look up or invent a public profile for that peer. */
export function projectCloudContacts(actors, relationships, requests, viewerId) {
    if (!z.guid().safeParse(viewerId).success) throw new Error('Invalid cloud actor identity');
    const directory = new Map(unique(actors).map(actor => [actor.id, actor]));
    const byPeer = new Map(), pending = new Map();
    const relationshipLimited = relationships.length === 200, requestLimited = requests.length === 200;
    for (const row of unique(relationships)) {
        const peerId = memberPeer(row.actorAId, row.actorBId, viewerId);
        if (!byPeer.has(peerId)) byPeer.set(peerId, []);
        byPeer.get(peerId).push(row);
    }
    const requestRows = unique(requests).map(row => {
        const peerId = memberPeer(row.senderActorId, row.recipientActorId, viewerId);
        const direction = row.senderActorId === viewerId ? 'outgoing' : 'incoming';
        const peer = directory.get(peerId) ?? null;
        if (row.status === 'pending') {
            if (!pending.has(peerId)) pending.set(peerId, []);
            pending.get(peerId).push(row);
        }
        return { ...row, peerId, peer, direction };
    });
    const peers = new Set([
        ...actors.filter(actor => actor.id !== viewerId && actor.status === 'active').map(actor => actor.id),
        ...byPeer.keys(), ...pending.keys(),
    ]);
    const contacts = [...peers].map(peerId => {
        const actor = directory.get(peerId) ?? null;
        const relations = byPeer.get(peerId) ?? [];
        // Legacy reversed pairs can conflict. Block takes visibility priority,
        // but no write may choose one arbitrary relationship from a conflict.
        const blocked = relations.some(row => row.state === 'blocked');
        const conflict = relations.length > 1;
        const relationship = conflict ? null : (relations[0] ?? null);
        const pendingRequests = pending.get(peerId) ?? [];
        const state = blocked ? 'blocked' : conflict ? 'conflict' : relationship?.state === 'accepted' ? 'accepted'
            : pendingRequests.length ? 'pending' : relationship?.state ?? 'directory';
        const canRequest = actor?.status === 'active' && !relationshipLimited && !requestLimited && !conflict &&
            !blocked && !pendingRequests.length && ['directory', 'deleted', 'declined'].includes(state);
        return { peerId, actor, relationship, state, conflict, pendingRequests, canRequest };
    });
    return {
        contacts, requests: requestRows, relationshipLimited, requestLimited,
    };
}

export async function readCloudContacts(viewerId, signal) {
    const init = { method: 'GET', signal };
    const [actors, relationships, requests] = await Promise.all([
        requestJson('/v1/actors', init, actorsSchema),
        requestJson('/v1/relationships', init, relationshipsSchema),
        requestJson('/v1/friend-requests', init, requestsSchema),
    ]);
    return projectCloudContacts(actors.items, relationships.items, requests.items, viewerId);
}

function post(path, body, signal, schema) {
    return requestJson(path, { method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body) }, schema);
}

/** Build writes only from the current server-projected record, not an actor
 * ID or a stale request status supplied by a previous screen. */
export function resolveContactOperation(snapshot, intent) {
    if (!snapshot || !intent) return null;
    if (intent.type === 'request') {
        const contact = snapshot.contacts.find(row => row.peerId === intent.peerId);
        if (!contact?.canRequest) return null;
        return {
            signature: JSON.stringify(['request', contact.peerId]),
            async execute(signal) {
                await post('/v1/friend-requests', { recipientActorId: contact.peerId }, signal, sentSchema);
                return { type: 'request' }; // a deduped result may be the other party's request
            },
        };
    }
    if (intent.type === 'decision') {
        const row = snapshot.requests.find(item => item.id === intent.id && item.status === 'pending');
        const allowed = row?.direction === 'incoming' ? ['accepted', 'declined', 'ignored'] : row ? ['cancelled'] : [];
        if (!allowed.includes(intent.decision)) return null;
        const contact = snapshot.contacts.find(item => item.peerId === row.peerId);
        if (intent.decision === 'accepted' && (!contact || contact.conflict || contact.state === 'blocked' ||
            (contact.actor && contact.actor.status !== 'active'))) return null;
        return {
            signature: JSON.stringify(['decision', row.id, intent.decision]),
            async execute(signal) {
                const receipt = await post(`/v1/friend-requests/${encodeURIComponent(row.id)}/decision`, { decision: intent.decision }, signal, decisionSchema);
                if (receipt.id !== row.id) throw new Error('Invalid cloud request receipt');
                return { type: 'decision', status: receipt.status }; // actual terminal state, not the attempted decision
            },
        };
    }
    if (intent.type === 'relationship') {
        const contact = snapshot.contacts.find(row => row.relationship?.id === intent.id);
        const allowed = contact?.state === 'accepted' ? ['delete', 'block'] : contact?.state === 'blocked' ? ['unblock'] : [];
        if (!allowed.includes(intent.action)) return null;
        const id = contact.relationship.id;
        return {
            signature: JSON.stringify(['relationship', id, intent.action]),
            async execute(signal) {
                const receipt = await post(`/v1/relationships/${encodeURIComponent(id)}/decision`, { action: intent.action }, signal, relationshipReceiptSchema);
                const validState = intent.action === 'delete' ? receipt.state === 'deleted'
                    : intent.action === 'block' ? receipt.state === 'blocked' : ['blocked', 'deleted'].includes(receipt.state);
                if (receipt.id !== id || !validState) throw new Error('Invalid cloud relationship receipt');
                return { type: 'relationship', status: receipt.state }; // releasing one's own block may leave blocked
            },
        };
    }
    return null;
}

import { describe, expect, it } from 'vitest';
import { projectCloudContacts, resolveContactOperation } from './cloudContactsService';

const id = n => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const viewer = id(1), peer = id(2), stranger = id(3), outside = id(4);
const actor = (id, publicName, status = 'active') => ({ id, publicName, type: 'human', status });
const relationship = (peerId, state, rid, reversed = false) => ({
    id: rid, actorAId: reversed ? peerId : viewer, actorBId: reversed ? viewer : peerId,
    socialGraphId: id(8), state, initiatedBy: viewer, createdAt: '2027-01-01T00:00:00.000Z', updatedAt: '2027-01-01T00:00:00.000Z',
});
const request = (senderActorId, recipientActorId, status, rid) => ({ id: rid, senderActorId, recipientActorId, status,
    introductionEventId: null, note: null, expiresAt: null, decidedAt: null });

describe('cloud contact projection and action authority', () => {
    it('retains a legitimate cross-graph relationship with no directory profile, without treating unknown actors as directory contacts', () => {
        const snapshot = projectCloudContacts([actor(viewer, 'Me'), actor(peer, 'Peer'), actor(stranger, 'Stranger')],
            [relationship(outside, 'accepted', id(20))], [], viewer);
        expect(snapshot.contacts.map(row => [row.peerId, row.state, row.actor?.publicName])).toEqual([
            [peer, 'directory', 'Peer'], [stranger, 'directory', 'Stranger'], [outside, 'accepted', undefined],
        ]);
        expect(resolveContactOperation(snapshot, { type: 'request', peerId: outside })).toBeNull();
        expect(snapshot.contacts.find(row => row.peerId === outside).actor).toBeNull();
    });

    it('prioritizes a block among conflicting retained pairs but never selects an arbitrary record for mutation', () => {
        const snapshot = projectCloudContacts([actor(peer, 'Peer')], [
            relationship(peer, 'accepted', id(20)), relationship(peer, 'blocked', id(21), true),
        ], [], viewer);
        expect(snapshot.contacts[0]).toMatchObject({ state: 'blocked', conflict: true, relationship: null, canRequest: false });
        expect(resolveContactOperation(snapshot, { type: 'relationship', id: id(21), action: 'unblock' })).toBeNull();
        expect(resolveContactOperation(snapshot, { type: 'request', peerId: peer })).toBeNull();
    });

    it('does not infer absence of existing contact state or allow another request from a capped server list', () => {
        const relationships = Array.from({ length: 200 }, (_, i) => relationship(id(100 + i), 'deleted', id(1000 + i)));
        const snapshot = projectCloudContacts([actor(stranger, 'Stranger')], relationships, [], viewer);
        expect(snapshot.relationshipLimited).toBe(true);
        expect(snapshot.contacts.find(row => row.peerId === stranger).canRequest).toBe(false);
        const requests = Array.from({ length: 200 }, (_, i) => request(viewer, id(100 + i), 'cancelled', id(2000 + i)));
        const next = projectCloudContacts([actor(stranger, 'Stranger')], [], requests, viewer);
        expect(next.requestLimited).toBe(true);
        expect(resolveContactOperation(next, { type: 'request', peerId: stranger })).toBeNull();
    });

    it('retains a pending request from an inactive known actor for decline/ignore but never offers acceptance', () => {
        const incoming = request(peer, viewer, 'pending', id(30));
        const outgoing = request(viewer, stranger, 'pending', id(31));
        const snapshot = projectCloudContacts([actor(peer, 'Unavailable', 'retired'), actor(stranger, 'Stranger')], [], [incoming, outgoing], viewer);
        expect(resolveContactOperation(snapshot, { type: 'decision', id: incoming.id, decision: 'accepted' })).toBeNull();
        expect(resolveContactOperation(snapshot, { type: 'decision', id: incoming.id, decision: 'declined' })).not.toBeNull();
        expect(resolveContactOperation(snapshot, { type: 'decision', id: outgoing.id, decision: 'accepted' })).toBeNull();
        expect(resolveContactOperation(snapshot, { type: 'decision', id: outgoing.id, decision: 'cancelled' })).not.toBeNull();
        expect(resolveContactOperation(snapshot, { type: 'request', peerId: stranger })).toBeNull();
    });

    it('rejects duplicate identities and records belonging only to another actor', () => {
        expect(() => projectCloudContacts([actor(peer, 'Peer'), actor(peer, 'Duplicate')], [], [], viewer)).toThrow('Duplicate');
        expect(() => projectCloudContacts([], [], [request(peer, stranger, 'pending', id(32))], viewer)).toThrow('does not belong');
    });
});

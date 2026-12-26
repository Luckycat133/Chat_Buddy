import { expect, it } from 'vitest';
import { MemoryStore } from './MemoryStore';

const recalled = { id: 'fact-a', characterId: 'A', fact: 'old text', lastRecalledAt: 1, isForgotten: false };

async function touch(current) {
    const writes = [];
    const reads = [];
    const memory = new MemoryStore();
    const objectStore = {
        get(id) {
            reads.push(id);
            const request = { result: current };
            queueMicrotask(() => {
                request.onsuccess();
                tx.oncomplete?.();
            });
            return request;
        },
        put(record) { writes.push(record); },
    };
    const tx = { objectStore: () => objectStore };
    memory._db = { transaction: () => tx };
    await memory._touchFacts([recalled]);
    return { reads, writes };
}

it('does not restore a fact forgotten after it was selected', async () => {
    const { writes } = await touch({ ...recalled, isForgotten: true });
    expect(writes).toEqual([]);
});

it('does not recreate a missing fact or touch a replacement owned by another character', async () => {
    expect((await touch(undefined)).writes).toEqual([]);
    expect((await touch({ ...recalled, characterId: 'B' })).writes).toEqual([]);
});

it('updates only the recall timestamp of the latest active row', async () => {
    const current = { ...recalled, fact: 'current text', importance: 9, category: 'event' };
    const { reads, writes } = await touch(current);
    expect(reads).toEqual([recalled.id]);
    expect(writes).toHaveLength(1);
    expect(writes[0].lastRecalledAt).toBeGreaterThan(current.lastRecalledAt);
    expect(writes[0]).toEqual({ ...current, lastRecalledAt: writes[0].lastRecalledAt });
});

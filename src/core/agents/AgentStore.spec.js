import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const original = { id: 'custom-agent-fixture', name: 'Original', systemPrompt: 'Original local prompt', isCustom: true, agentType: 'task-specialist', category: 'custom', createdAt: 1, updatedAt: 2 };
const newest = { ...original, name: 'Newer committed name', updatedAt: 3, historicalExtra: { retained: true } };
function heldRequest() {
    const request = { result: original };
    const store = { get: vi.fn(() => request), getAll: vi.fn(() => request), put: vi.fn(() => request), add: vi.fn(() => request), delete: vi.fn(() => request) };
    const tx = { objectStore: () => store, abort() { this.onabort?.(); } };
    return { db: { transaction: () => tx }, tx, request, store };
}
function autoStore(initial) {
    let row = initial, staged = initial, pending = 0, stopped = false;
    const tx = { objectStore: () => store, abort() { stopped = true; queueMicrotask(() => tx.onabort?.()); } };
    function request(work) {
        const req = {}; pending++;
        queueMicrotask(() => {
            if (stopped) return;
            req.result = work(); req.onsuccess?.(); pending--;
            queueMicrotask(() => { if (!pending && !stopped) { stopped = true; row = staged; tx.oncomplete?.(); } });
        });
        return req;
    }
    const store = {
        get: vi.fn(() => request(() => staged)),
        getAll: vi.fn(() => request(() => staged ? [staged] : [])),
        put: vi.fn(value => request(() => { staged = value; return value.id; })),
        add: vi.fn(value => request(() => { staged = value; return value.id; })),
        delete: vi.fn(() => request(() => { staged = undefined; })),
    };
    return { db: { transaction: () => tx }, store, get row() { return row; } };
}
describe('R27 local assistant store authority', () => {
    let agents;
    beforeEach(async () => { vi.resetModules(); agents = (await import('./AgentStore.js')).agentStore; });
    afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
    it('a create is not saved at request success before its transaction can still abort', async () => {
        const fixture = heldRequest(); vi.spyOn(agents, 'init').mockResolvedValue(fixture.db);
        const result = agents.saveAgent({ name: 'New', systemPrompt: 'Synthetic' }).then(value => ({ value }), error => ({ error }));
        await vi.waitFor(() => expect(fixture.store.put.mock.calls.length + fixture.store.add.mock.calls.length).toBe(1));
        fixture.request.onsuccess?.(); fixture.tx.onabort?.();
        expect(await result).toMatchObject({ error: expect.any(Error) });
    });
    it('a readonly request success is not evidence when the native transaction aborts', async () => {
        const fixture = heldRequest(); fixture.request.result = [original]; vi.spyOn(agents, 'init').mockResolvedValue(fixture.db);
        const result = agents.getAllAgents().then(value => ({ value }), error => ({ error }));
        await vi.waitFor(() => expect(fixture.store.getAll).toHaveBeenCalledOnce());
        fixture.request.onsuccess?.(); fixture.tx.onabort?.();
        expect(await result).toMatchObject({ error: expect.any(Error) });
    });
    it('a delete cannot be acknowledged if its native transaction aborts after request success', async () => {
        const fixture = heldRequest(); vi.spyOn(agents, 'init').mockResolvedValue(fixture.db);
        const result = agents.deleteAgent(original.id, { expectedRecord: original }).then(value => ({ value }), error => ({ error }));
        await vi.waitFor(() => expect(fixture.store.get.mock.calls.length + fixture.store.delete.mock.calls.length).toBe(1));
        if (fixture.store.get.mock.calls.length) fixture.request.onsuccess?.();
        fixture.request.onsuccess?.(); fixture.tx.onabort?.();
        expect(await result).toMatchObject({ error: expect.any(Error) });
    });
    it('a blocked open rejects, disposes of a late handle and can start a new connection', async () => {
        const first = {}, second = {}; const open = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
        vi.stubGlobal('indexedDB', { open });
        const result = agents.init().then(value => ({ value }), error => ({ error }));
        expect(first.onblocked).toBeTypeOf('function');
        first.onblocked(); expect(await result).toMatchObject({ error: expect.any(Error) });
        const db = { close: vi.fn() }; first.onsuccess({ target: { result: db } }); expect(db.close).toHaveBeenCalledOnce();
        const next = agents.init(); second.onsuccess({ target: { result: db } }); expect(await next).toBe(db);
        expect(open).toHaveBeenCalledTimes(2);
    });
    it('rejects an old editor after a later committed record without overwriting any newer data', async () => {
        const fixture = autoStore(newest); vi.spyOn(agents, 'init').mockResolvedValue(fixture.db);
        await expect(agents.saveAgent({ ...original, name: 'Old editor edit' }, { expectedRecord: original })).rejects.toThrow();
        expect(fixture.store.put).not.toHaveBeenCalled();
        expect(fixture.row).toEqual(newest);
    });
    it('rejects an old editor after deletion instead of recreating the missing identity', async () => {
        const fixture = autoStore(undefined); vi.spyOn(agents, 'init').mockResolvedValue(fixture.db);
        await expect(agents.saveAgent({ ...original, name: 'Recreated' }, { expectedRecord: original })).rejects.toThrow();
        expect(fixture.store.put).not.toHaveBeenCalled(); expect(fixture.row).toBeUndefined();
    });
    it('a stale delete cannot remove a replacement record with the same ID', async () => {
        const fixture = autoStore(newest); vi.spyOn(agents, 'init').mockResolvedValue(fixture.db);
        await expect(agents.deleteAgent(original.id, { expectedRecord: original })).rejects.toThrow();
        expect(fixture.store.delete).not.toHaveBeenCalled(); expect(fixture.row).toEqual(newest);
    });
    it('preserves hidden imported fields and original identity on a legitimate edit', async () => {
        const saved = { ...newest, avatar: 'synthetic-avatar', memory: { enabled: true }, updatedAt: Date.now() + 10000 };
        const fixture = autoStore(saved); vi.spyOn(agents, 'init').mockResolvedValue(fixture.db);
        await expect(agents.saveAgent({ ...saved, name: 'Edited', avatar: 'ignored', memory: { enabled: false } }, { expectedRecord: { ...saved } })).resolves.toBe(saved.id);
        expect(fixture.row).toMatchObject({ id: saved.id, name: 'Edited', avatar: saved.avatar, memory: saved.memory, createdAt: saved.createdAt, updatedAt: saved.updatedAt + 1, historicalExtra: saved.historicalExtra });
    });
    it('checks actual record content even when a replacement reuses the old timestamp', async () => {
        const replacement = { ...newest, updatedAt: original.updatedAt };
        const fixture = autoStore(replacement); vi.spyOn(agents, 'init').mockResolvedValue(fixture.db);
        await expect(agents.saveAgent({ ...original, name: 'Outdated editor' }, { expectedRecord: original })).rejects.toThrow();
        expect(fixture.row).toEqual(replacement);
    });
    it('R28 a legitimate edit retires pending memory authority while deletion removes that role’s device consent', async () => {
        const { setMemoryConsent, getMemoryConsent } = await import('../memory/memoryConsent.js');
        localStorage.clear();
        let sequence = 0;
        vi.spyOn(crypto, 'randomUUID').mockImplementation(() => 'consent-epoch-' + ++sequence);
        const initialConsent = await setMemoryConsent(original.id, true);
        const fixture = autoStore(original); vi.spyOn(agents, 'init').mockResolvedValue(fixture.db);
        await agents.saveAgent({ ...original, name: 'Edited local role' }, { expectedRecord: original });
        const editedConsent = getMemoryConsent(original.id);
        expect(editedConsent).toMatchObject({ enabledAt: initialConsent.enabledAt, share: false });
        expect(editedConsent.epoch).not.toBe(initialConsent.epoch);
        const deletion = autoStore(fixture.row); vi.spyOn(agents, 'init').mockResolvedValue(deletion.db);
        await agents.deleteAgent(original.id, { expectedRecord: fixture.row });
        expect(deletion.row).toBeUndefined();
        expect(getMemoryConsent(original.id)).toBeNull();
        localStorage.clear();
    });
    it('creates a fresh custom identity using insert-only semantics', async () => {
        const fixture = autoStore(undefined); vi.spyOn(agents, 'init').mockResolvedValue(fixture.db);
        const id = await agents.saveAgent({ name: 'New', systemPrompt: 'Synthetic' });
        expect(id).toMatch(/^custom-agent-/); expect(fixture.store.add).toHaveBeenCalledOnce();
        expect(fixture.store.put).not.toHaveBeenCalled();
        expect(fixture.row).toMatchObject({ id, name: 'New', isCustom: true, agentType: 'task-specialist', toolsEnabled: false });
    });
});

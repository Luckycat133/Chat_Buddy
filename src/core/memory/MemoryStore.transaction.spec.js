import { afterEach, expect, it, vi } from 'vitest';
import { MemoryStore } from './MemoryStore';
import { setMemoryConsent, getMemoryConsent, rotateMemoryConsent, memoryEpochMatches } from './memoryConsent';
import { captureMemoryScope } from './memoryAuthority';
import { withLocalBackupOperation } from '../../config/localBackupStore';

const now = Date.now();
const row = { id: 'fact-original', characterId: 'actor-a', fact: 'Synthetic remembered fact', category: 'fact', importance: 6, timestamp: now, lastRecalledAt: now, isForgotten: false };

/** Deterministic IDB scheduling: individual request successes precede the
 * transaction's commit, and a later write starts from the committed map. */
function fixture(initial = [], { abortRead = false, abortWrite = false, afterRequest } = {}) {
    let durable = new Map(initial.map(r => [r.id, { ...r }]));
    const transactions = [];
    let running = false;
    const requests = [];
    const copy = value => value && { ...value };
    function startNext() {
        if (running || !transactions.length) return;
        running = true;
        transactions.shift()();
    }
    const db = { transaction: vi.fn((_name, mode = 'readonly') => {
        let staged, started = false, stopped = false, pending = [];
        const tx = {
            error: null,
            objectStore() { return store; },
            abort() { if (stopped) throw new Error('already finished'); stop(new Error('Synthetic transaction aborted')); },
        };
        const stop = error => {
            if (stopped) return;
            stopped = true;
            if (error) tx.error = error;
            else if (mode === 'readwrite') durable = staged;
            queueMicrotask(() => {
                if (error) tx.onabort?.(); else tx.oncomplete?.();
                running = false;
                startNext();
            });
        };
        const pump = () => {
            if (!started || stopped) return;
            const work = pending.shift();
            if (!work) {
                stop((mode === 'readonly' ? abortRead : abortWrite) ? new Error('Synthetic late abort') : null);
                return;
            }
            queueMicrotask(() => {
                if (stopped) return;
                work();
                pump();
            });
        };
        const request = (name, work) => {
            const req = {};
            requests.push({ name, mode, req });
            pending.push(() => { req.result = work(); req.onsuccess?.(); afterRequest?.(name, mode); });
            return req;
        };
        const store = {
            index() { return { getAll(key) { const id = key?.lower ?? key; return request('index.getAll', () => Array.from(staged.values()).filter(r => id === undefined || r.characterId === id).map(copy)); } }; },
            getAll() { return request('getAll', () => Array.from(staged.values()).map(copy)); },
            get(id) { return request('get', () => copy(staged.get(id))); },
            put(record) { return request('put', () => { staged.set(record.id, copy(record)); return record.id; }); },
            add(record) { return request('add', () => { if (staged.has(record.id)) throw new Error('duplicate key'); staged.set(record.id, copy(record)); return record.id; }); },
        };
        transactions.push(() => { staged = new Map([...durable].map(([id, r]) => [id, copy(r)])); started = true; pump(); });
        queueMicrotask(startNext);
        return tx;
    }) };
    const memory = new MemoryStore();
    memory._db = db;
    vi.spyOn(memory, 'init').mockResolvedValue(db);
    let ids = 0; vi.spyOn(memory, '_uuid').mockImplementation(() => 'created-' + ++ids);
    return { memory, db, requests, rows: () => [...durable.values()] };
}
const outcome = promise => promise.then(value => ({ value }), error => ({ error }));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('R28 an add request that succeeds before a late native transaction abort is not a memory receipt', async () => {
    const f = fixture([], { abortWrite: true });
    const result = await outcome(f.memory.saveFact('actor-a', 'New fact'));
    expect(typeof result.value === 'string' && result.value.startsWith('created-')).toBe(false);
    expect(f.rows()).toEqual([]);
    expect(f.requests.some(request => request.name === 'add' || request.name === 'put')).toBe(true);
});
it('R28 concurrent extraction cannot duplicate the same durable fact for one character', async () => {
    const f = fixture();
    const receipts = await Promise.all([
        f.memory.saveFact('actor-a', 'Same durable fact'),
        f.memory.saveFact('actor-a', 'Same durable fact'),
    ]);
    expect(receipts.filter(Boolean)).toHaveLength(1);
    expect(f.rows()).toHaveLength(1);
    expect(f.db.transaction.mock.calls.every(([, mode]) => mode === 'readwrite')).toBe(true);
});
it('R28 a late readonly abort is not evidence of a readable empty or populated library', async () => {
    const f = fixture([row], { abortRead: true });
    expect(await outcome(f.memory.getAllFactsForUI('actor-a'))).toMatchObject({ error: expect.any(Error) });
});
it('R28 a recalled fact is returned only after its selection and touch transaction commits', async () => {
    const f = fixture([row], { abortWrite: true });
    expect(await f.memory.getRelevantFacts('actor-a', 8)).toEqual([]);
    expect(f.rows()).toEqual([row]);
    expect(f.db.transaction.mock.calls.map(([, mode]) => mode)).toEqual(['readwrite']);
});
it('R28 a late old editor cannot forget another restored row with the same ID', async () => {
    const replacement = { ...row, fact: 'Newly restored fact' };
    const f = fixture([replacement]);
    expect(await outcome(f.memory.forgetFact(row.id, { expectedRecord: row }))).toMatchObject({ error: expect.any(Error) });
    expect(f.rows()).toEqual([replacement]);
});
it('R28 memory capture cannot write through exclusive local backup maintenance', async () => {
    const f = fixture();
    let release, acquired;
    const ready = new Promise(resolve => { acquired = resolve; });
    const held = withLocalBackupOperation(async () => { acquired(); await new Promise(resolve => { release = resolve; }); });
    await ready;
    try {
        const result = await outcome(f.memory.saveFact('actor-a', 'Must not be committed'));
        expect(typeof result.value === 'string' && result.value.startsWith('created-')).toBe(false);
        expect(f.rows()).toEqual([]);
        expect(f.db.transaction).not.toHaveBeenCalled();
    } finally { release(); await held; }
});
it('R28 an absent character scope cannot select other actors through an unbounded index request', async () => {
    const f = fixture([row]);
    expect(await outcome(f.memory.getFactsByCharacter(undefined))).toMatchObject({ error: expect.any(Error) });
    expect(f.db.transaction).not.toHaveBeenCalled();
});
it('R28 cancellation before the write receives durable commit prevents the old extraction from inserting', async () => {
    const f = fixture();
    const controller = new AbortController();
    controller.abort();
    const result = await outcome(f.memory.saveFact('actor-a', 'Cancelled fact', 5, 'fact', { signal: controller.signal }));
    expect(typeof result.value === 'string' && result.value.startsWith('created-')).toBe(false);
    expect(f.rows()).toEqual([]);
    expect(f.db.transaction).not.toHaveBeenCalled();
});
it('R28 blocked connection rejects instead of caching a permanent pending open', async () => {
    const memory = new MemoryStore();
    const first = {}, second = {}, open = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
    vi.stubGlobal('indexedDB', { open });
    const pending = outcome(memory.init());
    expect(first.onblocked).toBeTypeOf('function');
    first.onblocked(); expect(await pending).toMatchObject({ error: expect.any(Error) });
    const db = { close: vi.fn() }; first.onsuccess({ target: { result: db } }); expect(db.close).toHaveBeenCalledOnce();
    const retry = memory.init(); second.onsuccess({ target: { result: db } });
    expect(await retry).toBe(db); expect(open).toHaveBeenCalledTimes(2);
});

it('R28 an ordinary synthetic capture actually commits a valid durable fact', async () => {
    const f = fixture();
    const id = await f.memory.saveFact('actor-a', '  Ordinary durable memory  ', 7, 'preference');
    expect(id).toBe('created-1');
    expect(f.rows()).toEqual([expect.objectContaining({ id, characterId: 'actor-a', fact: 'Ordinary durable memory', importance: 7, category: 'preference', isForgotten: false, timestamp: expect.any(Number), lastRecalledAt: expect.any(Number) })]);
});
it('R28 malformed historical rows remain in the store but do not become visible memory facts', async () => {
    const malformed = { ...row, id: 'malformed', fact: { not: 'text' }, category: { bad: true } };
    const other = { ...row, id: 'other', characterId: 'actor-b' };
    const f = fixture([row, malformed, other]);
    expect(await f.memory.getAllFactsForUI('actor-a')).toEqual([row]);
    expect(f.rows()).toEqual([row, malformed, other]);
});

it('R28 aborting a capture after native add request success still rolls the pending transaction back', async () => {
    const controller = new AbortController();
    const f = fixture([], { afterRequest: name => { if (name === 'add') controller.abort(); } });
    const result = await outcome(f.memory.saveFact('actor-a', 'Pending capture', 5, 'fact', { signal: controller.signal }));
    expect(result.value).toBeNull();
    expect(f.requests.some(request => request.name === 'add')).toBe(true);
    expect(f.rows()).toEqual([]);
});
it('R28 an empty explicit clear still revokes the old capture epoch without disabling future consent', async () => {
    localStorage.clear();
    const prior = await setMemoryConsent('actor-a', true);
    const f = fixture();
    await f.memory.forgetAllFacts('actor-a');
    expect(getMemoryConsent('actor-a')).not.toBeNull();
    expect(memoryEpochMatches('actor-a', prior.epoch)).toBe(false);
    expect(f.rows()).toEqual([]);
});
it('R28 a queued native indexed read checks the current capture epoch again before adding', async () => {
    localStorage.clear();
    const consent = await setMemoryConsent('actor-a', true);
    const capture = captureMemoryScope(['actor-a'], undefined, id => memoryEpochMatches(id, consent.epoch));
    const f = fixture();
    try {
        const pending = f.memory.saveFact('actor-a', 'Former epoch', 5, 'fact', { capture });
        rotateMemoryConsent('actor-a');
        expect(await pending).toBeNull();
        expect(f.rows()).toEqual([]);
    } finally { capture.release(); }
});
it('R28 background decay does not silently forget records belonging to a character without explicit new consent', async () => {
    localStorage.clear();
    const old = { ...row, lastRecalledAt: 1, importance: 1 };
    const f = fixture([old]);
    await f.memory.applyDecay();
    expect(f.rows()).toEqual([old]);
});

it('R29 no-consent startup decay does not open a database or reserve a mutation lock', async () => {
    localStorage.clear();
    const f = fixture([{ ...row, lastRecalledAt: 1 }]);
    await f.memory.applyDecay();
    expect(f.memory.init).not.toHaveBeenCalled();
    expect(f.db.transaction).not.toHaveBeenCalled();
});

it('R29 fresh opted-in memories use only an indexed read, not a competing startup write lock', async () => {
    localStorage.clear();
    await setMemoryConsent('actor-a', true);
    const f = fixture([row, { ...row, id: 'unconsented', characterId: 'actor-b', lastRecalledAt: 1 }]);
    await withLocalBackupOperation(() => f.memory.applyDecay());
    expect(f.db.transaction).toHaveBeenCalledExactlyOnceWith('memories', 'readonly');
    expect(f.requests.map(request => request.name)).toEqual(['index.getAll']);
    expect(f.rows()).toHaveLength(2);
});

it('R29 an actually due decay rechecks the current consent epoch after its read-only candidate scan', async () => {
    localStorage.clear();
    await setMemoryConsent('actor-a', true);
    const old = { ...row, lastRecalledAt: 1, importance: 1 };
    const f = fixture([old], { afterRequest(name, mode) {
        if (name === 'index.getAll' && mode === 'readonly') rotateMemoryConsent('actor-a');
    } });
    await f.memory.applyDecay();
    expect(f.rows()).toEqual([old]);
});

it('R29 a due opted-in record still receives a real write receipt while another role is untouched', async () => {
    localStorage.clear();
    await setMemoryConsent('actor-a', true);
    const old = { ...row, lastRecalledAt: 1, importance: 1 };
    const other = { ...old, id: 'other', characterId: 'actor-b' };
    const f = fixture([old, other]);
    await f.memory.applyDecay();
    expect(f.db.transaction.mock.calls.map(call => call[1])).toEqual(['readonly', 'readwrite']);
    expect(f.rows()).toEqual([{ ...old, isForgotten: true }, other]);
});

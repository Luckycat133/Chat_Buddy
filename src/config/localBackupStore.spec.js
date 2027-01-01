import { afterEach, expect, it, vi } from 'vitest';
import { createRollbackBudget, withLocalBackupOperation, withLocalDocumentOperation } from './localBackupStore';
import { openDatabase } from '../services/storage/indexedDB';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('bounds snapshots across databases and refuses too many old records before replacement', () => {
    const budget = createRollbackBudget(200, 2);
    budget.reserve({ key: 'a' }, 1);
    expect(() => budget.reserve({ key: 'b', large: 'x'.repeat(100) }, 1)).toThrow('backup_rollback_snapshot_too_large');
    expect(() => createRollbackBudget(1000, 2).reserve({ key: 'c' }, 3)).toThrow('backup_rollback_snapshot_too_large');
    expect(() => createRollbackBudget(100, 5).reserve({ image: new Uint8Array(200) }, 1)).toThrow('backup_rollback_snapshot_too_large');
});

it('does not queue overlapping maintenance and releases the same-tab guard on failure', async () => {
    let release;
    const hold = new Promise(resolve => { release = resolve; });
    const first = withLocalBackupOperation(async () => { await hold; throw new Error('fixture failure'); });
    const second = vi.fn();
    await expect(withLocalBackupOperation(second)).rejects.toThrow('local_data_busy');
    expect(second).not.toHaveBeenCalled();
    release();
    await expect(first).rejects.toThrow('fixture failure');
    await expect(withLocalBackupOperation(async () => 17)).resolves.toBe(17);
});

it('a blocked maintenance open rejects and disposes of a late successful handle without upgrading it', async () => {
    const request = {};
    vi.stubGlobal('indexedDB', { open: vi.fn(() => request) });
    const schema = { dbName: 'synthetic', version: 1, ensureSchema: vi.fn() };
    const opening = openDatabase(schema, { rejectBlocked: true });
    request.onblocked();
    await expect(opening).rejects.toThrow('backup_database_blocked:synthetic');
    const tx = { abort: vi.fn() };
    request.onupgradeneeded({ target: { transaction: tx, result: {} } });
    expect(tx.abort).toHaveBeenCalledOnce();
    expect(schema.ensureSchema).not.toHaveBeenCalled();
    const result = { close: vi.fn() };
    request.onsuccess({ target: { result } });
    expect(result.close).toHaveBeenCalledOnce();
});

it('shares document mutation authority without allowing an overlapping destructive maintenance', async () => {
    let release;
    const hold = new Promise(resolve => { release = resolve; });
    const first = withLocalDocumentOperation(() => hold);
    await expect(withLocalDocumentOperation(() => 7)).resolves.toBe(7);
    await expect(withLocalBackupOperation(() => 0)).rejects.toThrow('local_data_busy');
    release('done');
    await expect(first).resolves.toBe('done');
    await expect(withLocalBackupOperation(async () => {
        await expect(withLocalDocumentOperation(() => 0)).rejects.toThrow('local_data_busy');
        return 8;
    })).resolves.toBe(8);
});

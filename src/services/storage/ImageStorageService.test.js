import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const GLOBAL_THEME_KEY = 'chat-buddy:background:global-theme';
const CHAT_THEMES_KEY = 'chat-buddy:background:chat-backgrounds';
const MIGRATION_KEY = 'chat-buddy:bg-idb-migrated';
const theme = { type: 'custom', value: 'data:image/png;base64,iVBORw0KGgo=' };
const original = JSON.stringify(theme);

function imageTransaction() {
    const putRequest = {};
    const put = vi.fn(() => putRequest);
    const tx = { objectStore: () => ({ put }) };
    return { db: { transaction: () => tx }, tx, put, putRequest };
}

describe('legacy background image migration', () => {
    let images;
    let local;

    beforeEach(async () => {
        vi.resetModules();
        const values = new Map([[GLOBAL_THEME_KEY, original]]);
        local = {
            getItem: key => values.get(key) ?? null,
            setItem: (key, value) => values.set(key, value),
        };
        vi.stubGlobal('localStorage', local);
        images = (await import('./ImageStorageService.js')).default;
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('does not replace an inline background before its image transaction commits', async () => {
        const fixture = imageTransaction();
        vi.spyOn(images, 'init').mockResolvedValue(fixture.db);
        const finished = vi.fn();
        const migration = images.migrateFromLocalStorage().then(finished);
        await vi.waitFor(() => expect(fixture.put).toHaveBeenCalledOnce());

        fixture.putRequest.onsuccess?.();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(finished).not.toHaveBeenCalled();
        expect(local.getItem(GLOBAL_THEME_KEY)).toBe(original);
        expect(local.getItem(MIGRATION_KEY)).toBeNull();

        fixture.tx.oncomplete();
        await migration;
        const proposed = fixture.put.mock.calls[0][0];
        expect(proposed.data).toBe(theme.value);
        expect(JSON.parse(local.getItem(GLOBAL_THEME_KEY))).toEqual({ ...theme, value: proposed.id });
        expect(local.getItem(MIGRATION_KEY)).toBe('1');
    });

    it('keeps a newer global selection when an inline image finishes saving', async () => {
        const replacement = { type: 'preset', value: 'sunset' };
        const save = vi.spyOn(images, 'saveImage').mockImplementationOnce(async () => {
            local.setItem(GLOBAL_THEME_KEY, JSON.stringify(replacement));
        });
        vi.spyOn(images, 'deleteImage').mockResolvedValue();
        await images.migrateFromLocalStorage();
        expect(JSON.parse(local.getItem(GLOBAL_THEME_KEY))).toEqual(replacement);
        expect(images.deleteImage).toHaveBeenCalledWith(save.mock.calls[0][0]);
        expect(local.getItem(MIGRATION_KEY)).toBe('1');
    });

    it('rebases chat image references without reviving deletions or replacing newer choices', async () => {
        local.setItem(GLOBAL_THEME_KEY, 'null');
        local.setItem(CHAT_THEMES_KEY, JSON.stringify({ removed: theme, kept: theme }));
        const added = { ...theme, value: 'data:image/png;base64,Qg==' };
        const edited = { ...theme, opacity: 0.5 };
        const save = vi.spyOn(images, 'saveImage').mockImplementationOnce(async () => {
            local.setItem(CHAT_THEMES_KEY, JSON.stringify({ added, kept: edited }));
        }).mockResolvedValue();
        vi.spyOn(images, 'deleteImage').mockResolvedValue();
        await images.migrateFromLocalStorage();
        expect(JSON.parse(local.getItem(CHAT_THEMES_KEY))).toEqual({
            added, kept: { ...edited, value: save.mock.calls[1][0] },
        });
        expect(local.getItem(MIGRATION_KEY)).toBeNull();
        expect(images.deleteImage).toHaveBeenCalledWith(save.mock.calls[0][0]);

        await images.migrateFromLocalStorage();
        expect(JSON.parse(local.getItem(CHAT_THEMES_KEY))).toEqual({
            added: { ...added, value: save.mock.calls[2][0] },
            kept: { ...edited, value: save.mock.calls[1][0] },
        });
        expect(local.getItem(MIGRATION_KEY)).toBe('1');
    });

    it('keeps original settings after a late abort and migrates successfully on retry', async () => {
        const failing = imageTransaction();
        const retry = imageTransaction();
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(images, 'init').mockResolvedValueOnce(failing.db).mockResolvedValueOnce(retry.db);
        const migration = images.migrateFromLocalStorage();
        await vi.waitFor(() => expect(failing.put).toHaveBeenCalledOnce());

        failing.putRequest.onsuccess?.();
        failing.tx.onabort?.();
        await migration;
        expect(local.getItem(GLOBAL_THEME_KEY)).toBe(original);
        expect(local.getItem(MIGRATION_KEY)).toBeNull();

        const repeated = images.migrateFromLocalStorage();
        await vi.waitFor(() => expect(retry.put).toHaveBeenCalledOnce());
        retry.tx.oncomplete();
        await repeated;
        expect(JSON.parse(local.getItem(GLOBAL_THEME_KEY)).value).toBe(retry.put.mock.calls[0][0].id);
        expect(local.getItem(MIGRATION_KEY)).toBe('1');
    });

    it('R29 startup without inline bytes needs no maintenance admission or hint write', async () => {
        const { withLocalBackupOperation } = await import('../../config/localBackupStore.js');
        local.setItem(GLOBAL_THEME_KEY, JSON.stringify({ type: 'none', value: null }));
        const init = vi.spyOn(images, 'init');
        await withLocalBackupOperation(async () => {
            expect(await images.migrateFromLocalStorage()).toEqual({ ok: true, pending: false });
        });
        expect(init).not.toHaveBeenCalled();
        expect(local.getItem(MIGRATION_KEY)).toBeNull();
    });

    it('R26 admits an explicit restored inline background even when the older migration hint says complete', async () => {
        local.setItem(MIGRATION_KEY, '1');
        const save = vi.spyOn(images, 'saveImage').mockResolvedValue();
        await images.migrateFromLocalStorage();
        expect(save).toHaveBeenCalledOnce();
        expect(JSON.parse(local.getItem(GLOBAL_THEME_KEY)).value).toBe(save.mock.calls[0][0]);
    });

    it('R26 preserves original inline bytes and compensates its own fresh image when the config write fails', async () => {
        const originalSet = local.setItem;
        local.setItem = vi.fn((key, value) => {
            if (key === GLOBAL_THEME_KEY) throw new Error('QuotaExceededError');
            return originalSet(key, value);
        });
        const save = vi.spyOn(images, 'saveImage').mockResolvedValue();
        const remove = vi.spyOn(images, 'deleteImage').mockResolvedValue();
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        await images.migrateFromLocalStorage();
        expect(local.getItem(GLOBAL_THEME_KEY)).toBe(original);
        expect(local.getItem(MIGRATION_KEY)).toBeNull();
        expect(remove).toHaveBeenCalledWith(save.mock.calls[0][0]);
    });

    it('R26 publishes a committed migrated chat reference even when a later independent chat write aborts', async () => {
        local.setItem(GLOBAL_THEME_KEY, 'null');
        local.setItem(CHAT_THEMES_KEY, JSON.stringify({ first: theme, later: theme }));
        const save = vi.spyOn(images, 'saveImage').mockResolvedValueOnce().mockRejectedValueOnce(new Error('abort'));
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        await images.migrateFromLocalStorage();
        expect(JSON.parse(local.getItem(CHAT_THEMES_KEY))).toEqual({ first: { ...theme, value: save.mock.calls[0][0] }, later: theme });
        expect(local.getItem(MIGRATION_KEY)).toBeNull();
    });

    it('R26 rejects a late readonly abort instead of exposing an image at request success', async () => {
        const request = { result: { data: theme.value } };
        const get = vi.fn(() => request);
        const tx = { objectStore: () => ({ get }) };
        vi.spyOn(images, 'init').mockResolvedValue({ transaction: () => tx });
        const outcome = images.getImage('example').then(value => ({ value }), error => ({ error }));
        await vi.waitFor(() => expect(get).toHaveBeenCalledOnce());
        request.onsuccess?.();
        tx.onabort?.();
        expect(await outcome).toMatchObject({ error: expect.any(Error) });
    });

    it('R26 rejects a late delete transaction abort instead of reporting that bytes were removed', async () => {
        const request = {};
        const remove = vi.fn(() => request);
        const tx = { objectStore: () => ({ delete: remove }) };
        vi.spyOn(images, 'init').mockResolvedValue({ transaction: () => tx });
        const outcome = images.deleteImage('example').then(value => ({ value }), error => ({ error }));
        await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
        request.onsuccess?.();
        tx.onabort?.();
        expect(await outcome).toMatchObject({ error: expect.any(Error) });
    });

    it('R26 rejects a blocked database open and allows a new attempt after it', async () => {
        const first = {}, second = {};
        const open = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
        vi.stubGlobal('indexedDB', { open });
        const outcome = images.init().then(value => ({ value }), error => ({ error }));
        expect(first.onblocked).toBeTypeOf('function');
        first.onblocked();
        expect(await outcome).toMatchObject({ error: expect.any(Error) });
        const db = { close: vi.fn() };
        first.onsuccess({ target: { result: db } });
        expect(db.close).toHaveBeenCalledOnce();
        const retry = images.init();
        second.onsuccess({ target: { result: db } });
        expect(await retry).toBe(db);
        expect(open).toHaveBeenCalledTimes(2);
    });

});

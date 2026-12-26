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
});

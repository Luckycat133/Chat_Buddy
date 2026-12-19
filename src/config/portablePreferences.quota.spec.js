import { JSDOM } from 'jsdom';
import { expect, it, vi } from 'vitest';
import preferences from '../../docs/fixtures/portable-preferences-v1.json';
import { importData } from './apiConfig';

const [theme, ui, ai] = ['chat-buddy-theme', 'chat-buddy-lang', 'chat-buddy-ai-lang'];
const payload = { ...preferences, uiLanguage: 'zh', aiLanguage: 'auto' };
const importFile = () => importData(new File([JSON.stringify(payload)], 'preferences.json'));

it.each([
    [null, ai],    // Adding the AI key exceeds quota after the UI write.
    ['"en"', theme], // UI shrinks, AI grows; restoring UI first would exceed quota again.
])('keeps stored bytes on quota failure and succeeds on retry (old AI: %s)', async (oldAI, failsAt) => {
    const quota = 512;
    const { window } = new JSDOM('', { url: 'https://chat.test', storageQuota: quota });
    const storage = window.localStorage;
    vi.stubGlobal('localStorage', storage);
    try {
        const oldTheme = { chatBackground: 'keep.png', mode: 'light' };
        const original = [JSON.stringify(oldTheme, null, 2), '"__not_set__"', oldAI];
        for (const [i, key] of [theme, ui, ai].entries()) {
            if (original[i] !== null) storage.setItem(key, original[i]);
        }
        const used = Object.entries(storage).reduce((n, [key, value]) => n + key.length + value.length, 0);
        const padding = 'x'.repeat(quota - used - 'filler'.length);
        storage.setItem('filler', padding);
        const write = vi.spyOn(window.Storage.prototype, 'setItem');
        await expect(importFile()).rejects.toMatchObject({ name: 'QuotaExceededError' });
        expect(write.mock.calls[oldAI === null ? 1 : 2][0]).toBe(failsAt);
        expect([theme, ui, ai].map(key => storage.getItem(key))).toEqual(original);
        expect(storage.getItem('filler')).toBe(padding);

        storage.removeItem('filler');
        await expect(importFile()).resolves.toBe(5);
        expect(storage.getItem(ui)).toBe('"zh"');
        expect(storage.getItem(ai)).toBe('"auto"');
        expect(JSON.parse(storage.getItem(theme))).toEqual({
            ...oldTheme, mode: payload.themeMode, oledEnabled: payload.oledEnabled,
            animationIntensity: payload.animationIntensity,
        });
    } finally {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        window.close();
    }
});

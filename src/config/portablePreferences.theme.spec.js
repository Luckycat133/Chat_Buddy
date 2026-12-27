import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import preferences from '../../docs/fixtures/portable-preferences-v1.json';
import { importData } from './apiConfig';

const theme = 'chat-buddy-theme';
const ui = 'chat-buddy-lang';
const ai = 'chat-buddy-ai-lang';
const localOnly = { chatBackground: 'custom', customBackground: 'test-only', accentColor: '#2468ac', bubbleStyle: 'tail' };
const snapshot = () => [theme, ui, ai].map(key => localStorage.getItem(key));
const restore = () => importData(new File([JSON.stringify(preferences)], 'settings.json'));

beforeEach(() => {
    localStorage.clear();
    localStorage.setItem(theme, JSON.stringify({ ...localOnly, mode: 'light' }, null, 2));
    localStorage.setItem(ui, '"en"');
    localStorage.setItem(ai, '"zh"');
});

afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
});

it('merges the first readable theme without a second fallible read', async () => {
    const get = localStorage.getItem.bind(localStorage);
    let reads = 0;
    vi.spyOn(localStorage, 'getItem').mockImplementation(key => {
        if (key === theme && ++reads > 1) throw new Error('transient');
        return get(key);
    });
    expect(await restore()).toBe(5);
    expect(reads).toBe(1);
    expect(JSON.parse(get(theme))).toEqual({
        ...localOnly, mode: preferences.themeMode,
        oledEnabled: preferences.oledEnabled, animationIntensity: preferences.animationIntensity,
    });
});

it.each(['{"incomplete":', 'null', '[]', '"dark"', 'false', '0'])('keeps all settings if the theme is %s', async raw => {
    localStorage.setItem(theme, raw);
    const before = snapshot();
    const write = vi.spyOn(localStorage, 'setItem');
    const remove = vi.spyOn(localStorage, 'removeItem');
    await expect(restore()).rejects.toThrow('invalid_local_theme');
    expect(snapshot()).toEqual(before);
    expect(write).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
});

it.each([theme, ui, ai])('makes no changes when reading %s fails', async failed => {
    const before = snapshot();
    const get = localStorage.getItem.bind(localStorage);
    const read = vi.spyOn(localStorage, 'getItem').mockImplementation(key => {
        if (key === failed) throw new Error('read denied');
        return get(key);
    });
    const write = vi.spyOn(localStorage, 'setItem');
    await expect(restore()).rejects.toThrow('read denied');
    read.mockRestore();
    expect(snapshot()).toEqual(before);
    expect(write).not.toHaveBeenCalled();
});

it('rolls both languages back after a failed theme write', async () => {
    const before = snapshot();
    const set = localStorage.setItem.bind(localStorage);
    let reject = true;
    vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
        if (key === theme && reject) {
            reject = false;
            throw new Error('unavailable');
        }
        set(key, value);
    });
    await expect(restore()).rejects.toThrow('unavailable');
    expect(snapshot()).toEqual(before);
});

it('still accepts a fresh installation without a theme', async () => {
    localStorage.clear();
    expect(await restore()).toBe(5);
    expect(JSON.parse(localStorage.getItem(theme)).mode).toBe(preferences.themeMode);
});

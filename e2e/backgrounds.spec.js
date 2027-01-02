import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { expectLocalDataReady } from './helpers/local-data-readiness.js';

test.use({ serviceWorkers: 'block' });
const globalKey = 'chat-buddy:background:global-theme', chatsKey = 'chat-buddy:background:chat-backgrounds';
const marker = 'chat-buddy:bg-idb-migrated', images = 'chat-buddy-images';
const defaultConfig = { type: 'none', value: null, blur: 0, opacity: 1, overlayColor: 'rgba(0,0,0,0)' };
const custom = value => ({ ...defaultConfig, type: 'custom', value });
const stamp = '2027-01-01T00:00:00.000Z';
const fixtureChat = id => ({ id, name: `Synthetic ${id}`, participants: ['user-me'], messages: [], createdAt: stamp, updatedAt: stamp });

test.beforeEach(async ({ context }) => {
    // Existing public presets and provider capabilities are never contacted.
    await context.route('**/*', route => /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(route.request().url())
        ? route.continue() : route.abort('blockedbyclient'));
});
async function boot(page, values = {}) {
    await page.route('**/r26-bg-fixture', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>background fixture</title>' }));
    await page.goto('/r26-bg-fixture');
    await page.evaluate(values => {
        localStorage.setItem('chat-buddy-lang', '"en"');
        localStorage.setItem('chat-buddy-onboarding-done', 'true');
        for (const [key, value] of Object.entries(values)) localStorage.setItem(key, JSON.stringify(value));
    }, values);
}
async function syntheticPng(page, color) {
    return page.evaluate(color => {
        const canvas = document.createElement('canvas'); canvas.width = 8; canvas.height = 6;
        const ctx = canvas.getContext('2d'); ctx.fillStyle = color; ctx.fillRect(0, 0, 8, 6);
        return canvas.toDataURL('image/png');
    }, color);
}
const buffer = data => Buffer.from(data.split(',')[1], 'base64');
async function imageRows(page, replacement) {
    return page.evaluate(async ({ replacement, images }) => {
        const db = await new Promise((resolve, reject) => {
            const req = indexedDB.open(images, 1);
            req.onupgradeneeded = () => req.result.createObjectStore('images', { keyPath: 'id' });
            req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
        });
        try {
            return await new Promise((resolve, reject) => {
                const tx = db.transaction('images', replacement ? 'readwrite' : 'readonly');
                const store = tx.objectStore('images');
                if (replacement) for (const row of replacement) store.put(row);
                const req = store.getAll(); tx.oncomplete = () => resolve(req.result);
                tx.onabort = () => reject(tx.error || new Error('fixture image transaction aborted'));
            });
        } finally { db.close(); }
    }, { replacement, images });
}
async function getConfig(page, key = globalKey) {
    return page.evaluate(key => JSON.parse(localStorage.getItem(key)), key);
}
async function openPanel(page, chat = false) {
    if (chat) await page.getByRole('button', { name: 'Chat Background', exact: true }).click();
    else await page.getByRole('switch', { name: /^Backgrounds:/ }).click();
    const panel = page.getByRole('dialog', { name: 'Background Settings' });
    await expect(panel).toBeVisible();
    return panel;
}
async function uploadTab(panel) { await panel.getByRole('button', { name: 'Upload', exact: true }).click(); }
async function uploadImage(panel, name, data) {
    const input = panel.locator('input[type=file][accept="image/*"]');
    await expect(input).toBeEnabled();
    await input.setInputFiles({ name, mimeType: 'image/png', buffer: buffer(data) });
}
async function expectDecoded(page, data) {
    const picture = page.getByRole('img', { name: 'Chat Background', exact: true });
    await expect(picture).toHaveAttribute('src', data);
    await expect.poll(() => picture.evaluate(img => img.naturalWidth)).toBe(8);
}
const nativeArchive = (rows, storage = {}) => ({ _meta: { app: 'Chat Buddy', version: 2 }, localStorage: storage, indexedDB: { [images]: { images: rows } } });
async function importArchive(page, archive) {
    await expectLocalDataReady(page);
    await page.locator('input[type=file][accept=".json"]').setInputFiles({ name: 'r26-backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(archive)) });
    await expect(page.locator('.import-msg-success')).toBeVisible();
}
async function importStyle(panel, archive) {
    await panel.locator('input[type=file][accept=".json"]').setInputFiles({ name: 'r26-background.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(archive)) });
}

test('actual custom background canvas and native image/config receipts survive late abort and storage quota failure', async ({ page }) => {
    await boot(page, { [globalKey]: defaultConfig });
    const red = await syntheticPng(page, '#ab1234'), blue = await syntheticPng(page, '#2244cc');
    await page.goto('/settings');
    const panel = await openPanel(page);
    await uploadTab(panel);
    await uploadImage(panel, 'red.png', red);
    await expect(panel.getByText('Background applied.', { exact: true })).toBeVisible();
    const previous = await getConfig(page), rows = await imageRows(page);
    expect(previous).toMatchObject({ type: 'custom', value: expect.stringMatching(/^img-/) });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: previous.value, data: expect.stringMatching(/^data:image\/jpeg;base64,/) });
    await expectDecoded(page, rows[0].data);
    await page.evaluate(() => {
        const put = IDBObjectStore.prototype.put;
        window.__r26Put = put;
        IDBObjectStore.prototype.put = function (row, ...args) {
            const req = put.call(this, row, ...args);
            if (this.name === 'images') req.addEventListener('success', () => this.transaction.abort(), { once: true });
            return req;
        };
    });
    try {
        await uploadImage(panel, 'native-abort.png', blue);
        await expect(panel.getByText(/The image was not applied/)).toBeVisible();
        expect(await getConfig(page)).toEqual(previous);
        expect(await imageRows(page)).toEqual(rows);
    } finally { await page.evaluate(() => { IDBObjectStore.prototype.put = window.__r26Put; delete window.__r26Put; }); }
    await page.evaluate(key => {
        const set = Storage.prototype.setItem; window.__r26Set = set;
        Storage.prototype.setItem = function (k, value) {
            if (this === localStorage && k === key) throw new DOMException('quota fixture', 'QuotaExceededError');
            return set.call(this, k, value);
        };
    }, globalKey);
    try {
        await uploadImage(panel, 'quota.png', blue);
        await expect(panel.getByText(/The image was not applied/)).toBeVisible();
        expect(await getConfig(page)).toEqual(previous);
        expect(await imageRows(page)).toEqual(rows); // fresh unreferenced row compensated, old bytes untouched
        await expectDecoded(page, rows[0].data);
    } finally { await page.evaluate(() => { Storage.prototype.setItem = window.__r26Set; delete window.__r26Set; }); }
});

test('a native same-origin backup restore replaces same-ID pixels in both tabs and explicit empty images never become HTTP requests', async ({ page, context }) => {
    const id = 'img-r26-same-id';
    await boot(page, { [globalKey]: custom(id), [marker]: 1 });
    const red = await syntheticPng(page, '#cc1122'), blue = await syntheticPng(page, '#1133cc');
    await imageRows(page, [{ id, data: red, savedAt: 1 }]);
    const mistaken = [];
    context.on('request', request => { if (new URL(request.url()).pathname.endsWith('/' + id)) mistaken.push(request.url()); });
    await page.goto('/settings');
    await expectDecoded(page, red);
    const other = await context.newPage();
    await other.goto('/settings');
    await expectDecoded(other, red);
    try {
        // The config key is intentionally omitted. Only the exact image ID's
        // bytes are replaced, so a storage-key event alone cannot fix this.
        await importArchive(other, nativeArchive([{ id, data: blue, savedAt: 2 }]));
        await expectDecoded(page, blue);
        await expectDecoded(other, blue);
        expect(await getConfig(page)).toEqual(custom(id));
        // A syntactically image-valued row may still contain undecodable data.
        const corrupt = 'data:image/png;base64,bm90LWFuLWltYWdl';
        await importArchive(other, nativeArchive([{ id, data: corrupt, savedAt: 3 }]));
        const failedPanel = await openPanel(other);
        await expect(failedPanel.getByText('The selected local image is missing or unreadable.', { exact: true })).toBeVisible();
        await expect(page.getByRole('img', { name: 'Chat Background' })).toHaveCount(0);
        expect(await imageRows(other)).toEqual([{ id, data: corrupt, savedAt: 3 }]);
        await failedPanel.getByRole('button', { name: 'Close', exact: true }).click();
        await importArchive(page, nativeArchive([]));
        await expect(page.getByRole('img', { name: 'Chat Background' })).toHaveCount(0);
        await expect(other.getByRole('img', { name: 'Chat Background' })).toHaveCount(0);
        const panel = await openPanel(page);
        await expect(panel.getByText('The selected local image is missing or unreadable.', { exact: true })).toBeVisible();
        expect(await imageRows(page)).toEqual([]);
        expect(await getConfig(page)).toEqual(custom(id)); // omitted local config is preserved
        expect(mistaken).toEqual([]);
    } finally { await other.close(); }
});

test('old inline version-one restore ignores historical migration hint and native readonly abort withdraws cached pixels until retry', async ({ page }) => {
    await boot(page, { [globalKey]: defaultConfig, [marker]: 1 });
    const png = await syntheticPng(page, '#299933');
    await page.goto('/settings');
    await importArchive(page, { _meta: { app: 'Chat Buddy', version: 1 }, [globalKey]: custom(png), [marker]: 1 });
    await expect.poll(async () => (await getConfig(page)).value).toMatch(/^img-/);
    const saved = await getConfig(page);
    expect(await imageRows(page)).toEqual([expect.objectContaining({ id: saved.value, data: png })]);
    await expectDecoded(page, png);
    await page.evaluate(id => {
        const get = IDBObjectStore.prototype.get; window.__r26Get = get;
        IDBObjectStore.prototype.get = function (key, ...args) {
            const req = get.call(this, key, ...args);
            if (this.name === 'images' && key === id) req.addEventListener('success', () => this.transaction.abort(), { once: true });
            return req;
        };
        window.dispatchEvent(new Event('focus'));
    }, saved.value);
    try {
        await expect(page.getByRole('img', { name: 'Chat Background' })).toHaveCount(0);
        const panel = await openPanel(page);
        await expect(panel.getByText('The selected local image is missing or unreadable.', { exact: true })).toBeVisible();
        expect(await imageRows(page)).toEqual([expect.objectContaining({ id: saved.value, data: png })]);
        await page.evaluate(() => { IDBObjectStore.prototype.get = window.__r26Get; delete window.__r26Get; });
        await panel.getByRole('button', { name: 'Reload backgrounds' }).click();
        await expectDecoded(page, png);
    } finally { await page.evaluate(() => { if (window.__r26Get) IDBObjectStore.prototype.get = window.__r26Get; }); }
});

test('actual local Chat background remains per-conversation and an exclusive backup maintenance lock rejects an upload', async ({ page, context }) => {
    const a = 'r26-chat-a', b = 'r26-chat-b';
    await boot(page, { [globalKey]: defaultConfig, 'chat-buddy-chats': [fixtureChat(a), fixtureChat(b)] });
    const data = await syntheticPng(page, '#e8a315');
    await page.goto('/chat/' + a);
    const panel = await openPanel(page, true);
    await uploadTab(panel);
    const other = await context.newPage();
    await other.goto('/settings');
    await other.evaluate(async () => {
        let ready;
        const acquired = new Promise(resolve => { ready = resolve; });
        void navigator.locks.request('chat-buddy:local-backup-maintenance', async () => {
            ready(); await new Promise(resolve => { window.__r26Release = resolve; });
        });
        await acquired;
    });
    try {
        await uploadImage(panel, 'blocked.png', data);
        await expect(panel.getByText('Another local data operation is in progress. Wait for it to finish.', { exact: true })).toBeVisible();
        expect((await getConfig(page, chatsKey)) ?? {}).toEqual({});
        expect(await imageRows(page)).toEqual([]);
    } finally {
        await other.evaluate(() => window.__r26Release());
        await expect.poll(() => other.evaluate(async () => (await navigator.locks.query()).held.some(lock => lock.name === 'chat-buddy:local-backup-maintenance'))).toBe(false);
        await other.close();
    }
    await uploadImage(panel, 'owned.png', data);
    await expect(panel.getByText('Background applied.', { exact: true })).toBeVisible();
    const saved = await getConfig(page, chatsKey), rows = await imageRows(page);
    expect(Object.keys(saved)).toEqual([a]);
    expect(saved[a]).toMatchObject({ type: 'custom', value: rows[0].id });
    expect(await getConfig(page)).toEqual(defaultConfig);
    await expectDecoded(page, rows[0].data);
    await panel.getByRole('button', { name: 'Close', exact: true }).click();
    await page.goto('/chat/' + b);
    await expect(page.getByRole('button', { name: 'Chat Background', exact: true })).toBeVisible();
    await expect(page.getByRole('img', { name: 'Chat Background' })).toHaveCount(0);
    await page.goto('/chat/' + a);
    await expectDecoded(page, rows[0].data);
    expect(await getConfig(page, chatsKey)).toEqual(saved);
});

test('actual custom style export omits bytes and import preserves the selected image or rejects truthfully', async ({ page }) => {
    const id = 'img-r26-share-local';
    await boot(page, { [globalKey]: custom(id) });
    const data = await syntheticPng(page, '#7d33aa');
    await imageRows(page, [{ id, data, savedAt: 1 }]);
    await page.goto('/settings');
    await expectDecoded(page, data);
    const panel = await openPanel(page);
    const downloaded = page.waitForEvent('download');
    await panel.getByRole('button', { name: 'Export Config' }).click();
    const file = await downloaded;
    const style = JSON.parse(await readFile(await file.path(), 'utf8'));
    expect(style).toMatchObject({ _type: 'chat-buddy-background', _version: 1, config: { type: 'custom', value: null } });
    expect(JSON.stringify(style)).not.toContain(id);
    expect(JSON.stringify(style)).not.toContain('data:image/');
    style.config.blur = 6;
    await importStyle(panel, style);
    await expect(panel.getByText('Background configuration applied.', { exact: true })).toBeVisible();
    expect(await getConfig(page)).toMatchObject({ type: 'custom', value: id, blur: 6 });
    await expectDecoded(page, data);
    await panel.getByRole('button', { name: /Cyberpunk City/ }).click();
    await expect.poll(async () => (await getConfig(page)).value).toBe('/backgrounds/cyberpunk.png');
    const preset = await getConfig(page);
    await importStyle(panel, style);
    await expect(panel.getByText('This style contains no image. Select a local custom image first.', { exact: true })).toBeVisible();
    expect(await getConfig(page)).toEqual(preset);
    expect(await imageRows(page)).toEqual([{ id, data, savedAt: 1 }]);
});

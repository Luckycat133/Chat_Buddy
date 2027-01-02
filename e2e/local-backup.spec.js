import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { expectLocalDataReady, MAINTENANCE_LOCK } from './helpers/local-data-readiness.js';

// Exercise the Settings file picker and native Chromium storage. Never use
// real conversations, provider credentials or remote endpoints.
test.use({ serviceWorkers: 'block' });
const main = { db: 'chat-buddy-main', store: 'kv', key: 'key' };
const images = { db: 'chat-buddy-images', store: 'images', key: 'id' };
const oldChat = { key: 'r22-retained-main', value: [{ text: 'Synthetic prior chat' }], updatedAt: 17 };
const oldImage = { id: 'r22-retained-image', data: 'Synthetic prior image' };
const newChat = { key: 'r22-imported-main', value: [{ text: 'Synthetic imported chat' }], updatedAt: 19 };
const newImage = { id: 'r22-imported-image', data: 'Synthetic imported image' };
const oldLocal = 'chat-buddy:r22-prior-local';
const otherLocal = 'chat-buddy:r22-other-local';
const fileInput = page => page.locator('input[type=file][accept=".json"]');
const message = page => page.locator('.import-msg');

async function inspectStore(page, schema, insert = null) {
    return page.evaluate(async ({ schema, insert }) => {
        const database = await new Promise((resolve, reject) => {
            const request = indexedDB.open(schema.db, 1);
            request.onupgradeneeded = () => request.result.createObjectStore(schema.store, { keyPath: schema.key });
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        try {
            return await new Promise((resolve, reject) => {
                const tx = database.transaction(schema.store, insert ? 'readwrite' : 'readonly');
                const store = tx.objectStore(schema.store);
                if (insert) store.put(insert);
                const all = store.getAll();
                tx.oncomplete = () => resolve(all.result);
                tx.onabort = () => reject(tx.error || Error('fixture transaction aborted'));
            });
        } finally { database.close(); }
    }, { schema, insert });
}

async function importFile(page, archive) {
    const payload = typeof archive === 'string' ? archive : JSON.stringify(archive);
    await fileInput(page).setInputFiles({ name: 'r22-synthetic.json', mimeType: 'application/json', buffer: Buffer.from(payload) });
}
function v2(localStorage, indexedDB) {
    return { _meta: { app: 'Chat Buddy', version: 2, exportedAt: '2026-01-01T00:00:00.000Z', includesIndexedDB: true }, localStorage, indexedDB };
}
async function retained(page) {
    return {
        main: await inspectStore(page, main), images: await inspectStore(page, images),
        local: await page.evaluate(keys => keys.map(key => localStorage.getItem(key)), [oldLocal, otherLocal]),
    };
}

test.beforeEach(async ({ page }) => {
    // Seed the same origin before app providers mount, without resetting
    // the imported language when the actual Settings page later reloads.
    await page.route('**/r22-storage-fixture', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>storage fixture</title>' }));
    await page.goto('/r22-storage-fixture');
    await page.evaluate(({ oldLocal, otherLocal }) => {
        localStorage.setItem('chat-buddy-lang', JSON.stringify('en'));
        localStorage.setItem('chat-buddy-onboarding-done', 'true');
        localStorage.setItem(oldLocal, 'prior raw bytes');
        localStorage.setItem(otherLocal, 'other raw bytes');
        localStorage.setItem('unrelated-origin-data', 'not owned by Chat Buddy');
    }, { oldLocal, otherLocal });
    await page.goto('/settings');
    await expect(page.getByRole('button', { name: /^Import Data:/ })).toBeVisible();
    await inspectStore(page, main, oldChat);
    await inspectStore(page, images, oldImage);
});

test('does not leave the first native store replaced when a later write transaction aborts after put success', async ({ page }) => {
    const before = await retained(page);
    await page.evaluate(id => {
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (record, ...args) {
            const request = put.call(this, record, ...args);
            if (this.name === 'images' && record.id === id) {
                // Real IndexedDB request success is not transaction commit.
                request.addEventListener('success', () => this.transaction.abort(), { once: true });
            }
            return request;
        };
    }, newImage.id);
    await importFile(page, v2({ [oldLocal]: 'new value' }, {
        [main.db]: { [main.store]: [newChat] }, [images.db]: { [images.store]: [newImage] },
    }));
    await expect(message(page)).toContainText('Import failed:');
    expect(await retained(page)).toEqual(before);
});

test('rolls back native stores and already-written local keys when the real localStorage quota rejects a later write', async ({ page }) => {
    const before = await retained(page);
    await importFile(page, v2({ [oldLocal]: 'new value', [otherLocal]: 'x'.repeat(6 * 1024 * 1024) }, {
        [main.db]: { [main.store]: [newChat] }, [images.db]: { [images.store]: [newImage] },
    }));
    await expect(message(page)).toContainText('Import failed:');
    expect(await retained(page)).toEqual(before);
    expect(await page.evaluate(() => localStorage.getItem('unrelated-origin-data'))).toBe('not owned by Chat Buddy');
});

test('rejects an explicitly empty restore store when IndexedDB is unavailable rather than reporting a partial success', async ({ page }) => {
    const before = await retained(page);
    await page.evaluate(() => {
        window.__r22FixtureIndexedDB = window.indexedDB;
        Object.defineProperty(window, 'indexedDB', { configurable: true, value: undefined });
    });
    await importFile(page, v2({ [oldLocal]: 'new value' }, { [main.db]: { [main.store]: [] } }));
    await expect(message(page)).toContainText('Import failed:');
    await page.evaluate(() => Object.defineProperty(window, 'indexedDB', { configurable: true, value: window.__r22FixtureIndexedDB }));
    expect(await retained(page)).toEqual(before);
});

test('rejects an explicitly malformed v2 database map without touching the local archive data', async ({ page }) => {
    const before = await retained(page);
    await importFile(page, v2({ [oldLocal]: 'new value' }, null));
    await expect(message(page)).toContainText('Import failed:');
    expect(await retained(page)).toEqual(before);
});

test('does not download a backup when an IndexedDB read succeeds but its transaction aborts', async ({ page }) => {
    const downloads = [];
    page.on('download', download => downloads.push(download));
    await page.evaluate(() => {
        const getAll = IDBObjectStore.prototype.getAll;
        IDBObjectStore.prototype.getAll = function (...args) {
            const request = getAll.apply(this, args);
            if (this.name === 'images' && this.transaction.mode === 'readonly') {
                request.addEventListener('success', () => this.transaction.abort(), { once: true });
            }
            return request;
        };
    });
    await page.getByRole('button', { name: /^Export Data:/ }).click();
    await expect(message(page)).toContainText('Export failed.');
    expect(downloads).toHaveLength(0);
});

test('reports incomplete compensation but still restores independent stores after a rollback transaction fails', async ({ page }) => {
    const before = await retained(page);
    await page.evaluate(id => {
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (record, ...args) {
            const request = put.call(this, record, ...args);
            // Only the old image re-insertion (compensation) fails, not the
            // first commit of the imported image or the original seed.
            if (this.name === 'images' && record.id === id) request.addEventListener('success', () => this.transaction.abort(), { once: true });
            return request;
        };
    }, oldImage.id);
    await importFile(page, v2({ [oldLocal]: 'new value', [otherLocal]: 'x'.repeat(6 * 1024 * 1024) }, {
        [main.db]: { [main.store]: [newChat] }, [images.db]: { [images.store]: [newImage] },
    }));
    await expect(message(page)).toContainText('some changes could not be rolled back');
    const after = await retained(page);
    expect(after.main).toEqual(before.main);
    expect(after.local).toEqual(before.local);
    expect(after.images).toEqual([newImage]);
});

test('does not overwrite another committed writer while compensating an interrupted restore', async ({ page }) => {
    const before = await retained(page);
    const later = { ...newChat, value: [{ text: 'Independent synthetic edit' }], updatedAt: 888 };
    await page.evaluate(async ({ later, imageId }) => {
        const independent = await new Promise((resolve, reject) => {
            const request = indexedDB.open('chat-buddy-main', 1);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (record, ...args) {
            const request = put.call(this, record, ...args);
            if (this.name === 'images' && record.id === imageId) {
                request.addEventListener('success', () => {
                    // Queue a real independent main-store writer before the
                    // failing image transaction unblocks compensation.
                    const tx = independent.transaction('kv', 'readwrite');
                    tx.objectStore('kv').put(later);
                    tx.oncomplete = () => independent.close();
                    tx.onabort = () => independent.close();
                    this.transaction.abort();
                }, { once: true });
            }
            return request;
        };
    }, { later, imageId: newImage.id });
    await importFile(page, v2({ [oldLocal]: 'new value' }, {
        [main.db]: { [main.store]: [newChat] }, [images.db]: { [images.store]: [newImage] },
    }));
    await expect(message(page)).toContainText('some changes could not be rolled back');
    const after = await retained(page);
    expect(after.main).toEqual([later]);
    expect(after.images).toEqual(before.images);
    expect(after.local).toEqual(before.local);
});

test('another same-origin tab holding the maintenance lock rejects a restore without queues or writes', async ({ page }) => {
    const before = await retained(page);
    const other = await page.context().newPage();
    await other.route('**/r22-lock-fixture', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>lock fixture</title>' }));
    await other.goto('/r22-lock-fixture');
    await other.evaluate(() => {
        void navigator.locks.request('chat-buddy:local-backup-maintenance', () => new Promise(resolve => { window.__r22ReleaseLock = resolve; }));
    });
    try {
        await expect.poll(() => other.evaluate(() => typeof window.__r22ReleaseLock)).toBe('function');
        const archive = v2({ [oldLocal]: 'new value' }, { [main.db]: { [main.store]: [newChat] } });
        await importFile(page, archive);
        await expect(message(page)).toContainText('Another local data operation is in progress');
        expect(await retained(page)).toEqual(before);
        await other.evaluate(() => window.__r22ReleaseLock());
        await expect.poll(() => other.evaluate(async () => (await navigator.locks.query()).held.length)).toBe(0);
        await importFile(page, archive);
        await expect(message(page)).toContainText('items restored. Reload to apply.');
        expect(await inspectStore(page, main)).toEqual([newChat]);
        expect(await inspectStore(page, images)).toEqual(before.images);
    } finally { await other.close(); }
});

test('a real shared startup-style permit rejects import; its release permits one explicit retry', async ({ page }) => {
    const before = await retained(page);
    const other = await page.context().newPage();
    await other.route('**/r29-shared-lock-fixture', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>shared lock fixture</title>' }));
    await other.goto('/r29-shared-lock-fixture');
    try {
        await other.evaluate(name => new Promise(resolve => {
            void navigator.locks.request(name, { mode: 'shared' }, () => new Promise(release => {
                window.__r29ReleaseShared = release; resolve();
            }));
        }), MAINTENANCE_LOCK);
        const archive = v2({ [oldLocal]: 'new value' }, { [main.db]: { [main.store]: [newChat] } });
        await importFile(page, archive);
        await expect(message(page)).toContainText('Another local data operation is in progress');
        expect(await retained(page)).toEqual(before);
        await other.evaluate(() => { window.__r29ReleaseShared(); delete window.__r29ReleaseShared; });
        await expectLocalDataReady(page);
        await importFile(page, archive);
        await expect(message(page)).toContainText('items restored. Reload to apply.');
        expect(await inspectStore(page, main)).toEqual([newChat]);
        expect(await inspectStore(page, images)).toEqual(before.images);
    } finally { await other.close(); }
});

test('round-trips JSON-backed language preferences, exact retained records and original v2 shape through Settings and reload', async ({ page }) => {
    await page.evaluate(() => {
        localStorage.setItem('chat-buddy-lang', JSON.stringify('zh'));
        localStorage.setItem('chat-buddy-ai-lang', JSON.stringify('en'));
        window.dispatchEvent(new StorageEvent('storage', { key: 'chat-buddy-lang' }));
        const open = IDBFactory.prototype.open, close = IDBDatabase.prototype.close;
        const tracked = new WeakSet();
        window.__r22Connections = { opened: [], closed: [] };
        IDBFactory.prototype.open = function (...args) {
            const request = open.apply(this, args);
            request.addEventListener('success', () => {
                tracked.add(request.result);
                window.__r22Connections.opened.push(request.result.name);
            }, { once: true });
            return request;
        };
        IDBDatabase.prototype.close = function () {
            if (tracked.has(this)) window.__r22Connections.closed.push(this.name);
            return close.call(this);
        };
    });
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
    const downloaded = page.waitForEvent('download');
    await page.getByRole('button', { name: /^导出数据:/ }).click();
    const archive = JSON.parse(await readFile(await (await downloaded).path(), 'utf8'));
    const connections = await page.evaluate(() => window.__r22Connections);
    expect(connections.opened).toHaveLength(5);
    expect(connections.closed.sort()).toEqual(connections.opened.sort());
    expect(archive._meta).toMatchObject({ app: 'Chat Buddy', version: 2, includesIndexedDB: true });
    expect(archive.localStorage['chat-buddy-lang']).toBe('zh');
    expect(archive.localStorage['chat-buddy-ai-lang']).toBe('en');
    expect(archive.indexedDB[main.db][main.store]).toContainEqual(oldChat);
    expect(archive.indexedDB[images.db][images.store]).toContainEqual(oldImage);
    expect(archive.localStorage).not.toHaveProperty('unrelated-origin-data');
    await page.evaluate(() => {
        localStorage.setItem('chat-buddy-lang', JSON.stringify('en'));
        localStorage.setItem('chat-buddy-ai-lang', JSON.stringify('auto'));
        window.dispatchEvent(new StorageEvent('storage', { key: 'chat-buddy-lang' }));
    });
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await importFile(page, archive);
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
    await expect(message(page)).toContainText('项数据，请刷新页面。');
    expect(await page.evaluate(() => [localStorage.getItem('chat-buddy-lang'), localStorage.getItem('chat-buddy-ai-lang')])).toEqual(['"zh"', '"en"']);
    await page.getByRole('button', { name: '立即刷新', exact: false }).click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
    expect(await inspectStore(page, main)).toContainEqual(oldChat);
    expect(await inspectStore(page, images)).toContainEqual(oldImage);
});

test('a successful restore clears exactly the explicit empty store without treating an omitted store as empty', async ({ page }) => {
    await importFile(page, v2({ [oldLocal]: 'new value' }, { [main.db]: { [main.store]: [] } }));
    await expect(message(page)).toContainText('items restored. Reload to apply.');
    expect(await inspectStore(page, main)).toEqual([]);
    expect(await inspectStore(page, images)).toContainEqual(oldImage);
    expect(await page.evaluate(key => localStorage.getItem(key), oldLocal)).toBe('new value');
});


test('privacy clear continues clearing independently available data after a real localStorage remove request throws', async ({ page }) => {
    await page.evaluate(key => {
        const remove = Storage.prototype.removeItem;
        Storage.prototype.removeItem = function (name) {
            if (this === localStorage && name === key) throw new DOMException('synthetic inaccessible key', 'SecurityError');
            return remove.call(this, name);
        };
    }, otherLocal);
    const dialogs = [];
    page.on('dialog', async dialog => { dialogs.push(dialog.message()); await dialog.accept(); });
    await page.getByRole('button', { name: 'Log Out', exact: true }).click();
    await expect.poll(() => dialogs).toContain('Some local data could not be cleared. Please try again.');
    const after = await retained(page);
    expect(after.main).toEqual([]);
    expect(after.images).toEqual([]);
    expect(after.local).toEqual([null, 'other raw bytes']);
    expect(await page.evaluate(() => localStorage.getItem('unrelated-origin-data'))).toBe('not owned by Chat Buddy');
});

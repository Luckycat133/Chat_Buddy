import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { expectLocalDataReady } from './helpers/local-data-readiness.js';

test.use({ serviceWorkers: 'block' });
const dbName = 'chat-buddy-memories', storeName = 'memories';
const prefix = 'chat-buddy:local-memory-consent-v1:';
const seed = (id, characterId, fact) => {
    const timestamp = Date.now();
    return { id, characterId, fact, category: 'fact', importance: 7, timestamp, lastRecalledAt: timestamp, isForgotten: false };
};
const luna = () => seed('luna-original', 'ai-1', 'Synthetic Luna-only remembered fact');
const max = () => seed('max-original', 'ai-2', 'Synthetic Max-only remembered fact');
const chats = () => ['ai-1', 'ai-2'].map(id => ({
    id: 'r28-' + id, name: id === 'ai-1' ? 'Luna' : 'Max', participants: ['user-me', id],
    messages: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
}));
const archive = (rows, localStorage = {}) => ({ _meta: { app: 'Chat Buddy', version: 2 }, localStorage, indexedDB: { [dbName]: { [storeName]: rows } } });

test.beforeEach(async ({ context }) => {
    await context.route('**/*', route => /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(route.request().url())
        ? route.continue() : route.abort('blockedbyclient'));
});
async function boot(page, { rows = [], api = false } = {}) {
    await page.route('**/r28-memory-fixture', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>R28 local fixture</title>' }));
    await page.goto('/r28-memory-fixture');
    await page.evaluate(async ({ rows, chats, api, dbName, storeName }) => {
        localStorage.setItem('chat-buddy-lang', '"en"'); localStorage.setItem('chat-buddy-onboarding-done', 'true');
        localStorage.setItem('chat-buddy-chats', JSON.stringify(chats));
        if (api) {
            localStorage.setItem('chat-buddy:api-config', JSON.stringify({ baseUrl: location.origin + '/r28-synthetic-model/v1', model: 'synthetic-r28', maxRetries: 0 }));
            sessionStorage.setItem('chat-buddy:session-api-key', 'synthetic-r28-loopback-only');
        }
        const db = await new Promise((resolve, reject) => {
            const req = indexedDB.open(dbName, 1);
            req.onupgradeneeded = () => {
                const store = req.result.createObjectStore(storeName, { keyPath: 'id' });
                store.createIndex('byCharacter', 'characterId', { unique: false });
                store.createIndex('byCharacterAndImportance', ['characterId', 'importance'], { unique: false });
            };
            req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
        });
        try {
            await new Promise((resolve, reject) => {
                const tx = db.transaction(storeName, 'readwrite'), store = tx.objectStore(storeName);
                for (const row of rows) store.put(row);
                tx.oncomplete = resolve; tx.onabort = () => reject(tx.error);
            });
        } finally { db.close(); }
    }, { rows, chats: chats(), api, dbName, storeName });
}
async function rows(page) {
    return page.evaluate(async ({ dbName, storeName }) => {
        const db = await new Promise((resolve, reject) => {
            const req = indexedDB.open(dbName, 1);
            req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
        });
        try { return await new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, 'readonly'), read = tx.objectStore(storeName).getAll();
            tx.oncomplete = () => resolve(read.result); tx.onabort = () => reject(tx.error);
        }); } finally { db.close(); }
    }, { dbName, storeName });
}
async function memoryPanel(page, name = 'Luna') {
    await page.goto('/settings');
    await page.getByRole('button', { name: /Character Memory/ }).click();
    const selector = page.getByRole('dialog', { name: 'Select Character' });
    await expect(selector).toBeVisible();
    await selector.getByRole('button', { name: new RegExp(name.replace(/[.*+?^$${}()|[\]\\]/g, '\\$&')) }).click();
    const panel = page.getByRole('dialog', { name: new RegExp(name.replace(/[.*+?^$${}()|[\]\\]/g, '\\$&') + "'s Memory") });
    await expect(panel).toBeVisible();
    await expect(panel.getByTitle('Refresh')).toBeEnabled();
    return panel;
}
async function optIn(page) {
    const panel = await memoryPanel(page), checkbox = panel.getByRole('checkbox', { name: 'Remember future messages' });
    await expect(checkbox).not.toBeChecked();
    // The controlled checkbox changes only after async native guard/receipt.
    await checkbox.click(); await expect(checkbox).toBeChecked();
    await expect(panel.getByRole('checkbox', { name: 'Allow other authorized characters to request these memories' })).not.toBeChecked();
    // Consent publication also refreshes the management read. Do not race
    // that genuine shared lock when the next step is an exclusive restore.
    await expect(panel.getByTitle('Refresh')).toBeEnabled();
    return panel;
}
async function lateAbort(page, method) {
    await page.evaluate(({ method, storeName }) => {
        const original = IDBObjectStore.prototype[method];
        window.__r28Method = original;
        IDBObjectStore.prototype[method] = function (...args) {
            const request = original.apply(this, args);
            if (this.name === storeName) request.addEventListener('success', () => this.transaction.abort(), { once: true });
            return request;
        };
    }, { method, storeName });
}
async function releaseAbort(page, method) {
    await page.evaluate(method => { IDBObjectStore.prototype[method] = window.__r28Method; delete window.__r28Method; }, method);
}
async function importRows(page, memories, local = {}) {
    await expectLocalDataReady(page);
    await page.locator('input[type=file][accept=".json"]').setInputFiles({
        name: 'r28-backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(archive(memories, local))),
    });
    await expect(page.locator('.import-msg-success')).toBeVisible();
}
async function mockModel(page, { delayed = false } = {}) {
    const captured = [];
    let release, entered;
    const wait = new Promise(resolve => { release = resolve; });
    const started = new Promise(resolve => { entered = resolve; });
    let normal = 0, extractions = 0;
    await page.route('**/r28-synthetic-model/v1/chat/completions', async route => {
        const body = route.request().postDataJSON();
        const messages = body.messages || [];
        const extraction = messages.some(message => message.role === 'system' && String(message.content).includes('extract durable, long-term-user facts'));
        captured.push({ extraction, messages });
        let content;
        if (extraction) {
            const index = ++extractions;
            if (delayed) { entered(); await wait; }
            content = JSON.stringify({ facts: [{ fact: 'Synthetic newly learned fact ' + index, category: 'fact', importance: 7 }] });
        } else content = 'R28 synthetic reply ' + ++normal;
        try { await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] }) }); }
        catch (error) {
            // A consent withdrawal can abort the synthetic in-flight fetch.
            if (!delayed || !extraction) throw error;
        }
    });
    return { captured, started, release };
}
async function send(page, text, replyNumber) {
    const form = page.locator('form');
    await form.getByPlaceholder('Type a message...').fill(text);
    await form.getByRole('button', { name: 'Send', exact: true }).click();
    if (replyNumber) await expect(page.getByText('R28 synthetic reply ' + replyNumber, { exact: true })).toBeVisible();
}

test('actual local chatbot never reads or learns durable memories before consent', async ({ page }) => {
    const old = [luna(), max()]; await boot(page, { rows: old, api: true });
    const model = await mockModel(page);
    await page.goto('/chat/r28-ai-1');
    await send(page, 'I like green notebooks.', 1);
    expect(model.captured.filter(call => call.extraction)).toHaveLength(0);
    expect(model.captured.filter(call => !call.extraction).length).toBeGreaterThan(0);
    expect(JSON.stringify(model.captured)).not.toContain(old[0].fact);
    expect(JSON.stringify(model.captured)).not.toContain(old[1].fact);
    expect(await rows(page)).toEqual(old);
});

test('actual explicitly opted-in fresh send learns a real native memory and only recalls its own preceding library', async ({ page }) => {
    const old = [luna(), max()]; await boot(page, { rows: old, api: true });
    const model = await mockModel(page);
    await optIn(page);
    await page.goto('/chat/r28-ai-1');
    await send(page, 'I like green notebooks.', 1);
    const extraction = model.captured.filter(call => call.extraction);
    const reply = model.captured.filter(call => !call.extraction);
    expect(extraction).toHaveLength(1);
    expect(JSON.stringify(extraction)).toContain(old[0].fact);
    expect(JSON.stringify(extraction)).not.toContain(old[1].fact);
    expect(JSON.stringify(reply)).toContain(old[0].fact);
    expect(JSON.stringify(reply)).not.toContain(old[1].fact);
    expect(JSON.stringify(reply)).not.toContain('Synthetic newly learned fact 1');
    const stored = await rows(page);
    expect(stored).toHaveLength(3);
    expect(stored).toEqual(expect.arrayContaining([expect.objectContaining({ ...old[0], lastRecalledAt: expect.any(Number) }), old[1], expect.objectContaining({ characterId: 'ai-1', fact: 'Synthetic newly learned fact 1', isForgotten: false })]));
    expect(stored.find(row => row.id === old[0].id).lastRecalledAt).toBeGreaterThanOrEqual(old[0].lastRecalledAt);
    expect(stored.filter(row => row.characterId === 'ai-2')).toEqual([old[1]]);
});

test('actual native late add abort never becomes a learned memory while the chat may complete', async ({ page }) => {
    const old = [luna(), max()]; await boot(page, { rows: old, api: true });
    const model = await mockModel(page); await optIn(page); await page.goto('/chat/r28-ai-1');
    await lateAbort(page, 'add');
    try {
        await send(page, 'I like green notebooks.', 1);
        expect(model.captured.filter(call => call.extraction)).toHaveLength(1);
        // Recall may truthfully update lastRecalledAt on the selected row.
        expect((await rows(page)).map(({ id, characterId, fact }) => ({ id, characterId, fact }))).toEqual(old.map(({ id, characterId, fact }) => ({ id, characterId, fact })));
    } finally { await releaseAbort(page, 'add'); }
});

test('actual native failed forget keeps the old fact visible; committed forget affects only the selected character', async ({ page }) => {
    const old = [luna(), max()]; await boot(page, { rows: old });
    const panel = await memoryPanel(page);
    await expect(panel.getByText(old[0].fact)).toBeVisible();
    await expect(panel.getByText(old[1].fact)).toHaveCount(0);
    await lateAbort(page, 'put');
    try {
        await panel.getByRole('button', { name: 'Forget this memory' }).click();
        await expect(panel.getByRole('alert')).toContainText('Could not update memories');
        expect(await rows(page)).toEqual(old);
        await expect(panel.getByText(old[0].fact)).toBeVisible();
    } finally { await releaseAbort(page, 'put'); }
    await panel.getByRole('button', { name: 'Forget this memory' }).click();
    await expect(panel.getByText('No memories yet')).toBeVisible();
    expect(await rows(page)).toEqual([{ ...old[0], isForgotten: true }, old[1]]);
});

test('actual cross-tab restore replaces raw facts but a portable archive cannot activate device consent', async ({ page, context }) => {
    const old = [luna(), max()]; await boot(page, { rows: old });
    const panel = await optIn(page);
    const previous = await page.evaluate(prefix => JSON.parse(localStorage.getItem(prefix + 'ai-1')), prefix);
    const other = await context.newPage(); await other.goto('/settings');
    try {
        const replacement = { ...old[0], fact: 'New restored Luna memory' };
        await importRows(other, [replacement, old[1]], { [prefix + 'ai-2']: { ...previous, share: true } });
        await expect(panel.getByText(replacement.fact)).toBeVisible();
        await expect(panel.getByText(old[0].fact)).toHaveCount(0);
        expect(await page.evaluate(prefix => localStorage.getItem(prefix + 'ai-2'), prefix)).toBeNull();
        const current = await page.evaluate(prefix => JSON.parse(localStorage.getItem(prefix + 'ai-1')), prefix);
        expect(current.enabledAt).toBe(previous.enabledAt);
        expect(current.epoch).not.toBe(previous.epoch);
        await page.bringToFront();
        await expect(panel.getByRole('checkbox', { name: 'Remember future messages' })).toBeChecked();
        page.once('dialog', dialog => dialog.accept());
        await panel.getByRole('button', { name: 'Clear All Memories' }).click();
        await expect(panel.getByText('No memories yet')).toBeVisible();
        expect(await rows(page)).toEqual([{ ...replacement, isForgotten: true }, old[1]]);
        const pending = other.waitForEvent('download');
        await other.getByRole('button', { name: /^Export Data:/ }).click();
        const payload = JSON.parse(await readFile(await (await pending).path(), 'utf8'));
        expect(Object.keys(payload.localStorage).filter(key => key.startsWith(prefix))).toEqual([]);
        expect(payload.indexedDB[dbName][storeName]).toEqual([{ ...replacement, isForgotten: true }, old[1]]);
    } finally { await other.close(); }
});

test('actual empty clear in another tab fences a pending optional extraction without re-learning prior content', async ({ page, context }) => {
    await boot(page, { api: true }); const model = await mockModel(page, { delayed: true });
    await optIn(page); await page.goto('/chat/r28-ai-1');
    await send(page, 'I like green notebooks.');
    await model.started;
    const other = await context.newPage();
    try {
        const panel = await memoryPanel(other);
        await expect(panel.getByText('No memories yet')).toBeVisible();
        const original = await other.evaluate(prefix => JSON.parse(localStorage.getItem(prefix + 'ai-1')), prefix);
        other.once('dialog', dialog => dialog.accept());
        await panel.getByRole('button', { name: 'Clear All Memories' }).click();
        await expect.poll(() => other.evaluate(prefix => JSON.parse(localStorage.getItem(prefix + 'ai-1')).epoch, prefix)).not.toBe(original.epoch);
        await expect(panel.getByRole('button', { name: 'Clear All Memories' })).toBeEnabled();
        expect(await rows(other)).toEqual([]);
        model.release();
        await expect(page.getByText('R28 synthetic reply 1', { exact: true })).toBeVisible();
        expect(await rows(page)).toEqual([]);
        expect(model.captured.filter(call => call.extraction)).toHaveLength(1);
    } finally { model.release(); await other.close(); }
});

test('actual unavailable legacy character remains manageable without gaining consent or showing another character’s facts', async ({ page }) => {
    const retired = seed('retired-row', 'custom-agent-retired-r28', 'Retained unavailable assistant memory');
    const other = max();
    await boot(page, { rows: [retired, other] });
    const panel = await memoryPanel(page, 'Unavailable local character (custom-agent-retired-r28)');
    await expect(panel.getByText(retired.fact)).toBeVisible();
    await expect(panel.getByText(other.fact)).toHaveCount(0);
    await expect(panel.getByRole('checkbox', { name: 'Remember future messages' })).toBeDisabled();
    await expect(panel.getByRole('checkbox', { name: 'Remember future messages' })).not.toBeChecked();
    page.once('dialog', dialog => dialog.accept());
    await panel.getByRole('button', { name: 'Clear All Memories' }).click();
    await expect(panel.getByText('No memories yet')).toBeVisible();
    expect(await rows(page)).toEqual([other, { ...retired, isForgotten: true }]);
});

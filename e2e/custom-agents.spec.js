import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';

test.use({ serviceWorkers: 'block' });
const dbName = 'chat-buddy-agents', storeName = 'custom-agents';
const chatDb = 'chat-buddy-main', chatKey = 'chat-buddy-chats';
const seedAgent = (id = 'custom-agent-r27', name = 'Local Fixture Assistant') => ({ id, name, name_zh: name,
    personality: 'Synthetic local description', systemPrompt: 'Synthetic prompt only; never call external services in this fixture.', skills: [],
    color: 'from-blue-500 to-cyan-400', agentType: 'task-specialist', category: 'custom', isCustom: true, toolsEnabled: false, createdAt: 1, updatedAt: 2 });
function topics(agentId) {
    const stamp = new Date().toISOString();
    return [1, 2].map(index => ({ id: `r27-topic-${index}`, name: `Independent topic ${index}`, participants: ['user-me', agentId],
        messages: [{ id: `r27-message-${index}`, senderId: 'user-me', content: `Preserved historical content ${index}`, timestamp: stamp, status: 'sent', readBy: ['user-me'] }],
        createdAt: stamp, updatedAt: stamp }));
}

test.beforeEach(async ({ context }) => {
    await context.route('**/*', route => /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(route.request().url())
        ? route.continue() : route.abort('blockedbyclient'));
});
async function boot(page, { agents = [], chats = [], source = 'local' } = {}) {
    await page.route('**/r27-agent-fixture', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>agent fixture</title>' }));
    await page.goto('/r27-agent-fixture');
    await page.evaluate(({ agents, chats, source, dbName, storeName, chatDb, chatKey }) => {
        localStorage.setItem('chat-buddy-lang', '"en"'); localStorage.setItem('chat-buddy-onboarding-done', 'true');
        if (source === 'local' && chats.length) localStorage.setItem(chatKey, JSON.stringify(chats));
        async function putRows(dbName, storeName, keyPath, rows) {
            const db = await new Promise((resolve, reject) => {
                const request = indexedDB.open(dbName, 1);
                request.onupgradeneeded = () => {
                    const store = request.result.createObjectStore(storeName, { keyPath });
                    if (storeName === 'custom-agents') store.createIndex('byCreatedAt', 'createdAt', { unique: false });
                };
                request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
            });
            try {
                await new Promise((resolve, reject) => {
                    const tx = db.transaction(storeName, 'readwrite'), store = tx.objectStore(storeName);
                    for (const row of rows) store.put(row);
                    tx.oncomplete = resolve; tx.onabort = () => reject(tx.error || new Error('fixture write aborted'));
                });
            } finally { db.close(); }
        }
        return putRows(dbName, storeName, 'id', agents).then(() => source === 'indexedDB' && chats.length ?
            putRows(chatDb, 'kv', 'key', [{ key: chatKey, value: chats, updatedAt: 1 }]) : undefined);
    }, { agents, chats, source, dbName, storeName, chatDb, chatKey });
}
async function rows(page, store = storeName) {
    return page.evaluate(async ({ store, name }) => {
        const db = await new Promise((resolve, reject) => {
            const req = indexedDB.open(name, 1);
            req.onupgradeneeded = () => { const object = req.result.createObjectStore(store, { keyPath: store === 'kv' ? 'key' : 'id' }); if (store !== 'kv') object.createIndex('byCreatedAt', 'createdAt'); };
            req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
        });
        try {
            return await new Promise((resolve, reject) => {
                const tx = db.transaction(store, 'readonly'), req = tx.objectStore(store).getAll();
                tx.oncomplete = () => resolve(req.result); tx.onabort = () => reject(tx.error || new Error('fixture read aborted'));
            });
        } finally { db.close(); }
    }, { store, name: store === 'kv' ? chatDb : dbName });
}
async function openCreate(page) {
    const create = page.getByRole('button', { name: 'Create', exact: true });
    await expect(create).toBeEnabled(); await create.click();
    const dialog = page.getByRole('dialog', { name: 'Create Custom Agent' }); await expect(dialog).toBeVisible();
    return dialog;
}
async function openEdit(page, name) {
    await page.getByRole('button', { name: `Edit ${name}`, exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Edit Agent' }); await expect(dialog).toBeVisible();
    return dialog;
}
async function draft(dialog, name) {
    await dialog.getByRole('textbox', { name: 'Name *', exact: true }).fill(name);
    await dialog.getByPlaceholder('You are a specialized assistant that...').fill('Local synthetic system prompt');
}
async function lateAbort(page, method) {
    await page.evaluate(({ method, storeName }) => {
        const original = IDBObjectStore.prototype[method]; window.__r27Method = original;
        IDBObjectStore.prototype[method] = function (...args) {
            const req = original.apply(this, args);
            if (this.name === storeName) req.addEventListener('success', () => this.transaction.abort(), { once: true });
            return req;
        };
    }, { method, storeName });
}
async function releaseAbort(page, method) { await page.evaluate(method => { IDBObjectStore.prototype[method] = window.__r27Method; delete window.__r27Method; }, method); }
const archive = agents => ({ _meta: { app: 'Chat Buddy', version: 2 }, localStorage: {}, indexedDB: { [dbName]: { [storeName]: agents } } });
async function importAgents(page, agents) {
    await page.locator('input[type=file][accept=".json"]').setInputFiles({ name: 'r27-backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(archive(agents))) });
    await expect(page.locator('.import-msg-success')).toBeVisible();
}
async function expectTopics(page) {
    await expect(page.getByRole('button', { name: /Independent topic 1/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /Independent topic 2/ })).toBeVisible();
}
async function expectStoredTopics(page) {
    await expect.poll(async () => (await rows(page, 'kv')).find(row => row.key === chatKey)?.value.map(chat => chat.id).sort()).toEqual(['r27-topic-1', 'r27-topic-2']);
    const primary = (await rows(page, 'kv')).find(row => row.key === chatKey).value;
    expect(primary.map(chat => [chat.id, chat.messages.map(msg => msg.id)]).sort()).toEqual([['r27-topic-1', ['r27-message-1']], ['r27-topic-2', ['r27-message-2']]]);
}

for (const source of ['local', 'indexedDB']) {
    test(`actual cold assistant deep link restores its two independent topics from ${source} without visiting Agents first`, async ({ page }) => {
        const agent = seedAgent(); await boot(page, { agents: [agent], chats: topics(agent.id), source });
        await page.goto('/agents/' + agent.id);
        await expect(page.getByRole('heading', { name: agent.name, exact: true })).toBeVisible();
        await expectTopics(page);
        await page.getByRole('button', { name: /Independent topic 1/ }).click();
        await expect(page.locator('[data-message-id="r27-message-1"]').getByText('Preserved historical content 1', { exact: true })).toBeVisible();
        await page.getByRole('button', { name: /Independent topic 2/ }).click();
        await expect(page.locator('[data-message-id="r27-message-2"]').getByText('Preserved historical content 2', { exact: true })).toBeVisible();
        await expect(page.locator('[data-message-id="r27-message-1"]')).toHaveCount(0);
        await expectStoredTopics(page);
        await page.reload(); await expectTopics(page);
        await expectStoredTopics(page);
    });
}

test('actual assistant create and edit publish only native transaction receipts; late add/put abort leave the editor open', async ({ page }) => {
    await boot(page); await page.goto('/agents');
    const create = await openCreate(page); await draft(create, 'R27 Created Assistant');
    await lateAbort(page, 'add');
    try {
        await create.getByRole('button', { name: 'Save', exact: true }).click();
        await expect(create.getByRole('alert')).toHaveText('The assistant was not saved. Please try again.');
        expect(await rows(page)).toEqual([]);
    } finally { await releaseAbort(page, 'add'); }
    await create.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(create).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Start chatting with R27 Created Assistant' })).toBeVisible();
    const [original] = await rows(page); expect(original).toMatchObject({ id: expect.stringMatching(/^custom-agent-/), name: 'R27 Created Assistant', toolsEnabled: false });
    const edit = await openEdit(page, original.name); await edit.getByRole('textbox', { name: 'Name *', exact: true }).fill('R27 Edited Assistant');
    await lateAbort(page, 'put');
    try {
        await edit.getByRole('button', { name: 'Save', exact: true }).click();
        await expect(edit.getByRole('alert')).toHaveText('The assistant was not saved. Please try again.');
        expect(await rows(page)).toEqual([original]);
    } finally { await releaseAbort(page, 'put'); }
    await edit.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(edit).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Start chatting with R27 Edited Assistant' })).toBeVisible();
    expect(await rows(page)).toEqual([expect.objectContaining({ id: original.id, createdAt: original.createdAt, name: 'R27 Edited Assistant' })]);
});

test('actual native late delete abort does not withdraw an assistant; committed delete keeps its two old topics accessible', async ({ page }) => {
    const agent = seedAgent(); await boot(page, { agents: [agent], chats: topics(agent.id) });
    await page.goto('/agents'); const edit = await openEdit(page, agent.name);
    await lateAbort(page, 'delete');
    try {
        page.once('dialog', dialog => dialog.accept()); await edit.getByRole('button', { name: 'Delete', exact: true }).click();
        await expect(edit.getByRole('alert')).toHaveText('The assistant was not deleted. Please try again.');
        expect(await rows(page)).toEqual([agent]);
    } finally { await releaseAbort(page, 'delete'); }
    page.once('dialog', dialog => dialog.accept()); await edit.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(edit).toHaveCount(0); expect(await rows(page)).toEqual([]);
    await expect(page.getByRole('button', { name: `Start chatting with ${agent.name}` })).toHaveCount(0);
    const retained = page.getByRole('region', { name: 'Retained local assistant topics' });
    await expect(retained).toBeVisible();
    await retained.getByRole('button', { name: /Open retained topics/ }).click();
    await expectTopics(page);
    await expect(page.getByText(/This assistant is unavailable\. Existing conversations are preserved/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'New Topic', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: /Independent topic 1/ }).click();
    await expect(page.locator('[data-message-id="r27-message-1"]')).toBeVisible();
    await expect(page.locator('form')).toHaveCount(0);
    await expectStoredTopics(page);
});

test('actual same-ID native restore in another tab fences an old editor and an explicit empty catalog leaves history', async ({ page, context }) => {
    const agent = seedAgent(); await boot(page, { agents: [agent], chats: topics(agent.id) });
    await page.goto('/agents'); const edit = await openEdit(page, agent.name);
    await edit.getByRole('textbox', { name: 'Name *', exact: true }).fill('Old editor must not win');
    const other = await context.newPage(); await other.goto('/settings');
    try {
        const replacement = { ...agent, name: 'R27 Restored Assistant', systemPrompt: 'A different restored local prompt', historicalExtra: { retained: true } };
        // Deliberately reuse updatedAt: a timestamp-only compare would admit the old form.
        await importAgents(other, [replacement]);
        await edit.getByRole('button', { name: 'Save', exact: true }).click();
        await expect(edit.getByRole('alert')).toContainText('This assistant changed or was removed');
        expect(await rows(page)).toEqual([replacement]);
        await edit.getByRole('button', { name: 'Cancel', exact: true }).click();
        await expect(page.getByRole('button', { name: 'Start chatting with R27 Restored Assistant' })).toBeVisible();
        await importAgents(other, []);
        await expect(page.getByRole('button', { name: 'Start chatting with R27 Restored Assistant' })).toHaveCount(0);
        expect(await rows(page)).toEqual([]);
        await page.goto('/agents/' + agent.id); await expectTopics(page); await expectStoredTopics(page);
    } finally { await other.close(); }
});

test('actual assistant mutation respects the existing native backup-maintenance lock and can retry without duplicates', async ({ page, context }) => {
    await boot(page); await page.goto('/agents'); const edit = await openCreate(page); await draft(edit, 'R27 Locked Assistant');
    const other = await context.newPage(); await other.goto('/settings');
    await other.evaluate(async () => {
        let ready; const acquired = new Promise(resolve => { ready = resolve; });
        void navigator.locks.request('chat-buddy:local-backup-maintenance', async () => { ready(); await new Promise(resolve => { window.__r27Release = resolve; }); });
        await acquired;
    });
    try {
        await edit.getByRole('button', { name: 'Save', exact: true }).click();
        await expect(edit.getByRole('alert')).toHaveText('Another local data operation is in progress. Wait for it to finish.');
        expect(await rows(page)).toEqual([]);
    } finally {
        await other.evaluate(() => window.__r27Release());
        await expect.poll(() => other.evaluate(async () => (await navigator.locks.query()).held.some(lock => lock.name === 'chat-buddy:local-backup-maintenance'))).toBe(false);
        await other.close();
    }
    await edit.getByRole('button', { name: 'Save', exact: true }).click(); await expect(edit).toHaveCount(0);
    expect(await rows(page)).toEqual([expect.objectContaining({ name: 'R27 Locked Assistant' })]);
});

test('actual malformed historical custom rows and built-in identity conflicts stay raw and exportable, never replace the native catalog', async ({ page }) => {
    const good = seedAgent('custom-agent-good', 'R27 Good Assistant');
    const collision = seedAgent('agent-coder', 'Shadow fixture');
    const malformed = { ...seedAgent('custom-agent-bad'), name: 10, historicalExtra: 'retain raw row' };
    await boot(page, { agents: [good, collision, malformed] }); await page.goto('/agents');
    await expect(page.getByRole('button', { name: 'Start chatting with R27 Good Assistant' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Start chatting with Coder', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Start chatting with Shadow fixture' })).toHaveCount(0);
    await expect(page.getByText(/Some historical assistant records are incomplete or conflicting/)).toBeVisible();
    await page.goto('/settings'); const pending = page.waitForEvent('download');
    await page.getByRole('button', { name: /^Export Data:/ }).click(); const downloaded = await pending;
    const payload = JSON.parse(await readFile(await downloaded.path(), 'utf8'));
    const retained = payload.indexedDB[dbName][storeName];
    expect(retained).toHaveLength(3);
    expect(retained).toEqual(expect.arrayContaining([good, collision, malformed]));
});

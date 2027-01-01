import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';

test.use({ serviceWorkers: 'block' });
const main = 'chat-buddy-main', docsKey = 'chat-buddy-documents', indexKey = 'chat-buddy-rag-index';
const migrationKey = '__chat_buddy_document_migration_v1';
const MAX = 5 * 1024 * 1024;
const stamp = '2027-01-01T00:00:00.000Z';
const legacyDoc = (id, name, content) => ({ id, name, content, size: Buffer.byteLength(content), type: 'txt', addedAt: stamp });
const legacyChunk = (documentId, content) => ({ documentId, documentName: 'legacy', chunkIndex: 0, content, keywords: ['legacy'] });

test.beforeEach(async ({ context }) => {
    // No real provider or external resource is contacted by these local file
    // workflows, regardless of which Web build the CI uses.
    await context.route('**/*', route => /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(route.request().url())
        ? route.continue() : route.abort('blockedbyclient'));
});
async function boot(page, seed = {}) {
    await page.route('**/r25-doc-fixture', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>document fixture</title>' }));
    await page.goto('/r25-doc-fixture');
    await page.evaluate(values => {
        localStorage.setItem('chat-buddy-lang', '"en"');
        localStorage.setItem('chat-buddy-onboarding-done', 'true');
        for (const [key, value] of Object.entries(values)) localStorage.setItem(key, JSON.stringify(value));
    }, seed);
}
async function readPair(page) {
    return page.evaluate(async ({ main, docsKey, indexKey }) => {
        const db = await new Promise((resolve, reject) => {
            const req = indexedDB.open(main, 1);
            req.onupgradeneeded = () => req.result.createObjectStore('kv', { keyPath: 'key' });
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
        try {
            return await new Promise((resolve, reject) => {
                const tx = db.transaction('kv', 'readonly');
                const store = tx.objectStore('kv'), docs = store.get(docsKey), index = store.get(indexKey);
                tx.oncomplete = () => resolve({ documents: docs.result?.value ?? [], indexedChunks: index.result?.value ?? [],
                    docsPresent: docs.result !== undefined, indexPresent: index.result !== undefined });
                tx.onabort = () => reject(tx.error || new Error('fixture read aborted'));
            });
        } finally { db.close(); }
    }, { main, docsKey, indexKey });
}
async function openKB(page, navigate = true) {
    if (navigate) await page.goto('/settings');
    await page.getByRole('button', { name: /^Knowledge Base:/ }).click();
    const panel = page.getByRole('dialog', { name: 'Knowledge Base' });
    await expect(panel).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Upload Document', exact: true })).toBeEnabled();
    return panel;
}
const upload = async (panel, name, mimeType, buffer) => panel.locator('input[type=file]').setInputFiles({ name, mimeType, buffer });
const closeKB = panel => panel.getByRole('button', { name: 'Close', exact: true }).click();
async function importArchive(page, archive) {
    await page.locator('input[type=file][accept=".json"]').setInputFiles({
        name: 'r25-local.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(archive)),
    });
    await expect(page.locator('.import-msg-success')).toBeVisible();
}
const archive = (version, localStorage, indexedDB = {}) => ({ _meta: { app: 'Chat Buddy', version }, localStorage, indexedDB });

test('real knowledge-base input uses one validated text path and commits document/index together; late native abort never looks saved', async ({ page }) => {
    await boot(page);
    const panel = await openKB(page);
    await upload(panel, 'wrong.bin', 'application/octet-stream', Buffer.from('synthetic'));
    await expect(panel.getByRole('alert')).toContainText('Unsupported file type');
    await upload(panel, 'hidden.txt', '', Buffer.concat([Buffer.alloc(9000, 65), Buffer.from([0])]));
    await expect(panel.getByRole('alert')).toContainText('Binary content');
    await upload(panel, 'too-large.txt', 'text/plain', Buffer.alloc(MAX + 1, 65));
    await expect(panel.getByRole('alert')).toContainText('File too large');
    expect((await readPair(page)).documents).toEqual([]);
    const content = '甲'.repeat(1700) + '保留的结尾';
    await upload(panel, 'valid.tsx', 'text/plain', Buffer.from(content));
    await expect(panel.getByRole('article', { name: 'valid.tsx', exact: true })).toBeVisible();
    const saved = await readPair(page);
    expect(saved.documents).toHaveLength(1);
    expect(saved.documents[0]).toMatchObject({ name: 'valid.tsx', type: 'tsx', content });
    expect(saved.indexedChunks.length).toBeGreaterThan(1);
    expect(saved.indexedChunks.every(row => row.documentId === saved.documents[0].id && row.content.length <= 500)).toBe(true);
    await page.evaluate(indexKey => {
        const put = IDBObjectStore.prototype.put;
        window.__r25OriginalPut = put;
        IDBObjectStore.prototype.put = function (record, ...args) {
            const request = put.call(this, record, ...args);
            if (this.name === 'kv' && record.key === indexKey) request.addEventListener('success', () => this.transaction.abort(), { once: true });
            return request;
        };
    }, indexKey);
    await upload(panel, 'aborted.txt', 'text/plain', Buffer.from('synthetic aborted write'));
    await expect(panel.getByText('Knowledge base changes were not saved. Please try again.', { exact: true })).toBeVisible();
    expect(await readPair(page)).toEqual(saved);
    await page.evaluate(() => { IDBObjectStore.prototype.put = window.__r25OriginalPut; delete window.__r25OriginalPut; });
    await panel.getByRole('button', { name: 'Retry loading documents' }).click();
    const card = panel.getByRole('article', { name: 'valid.tsx', exact: true });
    await expect(card).toBeVisible();
    await card.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(panel.getByText('No documents yet', { exact: true })).toBeVisible();
    const cleared = await readPair(page);
    expect(cleared).toMatchObject({ documents: [], indexedChunks: [], docsPresent: true, indexPresent: true });
});

test('explicit native empty main-store restore cannot resurrect retained legacy documents; explicit legacy-only import remains supported', async ({ page }) => {
    const original = legacyDoc('old-doc', 'old-legacy.txt', 'Legacy document contents');
    const oldIndex = [legacyChunk(original.id, original.content), legacyChunk('deleted-old', 'Orphan text')];
    await boot(page, { [docsKey]: [original], [indexKey]: oldIndex });
    let panel = await openKB(page);
    await expect(panel.getByRole('article', { name: original.name })).toBeVisible();
    await expect(panel.getByText(/historical index records/)).toBeVisible();
    expect((await readPair(page)).documents).toEqual([original]);
    await closeKB(panel);
    await importArchive(page, archive(2, {}, { [main]: { kv: [] } }));
    expect(await page.evaluate(key => localStorage.getItem(key), migrationKey)).toBe('1');
    await page.reload();
    panel = await openKB(page, false);
    await expect(panel.getByText('No documents yet', { exact: true })).toBeVisible();
    const cleared = await readPair(page);
    expect(cleared.documents).toEqual([]);
    expect(cleared.indexedChunks).toEqual([]);
    expect(await page.evaluate(({ docsKey, indexKey }) => [JSON.parse(localStorage.getItem(docsKey)), JSON.parse(localStorage.getItem(indexKey))],
        { docsKey, indexKey })).toEqual([[original], oldIndex]);
    await closeKB(panel);
    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: /^Export Data:/ }).click();
    const download = await downloadPromise;
    const exported = JSON.parse(await readFile(await download.path(), 'utf8'));
    expect(exported._meta.version).toBe(2);
    expect(exported.localStorage).not.toHaveProperty(migrationKey);
    const imported = legacyDoc('new-doc', 'explicit-legacy.txt', 'Explicit old-format document');
    await importArchive(page, { _meta: { app: 'Chat Buddy', version: 1 }, [docsKey]: [imported], [indexKey]: [legacyChunk(imported.id, imported.content)] });
    await page.reload();
    panel = await openKB(page, false);
    await expect(panel.getByRole('article', { name: imported.name })).toBeVisible();
    await expect(panel.getByRole('article', { name: original.name })).toHaveCount(0);
    expect((await readPair(page)).documents).toEqual([imported]);
});

test('legacy index-only import cannot make preserved cleared documents reappear', async ({ page }) => {
    const original = legacyDoc('cleared-doc', 'cleared-old.txt', 'Preserved old text, not current authority');
    await boot(page, { [docsKey]: [original], [indexKey]: [legacyChunk(original.id, original.content)] });
    let panel = await openKB(page);
    await expect(panel.getByRole('article', { name: original.name })).toBeVisible();
    await closeKB(panel);
    await importArchive(page, archive(2, {}, { [main]: { kv: [] } }));
    const patch = [legacyChunk(original.id, 'new derived text cannot authorize an old document')];
    await importArchive(page, { _meta: { app: 'Chat Buddy', version: 1 }, [indexKey]: patch });
    expect(await page.evaluate(key => localStorage.getItem(key), migrationKey)).toBe('1');
    await page.reload();
    panel = await openKB(page, false);
    await expect(panel.getByText('No documents yet', { exact: true })).toBeVisible();
    await expect(panel.getByRole('article', { name: original.name })).toHaveCount(0);
    expect(await readPair(page)).toMatchObject({ documents: [], indexedChunks: [], docsPresent: false, indexPresent: false });
    expect(await page.evaluate(({ docsKey, indexKey }) => [JSON.parse(localStorage.getItem(docsKey)), JSON.parse(localStorage.getItem(indexKey))],
        { docsKey, indexKey })).toEqual([[original], patch]);
});

test('native same-origin document tabs reconcile additions and removals and respect an exclusive backup-maintenance lock', async ({ page, context }) => {
    await boot(page);
    const a = await openKB(page);
    const other = await context.newPage();
    const b = await openKB(other);
    await upload(a, 'alpha.txt', 'text/plain', Buffer.from('alpha synthetic document'));
    await expect(a.getByRole('article', { name: 'alpha.txt' })).toBeVisible();
    await expect(b.getByRole('article', { name: 'alpha.txt' })).toBeVisible();
    await upload(b, 'beta.txt', '', Buffer.from('beta synthetic document'));
    await expect(a.getByRole('article', { name: 'beta.txt' })).toBeVisible();
    await b.getByRole('article', { name: 'alpha.txt' }).getByRole('button', { name: 'Delete' }).click();
    await expect(a.getByRole('article', { name: 'alpha.txt' })).toHaveCount(0);
    await expect(a.getByRole('article', { name: 'beta.txt' })).toBeVisible();
    await other.evaluate(async () => {
        let ready;
        const acquired = new Promise(resolve => { ready = resolve; });
        void navigator.locks.request('chat-buddy:local-backup-maintenance', async () => {
            ready();
            await new Promise(resolve => { window.__r25ReleaseLock = resolve; });
        });
        await acquired;
    });
    try {
        await upload(a, 'rejected.txt', 'text/plain', Buffer.from('must not write during restore'));
        await expect(a.getByText('Another local data operation is in progress. Wait for it to finish.', { exact: true })).toBeVisible();
        expect((await readPair(page)).documents.map(row => row.name)).toEqual(['beta.txt']);
    } finally {
        await other.evaluate(() => window.__r25ReleaseLock());
    }
    await a.getByRole('button', { name: 'Retry loading documents' }).click();
    await expect(a.getByRole('article', { name: 'beta.txt' })).toBeVisible();
    await other.close();
});

test('actual local chat uploads text to the browser and displays only a queued reference note, not a fabricated attachment', async ({ page }) => {
    const id = 'r25-local-note';
    await boot(page, { 'chat-buddy-chats': [{ id, name: 'Synthetic local note chat', participants: ['user-me'],
        messages: [], createdAt: stamp, updatedAt: stamp }] });
    await page.goto('/chat/' + id);
    const more = page.locator('form').getByRole('button', { name: /^more$/i });
    await expect(more).toBeEnabled();
    await more.click();
    await page.getByRole('button', { name: 'File', exact: true }).click();
    const body = 'Synthetic local file body, not attached to chat';
    await page.locator('input[type=file][accept*=".tsx"]').setInputFiles({
        name: 'local-note.txt', mimeType: '', buffer: Buffer.from(body),
    });
    await expect(page.getByText(`local-note.txt (${Buffer.byteLength(body)} B)`, { exact: true })).toBeVisible();
    await expect(page.getByText('Local file note · contents not attached', { exact: true })).toBeVisible();
    await expect(page.getByText(body, { exact: true })).toHaveCount(0);
    const stored = await readPair(page);
    expect(stored.documents).toHaveLength(1);
    expect(stored.documents[0]).toMatchObject({ name: 'local-note.txt', content: body });
    expect(stored.indexedChunks[0].documentId).toBe(stored.documents[0].id);
});

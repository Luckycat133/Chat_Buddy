import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { expectLocalDataReady } from './helpers/local-data-readiness.js';

test.use({ serviceWorkers: 'block' });
const canonical = 'chat-buddy:message-bookmarks', legacy = 'message-bookmarks';
const lockName = 'chat-buddy:bookmark-collection';
const sourceId = 'r29-source', targetId = 'r29-target';
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN1sAAAAASUVORK5CYII=';
const makeChats = () => {
    const ts = new Date().toISOString();
    const row = (id, senderId, content, extra = {}) => ({ id, senderId, content, timestamp: ts, ...extra });
    return [
        { id: sourceId, name: 'Source', participants: ['user-me', 'ai-1'], messages: [
            row('shared-id', 'user-me', 'Original source phrase'),
        ], createdAt: ts, updatedAt: ts },
        { id: targetId, name: 'Target', participants: ['user-me', 'ai-2'], messages: [
            row('shared-id', 'user-me', 'Unique target phrase'),
            row('image', 'ai-2', '[IMG:' + png + ']'),
            row('doc', 'ai-2', '[FILE] fixture-notes.txt (3 B)'),
            row('generated', 'ai-2', 'Generated report', { generatedFiles: [{ filename: 'example-report.txt', content: 'synthetic file bytes' }] }),
            row('marker-prose', 'user-me', 'Ordinary text mentioning [IMG: as an example'),
            row('long', 'ai-2', 'Prelude '.repeat(60) + 'Distant searchable phrase' + ' tail'.repeat(80)),
            row('recalled', 'ai-2', 'Retracted old text', { recalled: true, generatedFiles: [{ filename: 'discarded.txt', content: 'Retracted attachment' }] }),
            row('error', 'ai-2', 'Runtime failure card', { type: 'ai_error' }),
            row('tool', 'ai-2', 'Runtime status card', { type: 'tool_event', status: 'success' }),
            row('draft', 'ai-2', 'Unfinished preview', { type: 'ai_stream' }),
        ], createdAt: ts, updatedAt: ts },
    ];
};
const saved = (chatId, content, messageId = 'shared-id') => ({
    chatId, messageId, senderId: 'user-me', content, chatName: chatId, bookmarkedAt: new Date().toISOString(),
});
const path = id => '/chat/' + id;
const node = (page, id) => page.locator(`[data-message-id="${id}"]`);
const toolbar = page => page.getByRole('toolbar').filter({ has: page.getByRole('button', { name: 'Export Chat', exact: true }) });
const shelf = page => page.getByRole('dialog', { name: 'Bookmarks' });
const search = page => page.getByRole('dialog', { name: 'Search Messages' });
const button = (scope, name) => scope.getByRole('button', { name, exact: true });

test.beforeEach(async ({ context }) => {
    // Only synthetic loopback requests from the project preview/server.
    await context.route('**/*', route => /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(route.request().url())
        ? route.continue() : route.abort('blockedbyclient'));
});

async function boot(page, { preferred = 'en', shelfRows, oldRows } = {}) {
    await page.route('**/r29-history-fixture', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>R29 history fixture</title>' }));
    await page.goto('/r29-history-fixture');
    await page.evaluate(({ preferred, chats, shelfRows, oldRows, canonical, legacy }) => {
        localStorage.setItem('chat-buddy-lang', JSON.stringify(preferred));
        localStorage.setItem('chat-buddy-onboarding-done', 'true');
        localStorage.setItem('chat-buddy-user-profile', JSON.stringify({ id: 'user-me', nickname: 'Robert', signature: '' }));
        localStorage.setItem('chat-buddy-chats', JSON.stringify(chats));
        if (shelfRows !== undefined) localStorage.setItem(canonical, JSON.stringify(shelfRows));
        if (oldRows !== undefined) localStorage.setItem(legacy, JSON.stringify(oldRows));
    }, { preferred, chats: makeChats(), shelfRows, oldRows, canonical, legacy });
}
async function visit(page, id) {
    await page.goto(path(id));
    await expect(node(page, 'shared-id')).toBeVisible();
    // The history views deliberately wait for primary hydration. Prove that
    // readiness using their live state before the mutation/download cases.
    const history = await openSearch(page);
    await button(history, 'Close').click();
    await expect(history).toHaveCount(0);
}
async function stored(page) {
    return page.evaluate(key => JSON.parse(localStorage.getItem(key)), canonical);
}
async function bookmark(page) {
    await node(page, 'shared-id').getByRole('button', { name: 'Message actions' }).click();
    await button(page, 'Bookmark').click();
}
async function openShelf(page) {
    await button(toolbar(page), 'Bookmarks').click();
    await expect(shelf(page)).toBeVisible();
    return shelf(page);
}
async function openSearch(page) {
    await button(toolbar(page), 'Search').click();
    await expect(search(page)).toBeVisible();
    // A fast route may initially contain the localStorage preview while
    // IndexedDB is being hydrated. Wait for the visible input to be usable.
    await expect(search(page).getByText('Local message history is not loaded.', { exact: false })).toHaveCount(0);
    return search(page);
}
async function exportTranscript(page, format) {
    await button(toolbar(page), 'Export Chat').click();
    const modal = page.getByRole('dialog', { name: 'Export Chat' });
    await expect(modal).toBeVisible();
    if (format === 'json') await modal.getByRole('button', { name: /^JSON/ }).click();
    else if (format === 'html') await modal.getByRole('button', { name: /^HTML/ }).click();
    const download = page.waitForEvent('download');
    await button(modal, 'Export').click();
    const result = await download;
    await expect(modal).toHaveCount(0);
    return { name: result.suggestedFilename(), text: await readFile(await result.path(), 'utf8') };
}

test('search selects the real cross-conversation route and highlights the exact older message', async ({ page }) => {
    await boot(page); await visit(page, sourceId);
    const panel = await openSearch(page);
    await button(panel, 'All Chats').click();
    await panel.getByPlaceholder('Search messages...').fill('  unique TARGET phrase  ');
    const result = panel.getByRole('button', { name: /Target.*Unique target phrase/ });
    await expect(result).toBeVisible();
    await result.click();
    await expect(page).toHaveURL(new RegExp('/chat/' + targetId + '$'));
    await expect(node(page, 'shared-id')).toContainText('Unique target phrase');
    await expect(node(page, 'shared-id')).toHaveClass(/ring-2/);
    await expect(panel).toHaveCount(0);
});

test('search browses attachments and finds distant visible phrases without rendering binary payloads or recalled text', async ({ page }) => {
    await boot(page); await visit(page, targetId);
    const panel = await openSearch(page);
    await button(panel, 'Image').click();
    const media = panel.getByRole('button', { name: /Target.*Image/ });
    await expect(media).toHaveCount(1);
    await expect(media).not.toContainText('iVBORw0KGgo');
    await expect(panel).not.toContainText('Ordinary text mentioning');
    await button(panel, 'File').click();
    await expect(panel.getByRole('button', { name: /fixture-notes.txt/ })).toBeVisible();
    await expect(panel.getByRole('button', { name: /example-report.txt/ })).toBeVisible();
    await panel.getByPlaceholder('Search messages...').fill('example-report.txt');
    await expect(panel.getByRole('button', { name: /example-report.txt/ })).toBeVisible();
    await expect(panel).not.toContainText('synthetic file bytes');
    await button(panel, 'All').click();
    await panel.getByPlaceholder('Search messages...').fill('Distant searchable phrase');
    await expect(panel.getByRole('button', { name: /Distant searchable phrase/ })).toBeVisible();
    await panel.getByPlaceholder('Search messages...').fill('Retracted old text');
    await expect(panel.getByRole('button', { name: /Distant searchable phrase/ })).toHaveCount(0);
    await expect(panel.getByText('No results found')).toBeVisible();
});

test('two actual tabs queue distinct pair bookmarks behind the same native Web Lock without lost updates', async ({ page, context }) => {
    await boot(page); await visit(page, sourceId);
    const other = await context.newPage();
    try {
        await visit(other, targetId);
        await page.evaluate(name => new Promise(resolve => {
            void navigator.locks.request(name, () => new Promise(release => {
                window.__r29ReleaseShelf = release; resolve();
            }));
        }), lockName);
        await bookmark(page);
        await bookmark(other);
        await expect.poll(() => page.evaluate(async name => (await navigator.locks.query()).pending.filter(row => row.name === name).length, lockName)).toBe(2);
        expect(await stored(page)).toBeNull();
        await page.evaluate(() => { window.__r29ReleaseShelf(); delete window.__r29ReleaseShelf; });
        await expect.poll(async () => (await stored(page) || []).map(row => row.chatId).sort()).toEqual([sourceId, targetId]);
        const one = await openShelf(page), two = await openShelf(other);
        await expect(one.getByRole('article')).toHaveCount(2);
        await expect(two.getByRole('article')).toHaveCount(2);
        await button(one.getByRole('article').filter({ hasText: 'Original source phrase' }), 'Remove').click();
        await expect(one.getByRole('article')).toHaveCount(1);
        await expect(two.getByRole('article')).toHaveCount(1);
        await expect(two).toContainText('Unique target phrase');
        expect((await stored(page)).map(row => [row.chatId, row.messageId])).toEqual([[targetId, 'shared-id']]);
    } finally { await other.close(); }
});

test('a bookmark shelf retains old records but never shows stale recalled/absent text or an incorrect jump', async ({ page }) => {
    const rows = [
        saved(sourceId, 'Old source snapshot'),
        { ...saved(targetId, 'Retracted saved copy', 'recalled'), senderId: 'ai-2' },
        saved(targetId, 'Missing source snapshot', 'deleted'),
    ];
    await boot(page, { shelfRows: rows }); await visit(page, sourceId);
    const panel = await openShelf(page);
    await expect(panel).toContainText('Original source phrase');
    await expect(panel.getByText('Original message unavailable', { exact: true })).toHaveCount(2);
    await expect(panel).not.toContainText('Old source snapshot');
    await expect(panel).not.toContainText('Retracted saved copy');
    await expect(panel).not.toContainText('Missing source snapshot');
    await expect(panel.getByRole('button', { name: 'View Message', exact: true })).toHaveCount(1);
    expect(await stored(page)).toEqual(rows);
    await button(panel, 'View Message').click();
    await expect(panel).toHaveCount(0);
    await expect(node(page, 'shared-id')).toHaveClass(/ring-2/);
});

test('TXT JSON and HTML downloads agree on settled history, recall placeholders and the saved profile name', async ({ page }) => {
    await boot(page); await visit(page, targetId);
    const results = [];
    for (const format of ['txt', 'json', 'html']) results.push(await exportTranscript(page, format));
    expect(results.map(result => result.name.split('.').at(-1))).toEqual(['txt', 'json', 'html']);
    const [txt, json, html] = results.map(result => result.text);
    const parsed = JSON.parse(json);
    // 6 settled normal messages plus the recalled tombstone, across formats.
    expect(parsed.exportInfo.totalMessages).toBe(7);
    expect(parsed.exportInfo.participants[0].name).toBe('Robert');
    expect(parsed.chat.messages.find(row => row.id === 'shared-id').senderName).toBe('Robert');
    expect(parsed.chat.messages.find(row => row.id === 'recalled')).toMatchObject({ recalled: true, content: '' });
    expect(parsed.chat.messages.find(row => row.id === 'image').content).toBe('[IMG:' + png + ']');
    expect(parsed.chat.messages.find(row => row.id === 'generated').generatedFiles[0]).toMatchObject({ filename: 'example-report.txt', content: 'synthetic file bytes' });
    for (const text of [txt, json, html]) {
        expect(text).toContain('Unique target phrase');
        expect(text).not.toMatch(/Retracted old text|Retracted attachment|Runtime failure card|Runtime status card|Unfinished preview/);
    }
    for (const text of [txt, html]) {
        expect(text).toContain('Message recalled');
        expect(text).toContain('example-report.txt');
        expect(text).not.toContain(png);
        expect(text).not.toContain('synthetic file bytes');
    }
    expect(txt).toContain('Total Messages: 7');
    expect(html).toContain('Total Messages:</strong> 7');

    await button(toolbar(page), 'Export Chat').click();
    const dialog = page.getByRole('dialog', { name: 'Export Chat' });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).focus();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
});

test('Settings round-trips the known legacy shelf and clear-all cannot revive its old alias', async ({ page }) => {
    const rows = [saved(sourceId, 'Old shelf fixture')];
    await boot(page, { oldRows: rows });
    await page.goto('/settings');
    await expectLocalDataReady(page);
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: /^Export Data:/ }).click();
    const file = await download;
    const archive = JSON.parse(await readFile(await file.path(), 'utf8'));
    expect(archive.localStorage[canonical]).toEqual(rows);
    expect(archive.localStorage[legacy]).toBeUndefined();
    expect(await stored(page)).toBeNull();
    expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key)), legacy)).toEqual(rows);

    await expectLocalDataReady(page);
    await page.locator('input[type=file][accept=".json"]').setInputFiles({
        name: 'r29-legacy-bookmarks.json', mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify({ _meta: { app: 'Chat Buddy', version: 1 }, [legacy]: [] })),
    });
    await expect(page.locator('.import-msg-success')).toBeVisible();
    expect(await stored(page)).toEqual([]);
    expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key)), legacy)).toEqual(rows);

    await expectLocalDataReady(page);
    const dialogs = [];
    page.on('dialog', async dialog => { dialogs.push(dialog.message()); await dialog.accept(); });
    // Successful logout deliberately reloads the document. Wait for that
    // actual navigation instead of running evaluate in the retired context.
    const reloaded = page.waitForEvent('load');
    await page.getByRole('button', { name: 'Log Out', exact: true }).click();
    await expect.poll(() => dialogs).toContain('Logged out successfully');
    await reloaded;
    await expect(page).toHaveURL(/\/chats$/);
    await expect.poll(() => page.evaluate(keys => keys.map(key => localStorage.getItem(key)), [canonical, legacy])).toEqual([null, null]);
});

test('bookmark admission declines a real competing maintenance lock and allows an explicit retry', async ({ page, context }) => {
    await boot(page); await visit(page, sourceId);
    const other = await context.newPage();
    try {
        await other.goto('/settings');
        await other.evaluate(() => new Promise(resolve => {
            void navigator.locks.request('chat-buddy:local-backup-maintenance', () => new Promise(release => {
                window.__r29ReleaseMaintenance = release; resolve();
            }));
        }));
        await bookmark(page);
        await expect(page.locator('.toast')).toHaveText('Could not update bookmarks. Please retry.');
        expect(await stored(page)).toBeNull();
        await other.evaluate(() => { window.__r29ReleaseMaintenance(); delete window.__r29ReleaseMaintenance; });
        await bookmark(page);
        await expect(page.locator('.toast')).toHaveText('Message bookmarked');
        expect((await stored(page)).map(row => [row.chatId, row.messageId])).toEqual([[sourceId, 'shared-id']]);
    } finally { await other.close(); }
});

import { test, expect } from '@playwright/test';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';

const cloud = process.env.E2E_CLOUD_BASE_URL ?? 'http://localhost:8080';
const golden = JSON.parse(readFileSync(new URL('../docs/fixtures/web-v2-cloud-backup-golden.json', import.meta.url), 'utf8'));
const pngSha = '1d4b76d057042b92d4f9ae29eed2ca0ee1f4baa28f17f3e72163aec022273e78';
test.use({ serviceWorkers: 'block' });

test('exports a complete combined account and browser archive and rejects an aborted native browser read', async ({ page, request }) => {
    const signIn = await request.post(cloud + '/v1/auth/dev-signin', {
        data: { displayName: 'Synthetic local archive owner', email: `local-archive-${randomUUID()}@example.test` },
    });
    expect(signIn.status()).toBe(200);
    const tokens = await signIn.json();
    const headers = { authorization: 'Bearer ' + tokens.accessToken };
    expect((await request.post(cloud + '/v1/onboarding/bootstrap', { headers })).ok()).toBeTruthy();
    await page.addInitScript(session => {
        for (const [key, value] of Object.entries({ access_token: session.accessToken, access_expires_at: session.accessExpiresAt,
            refresh_token: session.refreshToken, refresh_expires_at: session.refreshExpiresAt,
            actor_id: session.actorId, account_id: session.accountId })) sessionStorage.setItem('cb.' + key, value);
        localStorage.setItem('chat-buddy-lang', JSON.stringify('en'));
        localStorage.setItem('chat-buddy-ai-lang', JSON.stringify('zh'));
    }, tokens);
    await page.goto('/settings');
    const panel = page.getByRole('region', { name: 'Portable account backup' });
    await expect(panel).toBeVisible();
    const record = { key: 'r22-cloud-local', value: [{ text: 'Synthetic local backup record' }], updatedAt: 42 };
    const learner = { mastered: ['math_arithmetic'], quiz_history: [], preferences: { pace: 'slow' }, historical: 'synthetic learner fixture' };
    const learnerRaw = JSON.stringify(learner, null, 2);
    await page.evaluate(async ({ record, learnerRaw }) => {
        localStorage.setItem('sensei_learner_profile', learnerRaw);
        const db = await new Promise((resolve, reject) => {
            const open = indexedDB.open('chat-buddy-main', 1);
            open.onupgradeneeded = () => open.result.createObjectStore('kv', { keyPath: 'key' });
            open.onsuccess = () => resolve(open.result);
            open.onerror = () => reject(open.error);
        });
        try {
            await new Promise((resolve, reject) => {
                const tx = db.transaction('kv', 'readwrite');
                tx.objectStore('kv').put(record);
                tx.oncomplete = resolve;
                tx.onabort = () => reject(tx.error);
            });
        } finally { db.close(); }
    }, { record, learnerRaw });
    const exportButton = panel.getByRole('button', { name: 'Export current account and browser data' });
    const downloaded = page.waitForEvent('download');
    await exportButton.click();
    const original = readFileSync(await (await downloaded).path(), 'utf8');
    const archive = JSON.parse(original);
    expect(archive._meta).toMatchObject({ app: 'Chat Buddy', version: 2, includesIndexedDB: true });
    expect(archive.cloudAccount).toMatchObject({ accountId: tokens.accountId, actorId: tokens.actorId });
    expect(archive.cloudAccount.conversations).toHaveLength(1);
    expect(archive.localStorage['chat-buddy-ai-lang']).toBe('zh');
    // The exact old learner key is browser-local. Its portable alias must
    // round-trip through the existing combined archive validation below,
    // with no implicit migration or actor/account synchronization.
    expect(archive.localStorage['chat-buddy:sensei-learner-profile']).toEqual(learner);
    expect(archive.localStorage).not.toHaveProperty('sensei_learner_profile');
    expect(await page.evaluate(() => localStorage.getItem('sensei_learner_profile'))).toBe(learnerRaw);
    expect(archive.indexedDB['chat-buddy-main'].kv).toContainEqual(record);
    expect(Object.keys(archive.indexedDB)).toHaveLength(5);
    const stored = await request.put(cloud + '/v1/account/backup', { headers, data: { document: original } });
    expect(stored.status()).toBe(200);
    expect(await (await request.get(cloud + '/v1/account/backup', { headers })).text()).toBe(original);

    let unexpectedDownload = false;
    page.on('download', () => { unexpectedDownload = true; });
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
    await exportButton.click();
    await expect(panel.getByRole('alert')).toContainText('backup_transaction_aborted');
    expect(unexpectedDownload).toBe(false);
    expect(await (await request.get(cloud + '/v1/account/backup', { headers })).text()).toBe(original);
});

test('restore and re-export one bound Web v2 archive with real Chromium and a synthetic account', async ({ page, request }) => {
    const auth = await request.post(cloud + '/v1/auth/dev-signin', {
        data: { displayName: 'Synthetic Backup', email: `backup-${randomUUID()}@example.test` },
    });
    expect(auth.ok()).toBeTruthy();
    const tokens = await auth.json();
    const headers = { authorization: 'Bearer ' + tokens.accessToken };
    const bootstrap = await request.post(cloud + '/v1/onboarding/bootstrap', { headers });
    expect(bootstrap.ok()).toBeTruthy();
    const live = await request.get(cloud + '/v1/account/backup/live', { headers });
    expect(live.ok()).toBeTruthy();
    const current = (await live.json()).cloudAccount;
    const source = structuredClone(golden);
    source.cloudAccount.accountId = current.accountId;
    source.cloudAccount.actorId = current.actorId;
    const thread = source.cloudAccount.conversations[0];
    thread.id = current.conversations[0].id;
    for (const message of thread.messages) message.senderActorId = current.actorId;
    // Canonical archive bytes can still fail an actual image decoder.
    // Preserve the archive unchanged and display an unavailable reference.
    source.attachments.push({ id: 'damaged-preview', name: 'damaged.png', mimeType: 'image/png',
        byteLength: 4, contentBase64: 'YWJjZA==' });
    thread.messages.push({ ...thread.messages[0], id: 'cloud-damaged-image',
        sequence: Math.max(...thread.messages.map(message => message.sequence)) + 1,
        content: 'Corrupt archive attachment', replyToMessageId: null, attachmentIds: ['damaged-preview'] });
    const original = JSON.stringify(source, null, 2) + '\n';
    await page.addInitScript((session) => {
        sessionStorage.setItem('cb.access_token', session.accessToken);
        sessionStorage.setItem('cb.access_expires_at', session.accessExpiresAt);
        sessionStorage.setItem('cb.refresh_token', session.refreshToken);
        sessionStorage.setItem('cb.refresh_expires_at', session.refreshExpiresAt);
        sessionStorage.setItem('cb.actor_id', session.actorId);
        sessionStorage.setItem('cb.account_id', session.accountId);
        localStorage.setItem('chat-buddy-lang', '"en"');
    }, tokens);
    await page.goto('/settings');
    const panel = page.getByRole('region', { name: 'Portable account backup' });
    await expect(panel).toBeVisible();
    await panel.locator('input[type=file]').setInputFiles({
        name: 'web-v2.json', mimeType: 'application/json', buffer: Buffer.from(original),
    });
    const write = page.waitForResponse(response =>
        response.url().endsWith('/v1/account/backup') && response.request().method() === 'PUT');
    await panel.getByRole('button', { name: 'Import and replace saved backup' }).click();
    expect((await write).status()).toBe(200);
    await panel.locator('summary').filter({ hasText: '云端聊天' }).click();
    await panel.locator('summary').filter({ hasText: '本地聊天' }).click();
    const localImage = panel.getByRole('img', { name: 'image-local-1' });
    await localImage.scrollIntoViewIfNeeded();
    await expect(localImage).toBeInViewport();
    await expect.poll(() => localImage.evaluate(node => node.naturalWidth)).toBe(1);
    await expect(panel.getByText('missing-remote-image (attachment placeholder)')).toBeVisible();
    const legacyImage = panel.getByRole('img', { name: 'inline-image-0' });
    await legacyImage.scrollIntoViewIfNeeded();
    await expect(legacyImage).toBeInViewport();
    await expect.poll(() => legacyImage.evaluate(node => node.naturalWidth)).toBe(1);
    await expect(panel.getByText('云端消息 1')).toBeVisible();
    const image = panel.getByRole('img', { name: '小图.png' });
    await image.scrollIntoViewIfNeeded();
    await expect(image).toBeInViewport();
    await expect.poll(() => image.evaluate(node => node.naturalWidth)).toBe(1);
    await expect(panel.getByText('offline.pdf (attachment placeholder)')).toBeVisible();
    await panel.getByText('Corrupt archive attachment', { exact: true }).scrollIntoViewIfNeeded();
    await expect(panel.getByText('damaged.png (attachment placeholder)')).toBeVisible();
    await expect(panel.getByRole('img', { name: 'damaged.png' })).toHaveCount(0);
    const reexport = page.waitForEvent('download');
    await panel.getByRole('button', { name: 'Re-export original backup' }).click();
    const transfer = await reexport;
    const downloaded = readFileSync(await transfer.path(), 'utf8');
    expect(downloaded).toBe(original);
    const retrieved = JSON.parse(downloaded);
    expect(retrieved.cloudAccount.conversations[0].messages[1].replyToMessageId).toBe('cloud-message-1');
    expect(createHash('sha256').update(Buffer.from(retrieved.attachments[0].contentBase64, 'base64')).digest('hex')).toBe(pngSha);
});

test('previews, explicitly commits and idempotently restores a private Mira chat on real PostgreSQL', async ({ page, request }) => {
    const signin = async name => {
        const res = await request.post(cloud + '/v1/auth/dev-signin', { data: { displayName: name, email: `merge-${randomUUID()}@example.test` } });
        expect(res.ok()).toBeTruthy();
        return res.json();
    };
    const tokens = await signin('Synthetic Merge');
    const outsider = await signin('Synthetic Outsider');
    const headers = { authorization: 'Bearer ' + tokens.accessToken };
    const outsiders = { authorization: 'Bearer ' + outsider.accessToken };
    expect((await request.post(cloud + '/v1/onboarding/bootstrap', { headers })).ok()).toBeTruthy();
    const document = await (await request.get(cloud + '/v1/account/backup/live', { headers })).json();
    const thread = document.cloudAccount.conversations.find(item => item.type === 'direct');
    expect(thread).toBeTruthy();
    const newId = randomUUID();
    const newMessage = {
        id: newId, senderActorId: tokens.actorId, sequence: 991, kind: 'text', status: 'accepted',
        content: 'Synthetic restored message', createdAt: new Date().toISOString(), editedAt: null,
        replyToMessageId: null, structuredPayload: null, attachmentIds: [golden.attachments[0].id],
    };
    const lateAttachment = { ...golden.attachments[0], id: 'late-page-png', name: 'late-page.png' };
    const nextAttachment = { ...golden.attachments[0], id: 'next-page-png', name: 'next-page.png' };
    document.attachments = [golden.attachments[0], lateAttachment, nextAttachment];
    // Existing Mira authors are allowed to remain in the archive but not reinserted.
    const direction = cloud + '/v1/conversations/' + thread.id + '/messages';
    const ahead = async cursor => (await (await request.get(direction + '?limit=200' + (cursor ? '&cursor=' + cursor : ''), { headers })).json()).items;
    const before = await ahead();
    thread.messages.push(newMessage, ...Array.from({ length: 100 }, (_, index) => ({
        ...newMessage, id: randomUUID(), sequence: newMessage.sequence + index + 1,
        attachmentIds: index === 79 ? [lateAttachment.id] : index === 99 ? [nextAttachment.id] : undefined,
        content: `Synthetic restored page row ${index + 1}`,
    })));
    const backup = cloud + '/v1/account/backup';
    const archive = JSON.stringify(document);
    expect((await request.put(backup, { headers, data: { document: archive } })).status()).toBe(200);
    expect((await request.post(backup + '/merge/preview', { headers: outsiders, data: {} })).status()).toBe(404);
    await page.addInitScript(session => {
        for (const [key, value] of Object.entries({
            access_token: session.accessToken, access_expires_at: session.accessExpiresAt,
            refresh_token: session.refreshToken, refresh_expires_at: session.refreshExpiresAt,
            account_id: session.accountId, actor_id: session.actorId,
        })) sessionStorage.setItem('cb.' + key, value);
        localStorage.setItem('chat-buddy-lang', '"en"');
    }, tokens);
    await page.goto('/settings');
    const panel = page.getByRole('region', { name: 'Portable account backup' });
    await panel.getByRole('button', { name: 'Open imported backup' }).click();
    const preview = panel.getByRole('button', { name: 'Preview online merge' });
    await preview.click();
    const plan = panel.getByRole('region', { name: 'Merge differences' });
    await expect(plan).toContainText('Messages: 101 to add');
    const commit = panel.getByRole('button', { name: 'Confirm merge to live conversations' });
    await expect(commit).toBeDisabled();
    expect(await ahead()).toEqual(before);
    // A normal writer advancing the sequence invalidates the confirmed snapshot.
    expect((await request.post(direction, { headers, data: { content: 'Synthetic live update', clientIdempotencyKey: randomUUID() } })).status()).toBe(201);
    await panel.getByRole('checkbox', { name: 'I confirm adding the previewed messages to live conversations.' }).check();
    await commit.click();
    await expect(panel.getByRole('alert')).toContainText('Preview expired or data changed');
    const justOnline = await ahead();
    expect(justOnline.map(m => m.content)).not.toContain(newMessage.content);
    const knownSequence = justOnline.at(-1).sequence;
    await preview.click();
    await panel.getByRole('checkbox', { name: 'I confirm adding the previewed messages to live conversations.' }).check();
    await commit.click();
    await expect(panel.getByRole('status')).toContainText('Added 101 messages');
    const delta = await ahead(knownSequence + 1);
    expect(delta).toHaveLength(101);
    expect(delta[0]).toMatchObject({ content: newMessage.content, sequence: knownSequence + 1, senderActorId: tokens.actorId });
    expect(createHash('sha256').update(Buffer.from(delta[0].structuredPayload.attachments[0].contentBase64, 'base64')).digest('hex')).toBe(pngSha);
    expect((await ahead()).slice(0, justOnline.length)).toEqual(justOnline);
    await panel.getByRole('link', { name: /Open restored messages/ }).click();
    await expect(page.getByRole('heading', { name: 'Restored messages (read-only)' })).toBeVisible();
    const timeline = page.getByTestId('cloud-message-timeline');
    // The restored reader must start at its first authorized message.
    // Playwright's toBeVisible alone accepts DOM nodes far outside the viewport.
    await expect(timeline.getByText(newMessage.content)).toBeVisible();
    await expect(timeline.getByText(newMessage.content)).toBeInViewport();
    await expect(timeline.getByTestId('cloud-message-bubble')).toHaveCount(100);
    const image = page.getByRole('img', { name: golden.attachments[0].name });
    await expect(image).toBeInViewport();
    await expect.poll(() => image.evaluate(node => node.naturalWidth)).toBe(1);
    const later = timeline.getByText('Synthetic restored page row 80', { exact: true });
    await expect(later).not.toBeInViewport();
    await later.scrollIntoViewIfNeeded();
    const lateImage = timeline.getByRole('img', { name: lateAttachment.name });
    await lateImage.scrollIntoViewIfNeeded();
    await expect(lateImage).toBeInViewport();
    await expect.poll(() => lateImage.evaluate(node => node.naturalWidth)).toBe(1);
    await page.getByRole('link', { name: 'Next page' }).click();
    await expect(timeline.getByText('Synthetic restored page row 100')).toBeVisible();
    await expect(timeline.getByText('Synthetic restored page row 100')).toBeInViewport();
    await expect(timeline.getByTestId('cloud-message-bubble')).toHaveCount(1);
    await expect(timeline.getByText(newMessage.content)).toHaveCount(0);
    const finalImage = timeline.getByRole('img', { name: nextAttachment.name });
    await expect(finalImage).toBeInViewport();
    await expect.poll(() => finalImage.evaluate(node => node.naturalWidth)).toBe(1);
    await expect(page.getByRole('link', { name: 'Next page' })).toHaveCount(0);
    await expect(page.getByRole('textbox')).toHaveCount(0);
    await page.goBack();
    await expect(timeline.getByText(newMessage.content)).toBeInViewport();
    await expect(timeline.getByTestId('cloud-message-bubble')).toHaveCount(100);
    await expect.poll(() => timeline.getByRole('img', { name: golden.attachments[0].name }).evaluate(node => node.naturalWidth)).toBe(1);
    // An exact 100-row remaining range has no imaginary extra page.
    await page.goto(`/chats/${thread.id}?restoredFrom=${knownSequence + 2}`);
    await expect(timeline.getByTestId('cloud-message-bubble')).toHaveCount(100);
    await expect(timeline.getByText('Synthetic restored page row 1', { exact: true })).toBeInViewport();
    await expect(page.getByRole('link', { name: 'Next page' })).toHaveCount(0);
    // A malformed restore URL never silently becomes a writable chat.
    await page.goto(`/chats/${thread.id}?restoredFrom=not-a-cursor`);
    await expect(page.getByRole('alert')).toContainText('Invalid restored message link.');
    await expect(page.getByRole('textbox')).toHaveCount(0);
    await page.goto('/settings');
    await panel.getByRole('button', { name: 'Open imported backup' }).click();
    await preview.click();
    await expect(plan).toContainText('Messages: 0 to add');
    await expect(commit).toHaveCount(0);
    expect(await ahead(knownSequence + 1)).toEqual(delta);
    expect(await (await request.get(backup, { headers })).text()).toBe(archive);

});

test('reopens a server-retained private chat after deletion and preserves assistant/system replies', async ({ page, request }) => {
    const dsn = process.env.DATABASE_URL;
    test.skip(!dsn, 'requires the disposable PostgreSQL fixture');
    const dbUrl = new URL(dsn);
    expect(['127.0.0.1', 'localhost', '[::1]']).toContain(dbUrl.hostname);
    expect(new URL(cloud).hostname).toBe('127.0.0.1');
    expect(process.env.NODE_ENV).toBe('test');
    const sql = postgres(dbUrl.href, { max: 1 });
    try {
        const signin = await request.post(cloud + '/v1/auth/dev-signin', {
            data: { displayName: 'Synthetic Chat Rebuild', email: `rebuild-${randomUUID()}@example.test` },
        });
        expect(signin.status()).toBe(200);
        const tokens = await signin.json();
        const headers = { authorization: 'Bearer ' + tokens.accessToken };
        const bootstrap = await request.post(cloud + '/v1/onboarding/bootstrap', { headers });
        expect(bootstrap.status()).toBe(200);
        const { conversationId } = await bootstrap.json();
        const other = await request.post(cloud + '/v1/conversations', {
            headers, data: { type: 'direct', publicName: 'Other synthetic chat', inviteeActorIds: [tokens.actorId] },
        });
        expect(other.status()).toBe(201);
        const history = cloud + '/v1/conversations/' + conversationId + '/messages';
        const before = (await (await request.get(history, { headers })).json()).items;
        const author = before[0].senderActorId;
        const first = await request.post(history, { headers, data: { content: 'Synthetic human original', clientIdempotencyKey: randomUUID() } });
        expect(first.status()).toBe(201);
        const human = await first.json();
        const assistant = randomUUID(), system = randomUUID(), zero = randomUUID();
        await sql`insert into messages (id, conversation_id, sender_actor_id, sequence, client_idempotency_key, content, kind)
            values (${zero}, ${conversationId}, ${tokens.actorId}, 0, ${zero}, 'Synthetic retained sequence zero', 'text')`;
        await sql`insert into messages (id, conversation_id, sender_actor_id, sequence, client_idempotency_key, content, kind, reply_to_message_id)
            values (${assistant}, ${conversationId}, ${author}, ${human.sequence + 1}, ${assistant}, 'Synthetic assistant original', 'text', ${human.id}),
            (${system}, ${conversationId}, ${author}, ${human.sequence + 2}, ${system}, 'Synthetic system original', 'system', ${assistant})`;
        const backup = cloud + '/v1/account/backup';
        const archive = await (await request.get(backup + '/live', { headers })).text();
        await sql`update conversations set status = 'deleted' where id = ${conversationId} and created_by_actor_id = ${tokens.actorId}`;
        expect((await request.get(history, { headers })).status()).toBe(403);
        await page.addInitScript(session => {
            for (const [key, value] of Object.entries({
                access_token: session.accessToken, access_expires_at: session.accessExpiresAt,
                refresh_token: session.refreshToken, refresh_expires_at: session.refreshExpiresAt,
                account_id: session.accountId, actor_id: session.actorId,
            })) sessionStorage.setItem('cb.' + key, value);
            localStorage.setItem('chat-buddy-lang', '"en"');
        }, tokens);
        await page.goto('/chats');
        await expect(page.getByRole('link', { name: 'Other synthetic chat' })).toBeVisible();
        await expect(page.getByTestId('first-contact-mira')).toHaveCount(0);
        await page.goto('/settings');
        const panel = page.getByRole('region', { name: 'Portable account backup' });
        await panel.locator('input[type=file]').setInputFiles({ name: 'rebuild.json', mimeType: 'application/json', buffer: Buffer.from(archive) });
        await panel.getByRole('button', { name: 'Import and replace saved backup' }).click();
        await panel.getByRole('button', { name: 'Preview online merge' }).click();
        const plan = panel.getByRole('region', { name: 'Merge differences' });
        await expect(plan).toContainText('Conversations: 1 to add');
        const commit = panel.getByRole('button', { name: 'Confirm merge to live conversations' });
        await expect(commit).toBeDisabled();
        expect((await request.get(history, { headers })).status()).toBe(403);
        await panel.getByRole('checkbox', { name: 'I confirm adding the previewed messages to live conversations.' }).check();
        await commit.click();
        await expect(panel.getByText('Restored 1 private conversations.')).toBeVisible();
        const link = panel.getByRole('link', { name: /Open restored messages/ });
        await expect(link).toHaveAttribute('href', `/chats/${conversationId}?restoredFrom=0`);
        await link.click();
        const timeline = page.getByTestId('cloud-message-timeline');
        await expect(timeline.getByText('Synthetic retained sequence zero', { exact: true })).toBeInViewport();
        await expect(timeline.getByText('Synthetic system original', { exact: true })).toBeVisible();
        await expect(timeline.getByText('Reply to: Synthetic assistant original')).toBeVisible();
        const after = (await (await request.get(history, { headers })).json()).items;
        expect(after[0]).toMatchObject({ id: zero, sequence: 0 });
        expect(after.at(-2)).toMatchObject({ id: assistant, senderActorId: author, replyToMessageId: human.id });
        expect(after.at(-1)).toMatchObject({ id: system, senderActorId: author, kind: 'system', replyToMessageId: assistant });
        const repeated = await request.post(backup + '/merge/preview?rebuild=1', { headers, data: {} });
        expect((await repeated.json()).counts.conversations.insert).toBe(0);
    } finally {
        await sql.end();
    }
});

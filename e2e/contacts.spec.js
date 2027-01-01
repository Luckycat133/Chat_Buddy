import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';

const cloud = process.env.E2E_CLOUD_BASE_URL ?? 'http://localhost:8080';
const legacyKey = 'chat-buddy-friend-data';
const legacy = JSON.stringify({ groups: [{ id: 'legacy-only', name: '旧分组', name_en: 'Synthetic legacy private group', color: '#999999', icon: '📁' }],
    friendMeta: { 'ai-1': { remark: 'Synthetic legacy private remark', groupId: 'legacy-only', starred: true } }, interactions: {} });
test.use({ serviceWorkers: 'block' });
const auth = tokens => ({ authorization: 'Bearer ' + tokens.accessToken });
const card = (page, user) => page.getByRole('article', { name: user.name, exact: true });
async function user(request, label) {
    const suffix = randomUUID().slice(0, 8);
    const name = `Synthetic ${label} ${suffix}`;
    const response = await request.post(cloud + '/v1/auth/dev-signin', {
        data: { displayName: name, email: `contacts-${randomUUID()}@example.test` },
    });
    expect(response.status()).toBe(200);
    return { ...await response.json(), name };
}
async function get(request, tokens, path) {
    const response = await request.get(cloud + path, { headers: auth(tokens) });
    expect(response.status()).toBe(200);
    return (await response.json()).items;
}
async function friendRequest(request, sender, recipient, note) {
    const response = await request.post(cloud + '/v1/friend-requests', {
        headers: auth(sender), data: { recipientActorId: recipient.actorId, ...(note ? { note } : {}) },
    });
    expect(response.status()).toBe(201);
    return (await response.json()).id;
}
async function makeFriends(request, a, b) {
    const id = await friendRequest(request, a, b);
    const decision = await request.post(cloud + `/v1/friend-requests/${id}/decision`, {
        headers: auth(b), data: { decision: 'accepted' },
    });
    expect(decision.status()).toBe(200);
    expect((await decision.json()).status).toBe('accepted');
    return relationship(request, a, b);
}
async function relationship(request, a, b) {
    const items = await get(request, a, '/v1/relationships');
    return items.find(row => [row.actorAId, row.actorBId].includes(a.actorId) && [row.actorAId, row.actorBId].includes(b.actorId));
}
async function replaceAccount(page, tokens) {
    await page.evaluate(session => {
        for (const [key, value] of Object.entries({ access_token: session.accessToken, access_expires_at: session.accessExpiresAt,
            refresh_token: session.refreshToken, refresh_expires_at: session.refreshExpiresAt, actor_id: session.actorId, account_id: session.accountId })) {
            sessionStorage.setItem('cb.' + key, value);
        }
        window.dispatchEvent(new Event('chat-buddy:cloud-account-changed'));
    }, tokens);
}
async function mount(page, tokens) {
    await page.addInitScript(({ session, legacy, key }) => {
        for (const [key, value] of Object.entries({ access_token: session.accessToken, access_expires_at: session.accessExpiresAt,
            refresh_token: session.refreshToken, refresh_expires_at: session.refreshExpiresAt, actor_id: session.actorId, account_id: session.accountId })) {
            sessionStorage.setItem('cb.' + key, value);
        }
        localStorage.setItem('chat-buddy-lang', JSON.stringify('en'));
        localStorage.setItem(key, legacy);
    }, { session: tokens, legacy, key: legacyKey });
    await page.goto('/friends');
    await expect(page.getByRole('heading', { name: 'Cloud contacts', exact: true })).toBeVisible();
}
const receipt = (page, path) => page.waitForResponse(response => response.url() === cloud + path && response.request().method() === 'POST');
async function unchangedLegacy(page) {
    expect(await page.evaluate(key => localStorage.getItem(key), legacyKey)).toBe(legacy);
}

test('actual hosted contacts distinguish accepted friendship from directory and keep the old private group/editor local', async ({ page, request }) => {
    const a = await user(request, 'Owner'), b = await user(request, 'Friend'), c = await user(request, 'Directory');
    const rel = await makeFriends(request, a, b);
    expect(rel.state).toBe('accepted');
    expect(await relationship(request, a, c)).toBeUndefined();
    await mount(page, a);
    await expect(card(page, b).getByText('Accepted friend', { exact: true })).toBeVisible();
    await expect(card(page, c).getByText('Directory contact', { exact: true })).toBeVisible();
    await expect(card(page, a)).toHaveCount(0);
    await expect(page.getByText('Synthetic legacy private remark')).toHaveCount(0);
    await expect(page.getByText('Synthetic legacy private group')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Create Custom Character|Friend groups|Starred/ })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Open chats' })).toHaveAttribute('href', '/chats');
    await unchangedLegacy(page);
    await page.goto('/friends/groups');
    await expect(page.getByText('Friend groups are local-only in this Web client.')).toBeVisible();
    await expect(page.getByText('Synthetic legacy private group')).toHaveCount(0);
    await page.getByRole('link', { name: 'Back to cloud contacts' }).click();
    await expect(card(page, b).getByText('Accepted friend', { exact: true })).toBeVisible();
    await unchangedLegacy(page);
});

test('a request sent by one real account remains pending until the recipient accepts through the other account’s Contacts UI', async ({ page, request }) => {
    const a = await user(request, 'Sender'), b = await user(request, 'Recipient');
    await mount(page, a);
    await expect(card(page, b).getByText('Directory contact', { exact: true })).toBeVisible();
    const sent = receipt(page, '/v1/friend-requests');
    await card(page, b).getByRole('button', { name: 'Send friend request' }).click();
    const response = await sent;
    expect(response.status()).toBe(201);
    const { id } = await response.json();
    await expect(card(page, b).getByText('Request pending', { exact: true })).toBeVisible();
    await expect(page.getByRole('article', { name: `Outgoing request: ${b.name}` }).getByRole('button', { name: 'Cancel request' })).toBeVisible();
    expect((await get(request, b, '/v1/friend-requests')).find(row => row.id === id)).toMatchObject({ status: 'pending', senderActorId: a.actorId, recipientActorId: b.actorId });
    expect(await relationship(request, a, b)).toBeUndefined();
    await page.getByRole('searchbox', { name: 'Search cloud contacts' }).fill(b.name);
    await replaceAccount(page, b);
    const inbound = page.getByRole('article', { name: `Incoming request: ${a.name}`, exact: true });
    await expect(inbound).toBeVisible();
    await expect(page.getByRole('searchbox', { name: 'Search cloud contacts' })).toHaveValue('');
    await expect(page.getByRole('article', { name: `Outgoing request: ${b.name}` })).toHaveCount(0);
    const decided = receipt(page, `/v1/friend-requests/${id}/decision`);
    await inbound.getByRole('button', { name: 'Accept', exact: true }).click();
    const accepted = await decided;
    expect(accepted.status()).toBe(200);
    expect((await accepted.json()).status).toBe('accepted');
    await expect(card(page, a).getByText('Accepted friend', { exact: true })).toBeVisible();
    expect((await relationship(request, a, b)).state).toBe('accepted');
    expect((await relationship(request, b, a)).state).toBe('accepted');
    expect((await get(request, a, '/v1/friend-requests')).find(row => row.id === id).status).toBe('accepted');
    await unchangedLegacy(page);
});

test('remove and block use durable relationship decisions; releasing one own block never claims to remove another party’s block', async ({ page, request }) => {
    const a = await user(request, 'Owner'), b = await user(request, 'Block target'), c = await user(request, 'Remove target');
    const blockedRelationship = await makeFriends(request, a, b);
    const removedRelationship = await makeFriends(request, a, c);
    await mount(page, a);
    await expect(card(page, c).getByText('Accepted friend', { exact: true })).toBeVisible();
    page.once('dialog', dialog => dialog.accept());
    const removed = receipt(page, `/v1/relationships/${removedRelationship.id}/decision`);
    await card(page, c).getByRole('button', { name: 'Remove friend' }).click();
    expect((await (await removed).json()).state).toBe('deleted');
    await expect(card(page, c).getByText('Former contact', { exact: true })).toBeVisible();
    expect((await relationship(request, c, a)).state).toBe('deleted');
    page.once('dialog', dialog => dialog.accept());
    const blocked = receipt(page, `/v1/relationships/${blockedRelationship.id}/decision`);
    await card(page, b).getByRole('button', { name: 'Block contact' }).click();
    expect((await (await blocked).json()).state).toBe('blocked');
    await expect(card(page, b).getByText('Blocked relationship', { exact: true })).toBeVisible();
    const peerBlock = await request.post(cloud + `/v1/relationships/${blockedRelationship.id}/decision`, { headers: auth(b), data: { action: 'block' } });
    expect(peerBlock.status()).toBe(200);
    page.once('dialog', dialog => dialog.accept());
    const released = receipt(page, `/v1/relationships/${blockedRelationship.id}/decision`);
    await card(page, b).getByRole('button', { name: 'Release my block' }).click();
    const result = await released;
    expect(result.status()).toBe(200);
    expect((await result.json()).state).toBe('blocked');
    await expect(page.getByText('The server reports relationship state: Blocked relationship', { exact: true })).toBeVisible();
    await expect(card(page, b).getByText('Blocked relationship', { exact: true })).toBeVisible();
    expect((await relationship(request, b, a)).state).toBe('blocked');
    const peerRelease = await request.post(cloud + `/v1/relationships/${blockedRelationship.id}/decision`, { headers: auth(b), data: { action: 'unblock' } });
    expect(peerRelease.status()).toBe(200);
    expect((await peerRelease.json()).state).toBe('deleted');
    await page.getByRole('button', { name: 'Refresh cloud contacts' }).click();
    await expect(card(page, b).getByText('Former contact', { exact: true })).toBeVisible();
    await unchangedLegacy(page);
});

test('a response lost after real request commit does not retry blindly or leak a private request into the next account', async ({ page, request }) => {
    const a = await user(request, 'Owner'), b = await user(request, 'Lost response'), c = await user(request, 'Private note'),
        d = await user(request, 'Unrelated');
    const privateNote = 'Synthetic private note for the current account only';
    await friendRequest(request, c, a, privateNote);
    await mount(page, a);
    await expect(page.getByText(privateNote, { exact: true })).toBeVisible();
    let attempts = 0;
    await page.route(url => url.origin === new URL(cloud).origin && url.pathname === '/v1/friend-requests', async route => {
        if (route.request().method() === 'POST') {
            attempts++;
            // The real isolated server commits; Chromium loses only the response.
            const committed = await route.fetch();
            expect(committed.status()).toBe(201);
            await route.abort('failed');
            return;
        }
        await route.continue();
    });
    await card(page, b).getByRole('button', { name: 'Send friend request' }).click();
    await expect(page.getByRole('alert')).toContainText('The server outcome is unconfirmed.');
    await expect(page.getByRole('alert')).toContainText('Refresh the contacts before trying another action.');
    expect(attempts).toBe(1);
    const records = (await get(request, a, '/v1/friend-requests')).filter(row => row.recipientActorId === b.actorId);
    expect(records).toHaveLength(1);
    expect(records[0].status).toBe('pending');
    await page.getByRole('button', { name: 'Refresh cloud contacts' }).click();
    await expect(page.getByRole('article', { name: `Outgoing request: ${b.name}` })).toBeVisible();
    expect(attempts).toBe(1);
    await expect(card(page, b).getByRole('button', { name: 'Send friend request' })).toHaveCount(0);
    await replaceAccount(page, d);
    await expect(card(page, a).getByText('Directory contact', { exact: true })).toBeVisible();
    await expect(page.getByText(privateNote, { exact: true })).toHaveCount(0);
    await expect(page.getByRole('article', { name: `Outgoing request: ${b.name}` })).toHaveCount(0);
    await expect(page.getByText('No friend requests returned.')).toBeVisible();
    expect(await get(request, d, '/v1/friend-requests')).toEqual([]);
    expect(attempts).toBe(1);
    await unchangedLegacy(page);
});

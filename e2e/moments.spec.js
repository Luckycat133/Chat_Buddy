import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';

const cloud = process.env.E2E_CLOUD_BASE_URL ?? 'http://localhost:8080';
const endpoint = cloud + '/v1/moments';
const card = (page, text) => page.locator('[data-moment-card]').filter({ hasText: text });
const localData = JSON.stringify({ posts: [{ id: 'legacy-local-only', authorId: 'user-me', content: 'Legacy local-only moment' }],
    draft: { content: 'Legacy draft must not be adopted', images: [], location: '' }, lastAIPostTime: {} });
test.use({ serviceWorkers: 'block' });

async function user(request) {
    const res = await request.post(cloud + '/v1/auth/dev-signin', {
        data: { displayName: 'Synthetic Moments User', email: `moments-${randomUUID()}@example.test` },
    });
    expect(res.status()).toBe(200);
    return res.json();
}
const auth = tokens => ({ authorization: 'Bearer ' + tokens.accessToken });
async function feed(request, tokens) {
    const res = await request.get(endpoint, { headers: auth(tokens) });
    expect(res.status()).toBe(200);
    return res.json();
}
async function create(request, tokens, content, audience = 'public_within_graph') {
    const res = await request.post(endpoint, { headers: auth(tokens), data: { content, audiencePolicy: { class: audience, allowedActorIds: [] } } });
    expect(res.status()).toBe(201);
    return (await res.json()).moment;
}
// A synthetic explicit session, not an implicit demo sign-in from a read.
async function mount(page, tokens) {
    await page.addInitScript(({ session, localData }) => {
        for (const [key, value] of Object.entries({ access_token: session.accessToken, access_expires_at: session.accessExpiresAt,
            refresh_token: session.refreshToken, refresh_expires_at: session.refreshExpiresAt, actor_id: session.actorId, account_id: session.accountId })) {
            sessionStorage.setItem('cb.' + key, value);
        }
        localStorage.setItem('chat-buddy-lang', JSON.stringify('en'));
        localStorage.setItem('chat-buddy-moments', localData);
    }, { session: tokens, localData });
    await page.goto('/moments');
    await expect(page.getByRole('button', { name: 'Refresh cloud moments' })).toBeEnabled();
}
async function openComposer(page) {
    await page.getByRole('button', { name: 'Share Moment', exact: true }).click();
    const editor = page.getByRole('dialog', { name: 'New Moment' });
    await expect(editor).toBeVisible();
    return editor;
}
const nextPost = page => page.waitForResponse(res => res.url() === endpoint && res.request().method() === 'POST');
const nextInteraction = (page, id) => page.waitForResponse(res => res.url() === `${endpoint}/${id}/interactions` && res.request().method() === 'POST');

test('only-me composer actually writes a restricted post and leaves the legacy local archive untouched', async ({ page, request }) => {
    const tokens = await user(request);
    const observer = await user(request);
    const before = (await feed(request, tokens)).items.map(row => row.moment.id);
    const observerBefore = (await feed(request, observer)).items.map(row => row.moment.id);
    expect(observerBefore).toEqual(before); // seeded public moments are shared in the dev graph
    await mount(page, tokens);
    expect(await page.evaluate(() => localStorage.getItem('chat-buddy-moments'))).toBe(localData);
    await expect(page.getByText('Legacy local-only moment', { exact: true })).toHaveCount(0);
    const editor = await openComposer(page);
    const text = 'Synthetic private moment';
    await expect(editor.locator('textarea')).toHaveValue('');
    await expect(editor.getByRole('button', { name: /Photos|Location/ })).toHaveCount(0);
    await editor.getByRole('button', { name: 'This social graph' }).click();
    await editor.getByRole('button', { name: /Only me/ }).click();
    await editor.locator('textarea').fill(text);
    const posted = nextPost(page);
    await editor.getByRole('button', { name: 'Post', exact: true }).click();
    const response = await posted;
    expect(response.status()).toBe(201);
    const moment = (await response.json()).moment;
    expect(moment.audiencePolicy).toEqual({ class: 'restricted', allowedActorIds: [] });
    expect(moment.content).toBe(text);
    await expect(editor).toHaveCount(0);
    await expect(card(page, text)).toBeVisible();
    expect((await feed(request, tokens)).items.map(row => row.moment.id)).toEqual([moment.id, ...before]);
    expect((await feed(request, observer)).items.map(row => row.moment.id)).toEqual(observerBefore);
    expect(await page.evaluate(() => localStorage.getItem('chat-buddy-moments'))).toBe(localData);
});

test('an unconfirmed post keeps the draft and requires refresh before a new explicit submission', async ({ page, request }) => {
    const tokens = await user(request);
    const before = (await feed(request, tokens)).items.map(row => row.moment.id);
    await mount(page, tokens);
    let abort = true, attempts = 0;
    await page.route(url => url.origin === new URL(cloud).origin && url.pathname === '/v1/moments', async route => {
        if (route.request().method() === 'POST') {
            attempts++;
            if (abort) { await route.abort('failed'); return; }
        }
        await route.continue();
    });
    const editor = await openComposer(page);
    const text = 'Synthetic retained draft on network loss';
    await editor.locator('textarea').fill(text);
    await editor.getByRole('button', { name: 'Post', exact: true }).click();
    await expect(editor.getByRole('alert')).toContainText('Post not confirmed');
    await expect(editor.locator('textarea')).toHaveValue(text);
    await expect(editor.getByRole('button', { name: 'Post', exact: true })).toBeDisabled();
    expect(attempts).toBe(1);
    expect((await feed(request, tokens)).items.map(row => row.moment.id)).toEqual(before);
    abort = false;
    await editor.getByRole('button', { name: 'Refresh cloud moments before retrying' }).click();
    await expect(editor.getByRole('button', { name: 'Post', exact: true })).toBeEnabled();
    expect(attempts).toBe(1); // no background retry
    const posted = nextPost(page);
    await editor.getByRole('button', { name: 'Post', exact: true }).click();
    const response = await posted;
    expect(response.status()).toBe(201);
    const moment = (await response.json()).moment;
    expect(moment.content).toBe(text);
    await expect(editor).toHaveCount(0);
    expect(attempts).toBe(2);
    expect((await feed(request, tokens)).items.map(row => row.moment.id)).toEqual([moment.id, ...before]);
});

test('feed and open draft are fenced across account replacement; own deletion is durable', async ({ page, request }) => {
    const first = await user(request), second = await user(request);
    const shared = (await feed(request, first)).items.map(row => row.moment.id);
    expect((await feed(request, second)).items.map(row => row.moment.id)).toEqual(shared);
    const a = await create(request, first, 'Synthetic first account moment', 'restricted');
    const b = await create(request, second, 'Synthetic second account moment', 'restricted');
    expect((await feed(request, first)).items.map(row => row.moment.id)).toEqual([a.id, ...shared]);
    expect((await feed(request, second)).items.map(row => row.moment.id)).toEqual([b.id, ...shared]);
    await mount(page, first);
    await expect(card(page, a.content)).toBeVisible();
    await expect(card(page, b.content)).toHaveCount(0);
    const editor = await openComposer(page);
    await editor.locator('textarea').fill('Sensitive synthetic draft for first account');
    // Emulate the same account replacement notification used by the
    // session transport. All credentials refer to disposable test accounts.
    await page.evaluate(session => {
        for (const [key, value] of Object.entries({ access_token: session.accessToken, access_expires_at: session.accessExpiresAt,
            refresh_token: session.refreshToken, refresh_expires_at: session.refreshExpiresAt, actor_id: session.actorId, account_id: session.accountId })) {
            sessionStorage.setItem('cb.' + key, value);
        }
        window.dispatchEvent(new Event('chat-buddy:cloud-account-changed'));
    }, second);
    await expect(editor).toHaveCount(0);
    await expect(card(page, b.content)).toBeVisible();
    await expect(card(page, a.content)).toHaveCount(0);
    const secondEditor = await openComposer(page);
    await expect(secondEditor.locator('textarea')).toHaveValue('');
    await secondEditor.getByRole('button', { name: 'Close', exact: true }).click();
    const own = card(page, b.content);
    await own.getByRole('button', { name: 'Post options' }).click();
    const deleted = page.waitForResponse(res => res.url() === `${endpoint}/${b.id}` && res.request().method() === 'DELETE');
    await own.getByRole('button', { name: 'Delete', exact: true }).click();
    expect((await deleted).status()).toBe(200);
    await expect(own).toHaveCount(0);
    expect((await feed(request, second)).items.map(row => row.moment.id)).toEqual(shared);
    expect((await feed(request, first)).items.map(row => row.moment.id)).toEqual([a.id, ...shared]);
    expect(await page.evaluate(() => localStorage.getItem('chat-buddy-moments'))).toBe(localData);
});

test('comments, replies and reactions use actual server receipts and aggregate counts rather than local simulations', async ({ page, request }) => {
    const tokens = await user(request);
    const moment = await create(request, tokens, 'Synthetic interaction target');
    await mount(page, tokens);
    const target = card(page, moment.content);
    await target.getByRole('button', { name: 'Comment', exact: true }).click();
    const comments = page.getByRole('dialog', { name: /Comments/i });
    await expect(comments).toBeVisible();
    const input = comments.getByRole('textbox');
    await input.fill('Synthetic first comment');
    const first = nextInteraction(page, moment.id);
    await comments.getByRole('button', { name: '发送' }).click();
    const receipt = await first;
    expect(receipt.status()).toBe(200);
    const original = (await receipt.json()).interaction;
    await expect(comments.getByText('Synthetic first comment', { exact: true })).toBeVisible();
    await expect(input).toHaveValue('');
    await comments.getByRole('button', { name: 'Reply', exact: true }).click();
    await input.fill('Synthetic nested reply');
    const replied = nextInteraction(page, moment.id);
    await comments.getByRole('button', { name: '发送' }).click();
    const reply = await replied;
    expect(reply.status()).toBe(200);
    expect((await reply.json()).interaction).toMatchObject({ type: 'reply', parentInteractionId: original.id });
    await expect(comments.getByText('Synthetic nested reply', { exact: true })).toBeVisible();
    await comments.getByRole('button', { name: 'Close', exact: true }).click();
    const liked = nextInteraction(page, moment.id);
    await target.getByRole('button', { name: 'Like', exact: true }).click();
    expect((await liked).status()).toBe(200);
    await expect(target.getByRole('button', { name: 'Liked', exact: true })).toBeDisabled();
    await expect(target.getByText('1 reactions · 2 comments')).toBeVisible();
    const row = (await feed(request, tokens)).items.find(item => item.moment.id === moment.id);
    expect(row).toMatchObject({ reactionCount: 1, commentCount: 2 });
    expect(row.viewerInteractions.map(ix => ix.type).sort()).toEqual(['comment', 'reaction', 'reply']);
});

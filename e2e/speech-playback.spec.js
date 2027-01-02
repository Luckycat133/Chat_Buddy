import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';

const cloud = (process.env.E2E_CLOUD_BASE_URL ?? 'http://127.0.0.1:8080').replace(/\/+$/, '');
if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(cloud).hostname)) {
    throw new Error('Speech acceptance uses a disposable loopback cloud runtime only');
}
const ttsPath = cloud + '/v1/capabilities/media/tts';
test.use({ serviceWorkers: 'block' });
test.beforeEach(async ({ context }) => {
    // No real provider, model API, or remote asset may be reached.
    await context.route('**/*', route => /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(route.request().url())
        ? route.continue() : route.abort('blockedbyclient'));
});

// Synthetic silence, not a real person's speech or protected recording.
// A valid PCM WAV exercises Chromium's native media decoder and play clock.
function silenceWav(seconds = 12) {
    const dataBytes = 8000 * seconds * 2;
    const bytes = Buffer.alloc(44 + dataBytes);
    bytes.write('RIFF', 0); bytes.writeUInt32LE(36 + dataBytes, 4);
    bytes.write('WAVEfmt ', 8); bytes.writeUInt32LE(16, 16);
    bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
    bytes.writeUInt32LE(8000, 24); bytes.writeUInt32LE(16000, 28);
    bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
    bytes.write('data', 36); bytes.writeUInt32LE(dataBytes, 40);
    return bytes.toString('base64');
}
const decodedFixture = { audioBase64: silenceWav(), format: 'wav', model: 'synthetic-silence', durationMs: 12000 };

async function instrument(page) {
    await page.addInitScript(() => {
        window.__r30Speech = { clips: [], URLs: [], revoked: [], requests: [] };
        const record = window.__r30Speech;
        const NativeAudio = window.Audio;
        window.Audio = function (...args) {
            const audio = new NativeAudio(...args);
            audio.muted = true;
            record.clips.push(audio);
            return audio;
        };
        window.Audio.prototype = NativeAudio.prototype;
        const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
        URL.createObjectURL = blob => {
            const url = create(blob);
            if (blob.type.startsWith('audio/')) record.URLs.push(url);
            return url;
        };
        URL.revokeObjectURL = url => {
            if (record.URLs.includes(url)) record.revoked.push(url);
            revoke(url);
        };
        const nativeFetch = window.fetch.bind(window);
        window.fetch = (input, options) => {
            const url = typeof input === 'string' ? input : input.url;
            if (!url?.endsWith('/v1/capabilities/media/tts')) return nativeFetch(input, options);
            const item = { aborted: false, settled: false };
            record.requests.push(item);
            if (options?.signal) {
                item.aborted = options.signal.aborted;
                options.signal.addEventListener('abort', () => { item.aborted = true; }, { once: true });
            }
            return nativeFetch(input, options).finally(() => { item.settled = true; });
        };
    });
}
const inspect = page => page.evaluate(() => {
    const { clips, URLs, revoked, requests } = window.__r30Speech;
    return {
        clips: clips.map(audio => ({ paused: audio.paused, time: audio.currentTime, duration: Number.isFinite(audio.duration) ? audio.duration : null })),
        URLs: [...URLs], revoked: [...revoked], requests: requests.map(item => ({ ...item })),
    };
});
const read = page => page.getByRole('button', { name: 'Read Aloud', exact: true });
const stop = page => page.getByRole('button', { name: 'Stop', exact: true });
const loading = page => page.getByRole('button', { name: 'Synthesizing…', exact: true });

async function mockSpeech(page, handler) {
    const calls = [];
    await page.route(ttsPath, async route => {
        if (route.request().method() !== 'POST') { await route.continue(); return; }
        const entry = { body: route.request().postDataJSON(), handled: false };
        calls.push(entry);
        try {
            const payload = await handler(calls.length);
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                headers: {
                    'access-control-allow-origin': new URL(page.url()).origin,
                    'access-control-allow-credentials': 'true',
                },
                body: JSON.stringify(payload),
            });
        } catch (error) {
            // A real abort may close the route before the deliberately late
            // response is released. Non-aborted cases must still reach media.
            entry.error = String(error);
        } finally { entry.handled = true; }
    });
    return calls;
}

async function openMira(page, request) {
    const signIn = await request.post(cloud + '/v1/auth/dev-signin', {
        data: { displayName: 'Synthetic speech fixture', email: 'speech-' + randomUUID() + '@example.test' },
    });
    expect(signIn.ok()).toBeTruthy();
    const tokens = await signIn.json();
    await page.addInitScript(session => {
        for (const [key, value] of Object.entries({ access_token: session.accessToken, access_expires_at: session.accessExpiresAt,
            refresh_token: session.refreshToken, refresh_expires_at: session.refreshExpiresAt,
            actor_id: session.actorId, account_id: session.accountId })) sessionStorage.setItem('cb.' + key, value);
        localStorage.setItem('chat-buddy-lang', JSON.stringify('en'));
        localStorage.setItem('chat-buddy-onboarding-done', 'true');
    }, tokens);
    await page.goto('/chats');
    const mira = page.getByTestId('first-contact-mira');
    await expect(mira).toBeVisible();
    await mira.click();
    await expect(page).toHaveURL(/\/chats\/[0-9a-f-]+$/);
    const message = page.getByTestId('cloud-message-bubble');
    await expect(message).toHaveCount(1);
    await expect(read(page)).toBeVisible();
    return { message, id: new URL(page.url()).pathname.split('/').pop() };
}

async function expectNativePlayback(page, index) {
    await expect(stop(page)).toBeVisible();
    await expect.poll(async () => {
        const clip = (await inspect(page)).clips[index];
        return Boolean(clip && !clip.paused && clip.duration === 12 && clip.time > 0);
    }).toBe(true);
}

test('local voice marker is a historical reference, and the composer never fabricates a recording', async ({ page }) => {
    await instrument(page);
    const calls = await mockSpeech(page, () => decodedFixture);
    await page.route('**/r30-voice-fixture', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Speech fixture</title>' }));
    await page.goto('/r30-voice-fixture');
    await page.evaluate(() => {
        const timestamp = new Date().toISOString();
        localStorage.setItem('chat-buddy-lang', JSON.stringify('en'));
        localStorage.setItem('chat-buddy-onboarding-done', 'true');
        localStorage.setItem('chat-buddy-chats', JSON.stringify([{ id: 'r30-voice', name: 'Voice fixture', participants: ['user-me', 'ai-1'],
            createdAt: timestamp, updatedAt: timestamp, messages: [
                { id: 'voice-reference', senderId: 'user-me', timestamp, content: '[VOICE:3s]' },
                { id: 'local-ai-text', senderId: 'ai-1', timestamp, content: 'Local text must not silently reach the cloud speech service' },
            ] }]));
    });
    await page.goto('/chat/r30-voice');
    const marker = page.locator('[data-message-id="voice-reference"]');
    await expect(marker).toContainText('0:03');
    await expect(marker).toContainText('Recording unavailable');
    await expect(marker.locator('audio')).toHaveCount(0);
    await expect(read(page)).toHaveCount(0);
    const input = page.getByRole('textbox', { name: 'Type a message...' });
    await input.fill('Keep the actual draft');
    await page.getByRole('button', { name: 'Voice', exact: true }).click();
    await expect(page.getByText('Voice recording is not supported in this Web client.', { exact: true })).toBeVisible();
    await expect(input).toHaveValue('Keep the actual draft');
    await expect(page.locator('[data-message-id]')).toHaveCount(2);
    expect(calls).toEqual([]);
    expect((await inspect(page)).clips).toEqual([]);
});

test('cloud manual read aloud decodes native audio, replays only on click, and releases each playback URL on stop and route exit', async ({ page, request }) => {
    await instrument(page);
    const calls = await mockSpeech(page, () => decodedFixture);
    const { message } = await openMira(page, request);
    expect(calls).toEqual([]);
    const text = await message.locator('p.whitespace-pre-wrap').textContent();
    await read(page).click();
    await expectNativePlayback(page, 0);
    expect(calls.map(item => item.body)).toEqual([{ text }]);
    const first = (await inspect(page)).URLs[0];
    await stop(page).click();
    await expect(read(page)).toBeVisible();
    await expect.poll(async () => (await inspect(page)).revoked).toEqual([first]);
    await expect.poll(async () => (await inspect(page)).clips[0].paused).toBe(true);

    await read(page).click();
    await expectNativePlayback(page, 1);
    expect(calls).toHaveLength(1);
    const second = (await inspect(page)).URLs[1];
    expect(second).not.toBe(first);
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(page).toHaveURL(/\/chats$/);
    await expect.poll(async () => (await inspect(page)).revoked).toEqual([first, second]);
    expect((await inspect(page)).clips.every(clip => clip.paused)).toBe(true);
});

test('cloud loading may be cancelled explicitly or by conversation exit without a late playback', async ({ page, request }) => {
    await instrument(page);
    const releases = [];
    const calls = await mockSpeech(page, () => new Promise(resolve => releases.push(() => resolve(decodedFixture))));
    try {
        await openMira(page, request);
        await read(page).click();
        await expect(loading(page)).toBeVisible();
        await expect.poll(() => releases.length).toBe(1);
        await loading(page).click();
        await expect(read(page)).toBeVisible();
        await expect.poll(async () => (await inspect(page)).requests[0]?.aborted).toBe(true);
        releases[0]();
        await expect.poll(() => calls[0].handled).toBe(true);
        expect((await inspect(page)).clips).toEqual([]);

        await read(page).click();
        await expect(loading(page)).toBeVisible();
        await expect.poll(() => releases.length).toBe(2);
        await page.getByRole('button', { name: 'Back', exact: true }).click();
        await expect(page).toHaveURL(/\/chats$/);
        await expect.poll(async () => (await inspect(page)).requests[1]?.aborted).toBe(true);
        releases[1]();
        await expect.poll(() => calls[1].handled).toBe(true);
        expect((await inspect(page)).clips).toEqual([]);
        expect(calls).toHaveLength(2);
    } finally { for (const release of releases) release(); }
});

test('cloud decoder failure is visible, not a false playing state, and the next explicit click may retry', async ({ page, request }) => {
    await instrument(page);
    const calls = await mockSpeech(page, count => count === 1 ? { ...decodedFixture, audioBase64: 'QUJD' } : decodedFixture);
    await openMira(page, request);
    await read(page).click();
    await expect(page.getByRole('alert')).toContainText('Audio could not play');
    await expect(read(page)).toBeVisible();
    await expect(stop(page)).toHaveCount(0);
    expect(calls).toHaveLength(1);
    await expect.poll(async () => (await inspect(page)).revoked.length).toBe(1);
    await read(page).click();
    await expectNativePlayback(page, 1);
    expect(calls).toHaveLength(2);
    await stop(page).click();
});

test('cloud restored read-only pages never offer synthesis of archived message bodies', async ({ page, request }) => {
    await instrument(page);
    const calls = await mockSpeech(page, () => decodedFixture);
    const { id } = await openMira(page, request);
    await page.goto('/chats/' + id + '?restoredFrom=0');
    await expect(page.getByRole('heading', { name: 'Restored messages (read-only)' })).toBeVisible();
    await expect(page.getByTestId('cloud-message-bubble')).toHaveCount(1);
    await expect(read(page)).toHaveCount(0);
    await expect(page.getByRole('textbox')).toHaveCount(0);
    expect(calls).toEqual([]);
    await page.getByRole('link', { name: 'Open live conversation' }).click();
    await expect(read(page)).toBeVisible();
    expect(calls).toEqual([]);
});

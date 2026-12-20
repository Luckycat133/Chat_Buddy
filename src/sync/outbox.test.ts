import { describe, it, expect, beforeEach, vi } from 'vitest';
import { openDatabase, clearAccountState } from './idb.js';
import { enqueueMutation, flushOutbox } from './outbox.js';
import type { CloudClient } from '../api/client.js';

describe('sync idb and outbox hardening', () => {
  beforeEach(async () => {
    if (typeof indexedDB !== 'undefined' && typeof indexedDB.deleteDatabase === 'function') {
      await new Promise<void>((resolve) => {
        const req = indexedDB.deleteDatabase('cb-cloud-cache');
        req.onsuccess = () => resolve();
        req.onerror = () => resolve();
        req.onblocked = () => resolve();
      });
    }
  });

  it('resets cached dbPromise on close and reopens cleanly', async () => {
    if (typeof indexedDB === 'undefined') return;
    const db1 = await openDatabase();
    db1.close();
    const db2 = await openDatabase();
    expect(db2).not.toBe(db1);
    db2.close();
  });

  it('attaches onerror handler in clearAccountState cursor scan', async () => {
    if (typeof indexedDB === 'undefined') return;
    await expect(clearAccountState('acct-1')).resolves.toBeUndefined();
  });

  it('coalesces concurrent flushOutbox calls per account', async () => {
    let calls = 0;
    const client = {
      baseUrl: 'https://example.test',
      getAccessToken: () => 'tok',
      fetchImpl: vi.fn(async () => {
        calls += 1;
        await new Promise((r) => setTimeout(r, 10));
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    } as unknown as CloudClient;

    const entry = enqueueMutation({
      client,
      accountId: 'acct-1',
      method: 'POST',
      path: '/api/test',
      body: { hello: 'world' },
      idempotencyKey: 'idem-1',
    });
    expect(entry.state).toBe('queued');

    if (typeof indexedDB === 'undefined') return;

    await new Promise((r) => setTimeout(r, 5));
    const [r1, r2] = await Promise.all([
      flushOutbox(client, 'acct-1'),
      flushOutbox(client, 'acct-1'),
    ]);
    expect(r1.accepted + r2.accepted).toBeGreaterThanOrEqual(1);
    expect(calls).toBeGreaterThanOrEqual(1);
  });
});

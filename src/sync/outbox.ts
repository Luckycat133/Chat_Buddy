/**
 * Offline outbox. The Web client never trusts the network round-trip
 * alone: every client-initiated mutation goes through here with a stable
 * client idempotency key. On reconnect, the outbox replays pending entries
 * once per idempotency key.
 */
import {
  readSyncCursor,
  openDatabase,
} from './idb.js';
import { type CloudClient, CloudRequestError } from '../api/client.js';

export type OutboxState = 'queued' | 'sending' | 'accepted' | 'failed' | 'conflicted';

export interface OutboxEntry {
  id: string;
  accountId: string;
  /** Stable client-supplied idempotency key. */
  idempotencyKey: string;
  method: 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  path: string;
  body: unknown;
  state: OutboxState;
  attempts: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OutboxResult {
  accepted: number;
  failed: number;
  conflicted: number;
  exhausted: number;
}

const inFlightFlushes = new Map<string, Promise<OutboxResult>>();
const pendingRerunAccounts = new Set<string>();
const accountQueues = new Map<string, Promise<void>>();
const MAX_RETRY_ATTEMPTS = 5;

function serializeAccountOp<T>(accountId: string, op: () => Promise<T>): Promise<T> {
  const prev = accountQueues.get(accountId) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(op);
  const marker = next.then(
    () => undefined,
    () => undefined,
  );
  accountQueues.set(accountId, marker);
  void marker.finally(() => {
    if (accountQueues.get(accountId) === marker) {
      accountQueues.delete(accountId);
    }
  });
  return next;
}

/**
 * Submit a mutation. Returns immediately with `queued` state, schedules
 * a background flush attempt. UI may render optimistic state from the
 * returned entry.
 */
export function enqueueMutation(args: {
  client: CloudClient;
  accountId: string;
  method: OutboxEntry['method'];
  path: string;
  body: unknown;
  idempotencyKey: string;
  onPersistError?: (err: unknown) => void;
}): OutboxEntry {
  const now = new Date().toISOString();
  const entry: OutboxEntry = {
    id: cryptoRandomId(),
    accountId: args.accountId,
    idempotencyKey: args.idempotencyKey,
    method: args.method,
    path: args.path,
    body: args.body,
    state: 'queued',
    attempts: 0,
    lastError: null,
    createdAt: now,
    updatedAt: now,
  };
  void serializeAccountOp(args.accountId, () => persistEntry(entry)).catch((err) => {
    console.warn('[outbox] failed to persist queued entry', err);
    args.onPersistError?.(err);
  });
  // Kick a flush on the next tick.
  setTimeout(() => {
    void flushOutbox(args.client, args.accountId).catch((err) => {
      console.warn('[outbox] background flush failed', err);
    });
  }, 0);
  return entry;
}

/**
 * Flush all queued entries for an account. Idempotent: the server
 * collapses duplicate idempotency keys. Caller may invoke this on
 * reconnect / app foreground / online event.
 */
export async function flushOutbox(
  client: CloudClient,
  accountId: string,
): Promise<OutboxResult> {
  const existing = inFlightFlushes.get(accountId);
  if (existing) {
    pendingRerunAccounts.add(accountId);
    return existing;
  }

  const run = (async (): Promise<OutboxResult> => {
    let totals: OutboxResult = { accepted: 0, failed: 0, conflicted: 0, exhausted: 0 };
    try {
      do {
        pendingRerunAccounts.delete(accountId);
        const batch = await flushOutboxOnce(client, accountId);
        totals = {
          accepted: totals.accepted + batch.accepted,
          failed: totals.failed + batch.failed,
          conflicted: totals.conflicted + batch.conflicted,
          exhausted: totals.exhausted + batch.exhausted,
        };
      } while (pendingRerunAccounts.has(accountId));
      return totals;
    } finally {
      inFlightFlushes.delete(accountId);
      pendingRerunAccounts.delete(accountId);
    }
  })();

  inFlightFlushes.set(accountId, run);
  return run;
}

async function flushOutboxOnce(
  client: CloudClient,
  accountId: string,
): Promise<OutboxResult> {
  const queued = await loadEntries(accountId, ['queued', 'failed']);
  let accepted = 0;
  let failed = 0;
  let conflicted = 0;
  let exhausted = 0;
  for (const entry of queued) {
    if (entry.state === 'failed' && entry.attempts >= MAX_RETRY_ATTEMPTS) {
      exhausted += 1;
      continue;
    }
    if (entry.attempts >= MAX_RETRY_ATTEMPTS) {
      if (entry.state !== 'failed') {
        await persistEntry({
          ...entry,
          state: 'failed',
          lastError: entry.lastError ?? `Exceeded max retry attempts (${MAX_RETRY_ATTEMPTS})`,
          updatedAt: new Date().toISOString(),
        });
      }
      exhausted += 1;
      continue;
    }
    const updated: OutboxEntry = {
      ...entry,
      state: 'sending',
      attempts: entry.attempts + 1,
      updatedAt: new Date().toISOString(),
    };
    await persistEntry(updated);
    try {
      await raw(client, updated);
      await persistEntry({
        ...updated,
        state: 'accepted',
        lastError: null,
        updatedAt: new Date().toISOString(),
      });
      accepted += 1;
    } catch (err) {
      if (err instanceof CloudRequestError && err.status === 409) {
        await persistEntry({
          ...updated,
          state: 'conflicted',
          lastError: err.message,
          updatedAt: new Date().toISOString(),
        });
        conflicted += 1;
      } else {
        const message = err instanceof Error ? err.message : String(err);
        await persistEntry({
          ...updated,
          state: 'failed',
          lastError: message,
          updatedAt: new Date().toISOString(),
        });
        failed += 1;
      }
    }
  }
  return { accepted, failed, conflicted, exhausted };
}

/* ---------------------------- internal helpers --------------------------- */

async function raw(
  client: CloudClient,
  entry: OutboxEntry,
): Promise<unknown> {
  const init: RequestInit = {
    method: entry.method,
    headers: {
      'content-type': 'application/json',
      'idempotency-key': entry.idempotencyKey,
    },
    body: entry.body === undefined ? undefined : JSON.stringify(entry.body),
  };
  const token = client.getAccessToken();
  if (token) {
    (init.headers as Record<string, string>).authorization = `Bearer ${token}`;
  }
  const fullUrl = entry.path.startsWith('http')
    ? entry.path
    : client.baseUrl + (entry.path.startsWith('/') ? entry.path : `/${entry.path}`);
  const res = await client.fetchImpl(fullUrl, init);
  if (!res.ok) {
    const text = await res.text();
    throw new CloudRequestError(
      {
        error: {
          code: res.status === 409 ? 'CONFLICT' : 'INTERNAL',
          message: text || `HTTP ${res.status}`,
          requestId: res.headers.get('x-request-id') ?? '',
        },
      },
      res.status,
    );
  }
  const ct = res.headers.get('content-type') ?? '';
  return ct.includes('application/json') ? res.json() : res.text();
}

async function loadEntries(
  accountId: string,
  states: OutboxState[],
): Promise<OutboxEntry[]> {
  const all = await loadAllEntries(accountId);
  const stateSet = new Set(states);
  return all.filter((e) => stateSet.has(e.state));
}

async function loadAllEntries(accountId: string): Promise<OutboxEntry[]> {
  const db = await openDatabase();
  return new Promise<OutboxEntry[]>((resolve, reject) => {
    const transaction = db.transaction('outbox', 'readonly');
    const store = transaction.objectStore('outbox');
    const r = store.getAll();
    r.onsuccess = () => {
      const rows = (r.result as OutboxEntry[])
        .filter((e) => e.accountId === accountId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      resolve(rows);
    };
    r.onerror = () => reject(r.error);
  });
}

async function persistEntry(entry: OutboxEntry): Promise<void> {
  const db = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction('outbox', 'readwrite');
    const store = transaction.objectStore('outbox');
    const req = store.put(entry);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error ?? new Error('IndexedDB outbox write failed'));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error('IndexedDB outbox tx aborted'));
  });
}

function cryptoRandomId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6]! & 0x0f) | 0x40;
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  throw new Error('Secure random UUID generator is unavailable');
}

// Read cursor is re-exported for callers that want to integrate sync.
export { readSyncCursor };

/**
 * One tab's authenticated cloud session. An explicit sign-in/replacement or
 * sign-out changes its lifetime; ordinary token rotation does not. Requests,
 * refreshes and response bodies must stay within their original lifetime.
 */
export interface IssuedTokens {
  accessToken: string;
  accessExpiresAt: string;
  refreshToken: string;
  refreshExpiresAt: string;
  accountId: string;
  actorId: string;
}

const keys = {
  accessToken: 'cb.access_token', refreshToken: 'cb.refresh_token',
  actorId: 'cb.actor_id', accountId: 'cb.account_id',
  accessExpiresAt: 'cb.access_expires_at', refreshExpiresAt: 'cb.refresh_expires_at',
  baseUrl: 'cb.session_base_url', signedOut: 'cb.signed_out',
} as const;

export const cloudAccountChangedEvent = 'chat-buddy:cloud-account-changed';
/** Refresh listeners may update credentials without discarding account state. */
export const cloudTokensChangedEvent = 'chat-buddy:cloud-tokens-changed';

let epoch = 0;
let lifetime = new AbortController();
function advanceEpoch() {
  ++epoch;
  const previous = lifetime;
  lifetime = new AbortController();
  previous.abort();
  return epoch;
}
let explicitSignIn: number | null = null;

export function configuredCloudBaseUrl(): string {
  return normalizeBaseUrl(import.meta.env.VITE_CLOUD_BASE_URL ?? 'http://localhost:8080');
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

export function loadTokens() {
  return {
    accessToken: sessionStorage.getItem(keys.accessToken),
    refreshToken: sessionStorage.getItem(keys.refreshToken),
    actorId: sessionStorage.getItem(keys.actorId),
    accountId: sessionStorage.getItem(keys.accountId),
  };
}

type StoredTokens = ReturnType<typeof loadTokens>;
type Lease = { epoch: number; accountId: string; actorId: string; baseUrl: string; signal: AbortSignal };

function hasStoredSession(tokens = loadTokens()): boolean {
  return Object.values(tokens).some(value => value !== null) ||
    sessionStorage.getItem(keys.accessExpiresAt) !== null ||
    sessionStorage.getItem(keys.refreshExpiresAt) !== null ||
    sessionStorage.getItem(keys.baseUrl) !== null;
}

function storedBaseUrl(): string {
  // Existing installations did not store a backend marker. Their old token
  // pair belongs to the default configured backend, not an arbitrary override.
  return sessionStorage.getItem(keys.baseUrl) ?? configuredCloudBaseUrl();
}

/** Expose the browser token only for its own configured backend. */
export function loadTokensForBase(baseUrl: string): StoredTokens {
  if (storedBaseUrl() !== normalizeBaseUrl(baseUrl) || sessionStorage.getItem(keys.signedOut) !== null) {
    return { accessToken: null, refreshToken: null, accountId: null, actorId: null };
  }
  return loadTokens();
}

function notifyReplacement() {
  globalThis.dispatchEvent(new Event(cloudAccountChangedEvent));
  globalThis.dispatchEvent(new Event(cloudTokensChangedEvent));
}

function writeTokens(tokens: IssuedTokens, baseUrl: string) {
  for (const key of ['accessToken', 'refreshToken', 'actorId', 'accountId', 'accessExpiresAt', 'refreshExpiresAt'] as const) {
    sessionStorage.setItem(keys[key], tokens[key]);
  }
  sessionStorage.setItem(keys.baseUrl, baseUrl);
  sessionStorage.removeItem(keys.signedOut);
}

function parseTokens(value: unknown, expected?: Lease): IssuedTokens {
  if (!value || typeof value !== 'object') throw Error('Invalid cloud credentials');
  const tokens = value as Partial<IssuedTokens>;
  // The server's existing refresh response omits actorId. Retain it only
  // for a verified, matching prior identity.
  const actorId = tokens.actorId === undefined ? expected?.actorId : tokens.actorId;
  if (!tokens.accountId || typeof tokens.accountId !== 'string' ||
      !actorId || typeof actorId !== 'string' ||
      (expected && (tokens.accountId !== expected.accountId || actorId !== expected.actorId))) {
    throw Error('Invalid cloud credential identity');
  }
  for (const key of ['accessToken', 'refreshToken', 'accessExpiresAt', 'refreshExpiresAt'] as const) {
    if (typeof tokens[key] !== 'string' || !tokens[key]) throw Error('Invalid cloud credentials');
  }
  return { ...tokens, actorId } as IssuedTokens;
}

function leaseFor(tokens: IssuedTokens, baseUrl: string): Lease {
  return { epoch, accountId: tokens.accountId, actorId: tokens.actorId, baseUrl, signal: lifetime.signal };
}

export function saveTokens(tokens: IssuedTokens, baseUrl = configuredCloudBaseUrl()): void {
  const valid = parseTokens(tokens);
  advanceEpoch();
  explicitSignIn = null;
  writeTokens(valid, normalizeBaseUrl(baseUrl));
  notifyReplacement();
}

export function clearTokens(): void {
  advanceEpoch();
  explicitSignIn = null;
  for (const key of Object.values(keys)) sessionStorage.removeItem(key);
  // An explicit sign-out is not an empty, first-use demo tab. A background
  // network request must not silently create an unrelated account.
  sessionStorage.setItem(keys.signedOut, '1');
  notifyReplacement();
}

function changed(): Error {
  return Error('The signed-in account changed');
}

function assertLease(lease: Lease): StoredTokens {
  const current = loadTokens();
  if (epoch !== lease.epoch || explicitSignIn !== null ||
      current.accountId !== lease.accountId || current.actorId !== lease.actorId ||
      storedBaseUrl() !== lease.baseUrl || sessionStorage.getItem(keys.signedOut) !== null) {
    throw changed();
  }
  return current;
}

async function requestDevSignIn(baseUrl: string, displayName: string, signal: AbortSignal): Promise<IssuedTokens> {
  const res = await fetch(joinUrl(baseUrl, '/v1/auth/dev-signin'), {
    method: 'POST', redirect: 'error', cache: 'no-store', signal,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ displayName }),
  });
  if (!res.ok) throw Error(`dev-signin failed: HTTP ${res.status}`);
  return parseTokens(await res.json());
}

/** Explicit development sign-in. A late result never wins over a later
 * sign-in, token replacement or sign-out. Production still rejects this API. */
export async function devSignIn(displayName: string, baseUrl = configuredCloudBaseUrl()): Promise<IssuedTokens> {
  const base = normalizeBaseUrl(baseUrl);
  const attempt = advanceEpoch();
  explicitSignIn = attempt;
  try {
    const tokens = await requestDevSignIn(base, displayName, lifetime.signal);
    if (epoch !== attempt || explicitSignIn !== attempt) throw changed();
    writeTokens(tokens, base);
    explicitSignIn = null;
    notifyReplacement();
    if (epoch !== attempt) throw changed();
    return tokens;
  } catch (error) {
    if (epoch !== attempt) throw changed();
    throw error;
  } finally {
    if (explicitSignIn === attempt) explicitSignIn = null;
  }
}

let bootstrapping: { epoch: number; baseUrl: string; result: Promise<Lease> } | null = null;

/** Only a genuinely empty tab can bootstrap; callers within that tab share
 * one attempt. Explicit sign-out or a partially stored identity is not empty. */
function bootstrap(baseUrl: string, displayName: string): Promise<Lease> {
  if (bootstrapping?.epoch === epoch && bootstrapping.baseUrl === baseUrl) {
    return bootstrapping.result;
  }
  // A second backend must not create a competing implicit identity.
  if (bootstrapping?.epoch === epoch) return Promise.reject(changed());
  const start = epoch;
  const result = (async () => {
    let tokens: IssuedTokens;
    try {
      tokens = await requestDevSignIn(baseUrl, displayName, lifetime.signal);
    } catch (error) {
      if (epoch !== start) throw changed();
      throw error;
    }
    if (epoch !== start || explicitSignIn !== null || hasStoredSession() ||
        sessionStorage.getItem(keys.signedOut) !== null) throw changed();
    advanceEpoch();
    writeTokens(tokens, baseUrl);
    const lease = leaseFor(tokens, baseUrl);
    notifyReplacement();
    assertLease(lease);
    return lease;
  })();
  const attempt = { epoch: start, baseUrl, result };
  bootstrapping = attempt;
  // Use both completion paths so cleanup cannot create an unhandled rejection
  // or accidentally clear a newer attempt.
  const cleanup = () => { if (bootstrapping === attempt) bootstrapping = null; };
  void result.then(cleanup, cleanup);
  return result;
}

type ResolvedSession = { lease: Lease; bootstrapped: boolean };
async function resolveSession(baseUrl: string, requireExisting: boolean, displayName: string): Promise<ResolvedSession> {
  const stored = loadTokens();
  if (explicitSignIn !== null) throw changed();
  if (hasStoredSession(stored)) {
    if (storedBaseUrl() !== baseUrl) throw Error('Sign in to the configured cloud server');
    if (!stored.accountId || !stored.actorId || (!stored.accessToken && !stored.refreshToken) ||
        sessionStorage.getItem(keys.signedOut) !== null) throw Error('Sign in to the current account');
    return { lease: { epoch, accountId: stored.accountId, actorId: stored.actorId, baseUrl, signal: lifetime.signal }, bootstrapped: false };
  }
  if (requireExisting || sessionStorage.getItem(keys.signedOut) !== null) {
    throw Error(requireExisting ? 'Sign in to the current account to transfer a backup' : 'Sign in to the current account');
  }
  return { lease: await bootstrap(baseUrl, displayName), bootstrapped: true };
}

function accessExpired(): boolean {
  const at = Date.parse(sessionStorage.getItem(keys.accessExpiresAt) ?? '');
  return !Number.isFinite(at) || at <= Date.now();
}

let refreshing: { lease: Lease; refreshToken: string; result: Promise<string | null> } | null = null;

function sameLease(a: Lease, b: Lease) {
  return a.epoch === b.epoch && a.baseUrl === b.baseUrl && a.accountId === b.accountId && a.actorId === b.actorId;
}

function refresh(lease: Lease, refreshToken: string): Promise<string | null> {
  const current = assertLease(lease);
  if (current.refreshToken !== refreshToken) return Promise.resolve(current.accessToken);
  if (refreshing?.refreshToken === refreshToken && sameLease(refreshing.lease, lease)) {
    return refreshing.result;
  }
  const result = (async () => {
    try {
      const res = await fetch(joinUrl(lease.baseUrl, '/v1/auth/refresh'), {
        method: 'POST', redirect: 'error', cache: 'no-store', signal: lease.signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refreshToken }),
      });
      assertLease(lease);
      if (!res.ok) return null;
      const tokens = parseTokens(await res.json(), lease);
      const latest = assertLease(lease);
      if (latest.refreshToken !== refreshToken) return latest.accessToken;
      // Rotation is not a fresh sign-in. The account lifetime is unchanged.
      writeTokens(tokens, lease.baseUrl);
      globalThis.dispatchEvent(new Event(cloudTokensChangedEvent));
      assertLease(lease);
      return tokens.accessToken;
    } catch {
      // A revoked/invalid/unreachable refresh can surface the original 401,
      // but an obsolete account lifetime must never continue to the request.
      assertLease(lease);
      return null;
    }
  })();
  const attempt = { lease, refreshToken, result };
  refreshing = attempt;
  const cleanup = () => { if (refreshing === attempt) refreshing = null; };
  void result.then(cleanup, cleanup);
  return result;
}

function joinUrl(baseUrl: string, path: string): string {
  const relative = path.startsWith('/') ? path : '/' + path;
  if (relative.startsWith('//') || /[\\\t\r\n]/.test(relative)) throw Error('Invalid cloud request path');
  return baseUrl + relative;
}

/** Consume a response only while its original account lifetime is current.
 * Keep the Response interface and its native method/receiver semantics, and
 * guard clones as well as the JSON/text/binary body APIs used by the client. */
function guardResponse(response: Response, lease: Lease): Response {
  const consumers = new Set<PropertyKey>(['json', 'text', 'blob', 'arrayBuffer', 'formData', 'bytes']);
  return new Proxy(response, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (key === 'clone' && typeof value === 'function') {
        return () => { assertLease(lease); return guardResponse(value.call(target), lease); };
      }
      if (consumers.has(key) && typeof value === 'function') {
        return async () => {
          assertLease(lease);
          try {
            const result: unknown = await value.call(target);
            assertLease(lease);
            return result;
          } catch (error) {
            assertLease(lease);
            throw error;
          }
        };
      }
      // Do not expose a new unguarded raw stream after a replacement.
      if (key === 'body') assertLease(lease);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

async function send(lease: Lease, path: string, init: RequestInit, accessToken: string): Promise<Response> {
  assertLease(lease);
  const headers = new Headers(init.headers);
  headers.set('authorization', `Bearer ${accessToken}`);
  try {
    // Abort obsolete response streams in real browsers as well as fencing
    // their body methods. Preserve a caller-supplied abort signal.
    const signal = init.signal
      ? (typeof AbortSignal.any === 'function' ? AbortSignal.any([init.signal, lease.signal]) : init.signal)
      : lease.signal;
    const response = await fetch(joinUrl(lease.baseUrl, path), { ...init, headers, cache: 'no-store', redirect: 'error', signal });
    assertLease(lease);
    return response;
  } catch (error) {
    assertLease(lease);
    throw error;
  }
}

async function fetchForLease(lease: Lease, path: string, init: RequestInit, bootstrapped: boolean): Promise<Response> {
  // Check the request before spending a refresh or dispatching any bearer.
  joinUrl(lease.baseUrl, path);
  let current = assertLease(lease);
  let attemptedRefresh: string | null = null;
  if (!bootstrapped && (!current.accessToken || accessExpired()) && current.refreshToken) {
    attemptedRefresh = current.refreshToken;
    await refresh(lease, attemptedRefresh);
    current = assertLease(lease);
  }
  const sentToken = current.accessToken;
  if (!sentToken) throw Error('Sign in to the current account');
  const first = await send(lease, path, init, sentToken);
  // A stream body cannot safely be replayed; current API callers use JSON or
  // no body. No network-error retries or retries after non-401 responses.
  if (first.status !== 401 || init.signal?.aborted ||
      (init.body && typeof (init.body as ReadableStream).getReader === 'function')) {
    return guardResponse(first, lease);
  }
  current = assertLease(lease);
  let recovered = current.accessToken !== sentToken ? current.accessToken : null;
  if (!recovered && current.refreshToken && attemptedRefresh === null) {
    recovered = await refresh(lease, current.refreshToken);
  }
  assertLease(lease);
  if (!recovered || recovered === sentToken) return guardResponse(first, lease);
  void first.body?.cancel().catch(() => undefined);
  return guardResponse(await send(lease, path, init, recovered), lease);
}

/** A caller can keep several API steps within precisely one account lifetime. */
export async function openCloudSession(
  baseUrl = configuredCloudBaseUrl(),
  options: { requireExisting?: boolean; displayName?: string } = {},
) {
  const resolved = await resolveSession(normalizeBaseUrl(baseUrl), options.requireExisting ?? false, options.displayName ?? 'Web Dev User');
  assertLease(resolved.lease);
  let justBootstrapped = resolved.bootstrapped;
  return {
    assertCurrent: () => { assertLease(resolved.lease); },
    fetch: (path: string, init: RequestInit = {}) => {
      const skipRefresh = justBootstrapped;
      justBootstrapped = false;
      return fetchForLease(resolved.lease, path, init, skipRefresh);
    },
  };
}

export async function sessionCloudFetch(baseUrl: string, path: string, init: RequestInit = {}, requireExisting = false): Promise<Response> {
  const base = normalizeBaseUrl(baseUrl);
  joinUrl(base, path);
  const session = await openCloudSession(base, { requireExisting });
  return session.fetch(path, init);
}

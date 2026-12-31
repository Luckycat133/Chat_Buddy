import { createCipheriv, createDecipheriv, createHmac } from 'node:crypto';

interface EventCursor {
  eventId: string;
  occurredAt: string;
}

export interface LegacyCursorState extends EventCursor {
  version: 1;
}

export interface PublishedCursorState extends EventCursor {
  version: 2;
  publication: string;
}

export type CursorState = LegacyCursorState | PublishedCursorState;

export interface CursorOwner {
  accountId: string;
  actorId: string;
  graphId: string;
  epoch: string;
}

// Kept for recorded and older clients. The wire shape predates versioning.
export function encodeCursor(eventId: string, occurredAt: string): string {
  const payload: EventCursor = { eventId, occurredAt };
  return encode(payload);
}

function encode(value: object): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

// Both historical cursor formats are UTC with millisecond or microsecond
// precision. Date.parse alone accepts ambiguous/impossible calendar values.
function isValidCursorTime(value: string): boolean {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?Z$/.exec(value);
  if (!match || match[1]?.startsWith('0000')) return false;
  const millis = (match[2] ?? '').padEnd(3, '0').slice(0, 3);
  const normalized = `${match[1]}.${millis}Z`;
  const time = Date.parse(normalized);
  return Number.isFinite(time) && new Date(time).toISOString() === normalized;
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function decodeBase64(raw: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]+$/.test(raw) || raw.length > 512) return null;
  const decoded = Buffer.from(raw, 'base64url');
  return decoded.toString('base64url') === raw ? decoded : null;
}

export function decodeCursor(raw: string | undefined): CursorState | null {
  if (!raw) return null;
  try {
    const bytes = decodeBase64(raw);
    if (!bytes) return null;
    const value: unknown = JSON.parse(bytes.toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const parsed = value as Record<string, unknown>;
    if (typeof parsed.eventId !== 'string' || !uuidPattern.test(parsed.eventId) ||
        typeof parsed.occurredAt !== 'string' || !isValidCursorTime(parsed.occurredAt)) return null;
    const event = { eventId: parsed.eventId, occurredAt: parsed.occurredAt };
    if (!Object.hasOwn(parsed, 'version')) {
      if (Object.hasOwn(parsed, 'publication')) return null;
      return { ...event, version: 1 };
    }
    if (parsed.version !== 2 || typeof parsed.publication !== 'string' ||
        decodeBase64(parsed.publication)?.length !== 36) return null;
    return { ...event, version: 2, publication: parsed.publication };
  } catch {
    return null;
  }
}

// The original empty sentinel has no lower bound, including historical
// databases with rows below its nominal timestamp.
export const INITIAL_SYNC_CURSOR = encodeCursor(
  '00000000-0000-0000-0000-000000000000', '0001-01-01T00:00:00.000Z',
);

/** Publication ranks are internal. Authenticated encryption makes resuming
 * independent of whether the anchor event was deleted or is now revoked,
 * without exposing other graphs' global activity or allowing a token for
 * another account/actor/database to advance this client's position. */
const MAX_POSITION = (1n << 63n) - 1n;

function cursorKeys(secret: string) {
  const derive = (label: string) => createHmac('sha256', secret)
    .update(`chat-buddy/sync-publication/v2/${label}`).digest();
  return { encryption: derive('encryption'), nonce: derive('nonce') };
}

function associatedData(event: EventCursor, owner: CursorOwner): Buffer {
  return Buffer.from(JSON.stringify([
    2, owner.accountId, owner.actorId, owner.graphId, owner.epoch,
    event.eventId, event.occurredAt,
  ]), 'utf8');
}

export function encodePublishedCursor(
  event: EventCursor, position: bigint, owner: CursorOwner, secret: string,
): string {
  if (position <= 0n || position > MAX_POSITION) throw new Error('Invalid sync publication position');
  const aad = associatedData(event, owner);
  const plain = Buffer.alloc(8);
  plain.writeBigUInt64BE(position);
  const keys = cursorKeys(secret);
  // Deterministic retries of the exact same account/event/position return the
  // same token, as before. Separate nonce key, and the full AAD and plaintext
  // enter the PRF, so different messages do not reuse a GCM nonce.
  const nonce = createHmac('sha256', keys.nonce).update(aad).update(plain).digest().subarray(0, 12);
  const cipher = createCipheriv('aes-256-gcm', keys.encryption, nonce, { authTagLength: 16 });
  cipher.setAAD(aad);
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  const publication = Buffer.concat([nonce, encrypted, cipher.getAuthTag()]).toString('base64url');
  return encode({ ...event, version: 2, publication } satisfies PublishedCursorState);
}

export function openPublishedPosition(
  cursor: PublishedCursorState, owner: CursorOwner, secret: string,
): bigint | null {
  try {
    const bytes = decodeBase64(cursor.publication);
    if (!bytes || bytes.length !== 36) return null;
    const keys = cursorKeys(secret);
    const cipher = createDecipheriv('aes-256-gcm', keys.encryption, bytes.subarray(0, 12), { authTagLength: 16 });
    cipher.setAAD(associatedData(cursor, owner));
    cipher.setAuthTag(bytes.subarray(20));
    const plain = Buffer.concat([cipher.update(bytes.subarray(12, 20)), cipher.final()]);
    const position = plain.readBigUInt64BE();
    return position > 0n && position <= MAX_POSITION ? position : null;
  } catch {
    return null;
  }
}

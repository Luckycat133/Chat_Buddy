import { describe, expect, it } from 'vitest';

import { decodeCursor as decode, encodeCursor as encode, encodePublishedCursor, INITIAL_SYNC_CURSOR, openPublishedPosition, type PublishedCursorState } from '../services/sync-cursor.js';

describe('sync cursor codec', () => {
  it('round-trips a valid cursor', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const at = new Date('2026-09-14T10:00:00.000Z');
    const cur = encode(id, at.toISOString());
    const back = decode(cur);
    expect(back?.eventId).toBe(id);
    expect(back?.occurredAt).toBe(at.toISOString());
  });

  it('preserves six fractional digits and accepts the initial cursor', () => {
    const at = '2026-09-14T10:00:00.456789Z';
    expect(decode(encode('11111111-1111-4111-8111-111111111111', at))?.occurredAt).toBe(at);
    expect(decode(INITIAL_SYNC_CURSOR)?.eventId).toBe('00000000-0000-0000-0000-000000000000');
  });

  it('rejects noncanonical and impossible UTC timestamps without truncating valid precision', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    for (const at of ['2026-02-30T00:00:00.000Z', '2026-01-01T24:00:00.000Z', '1', '0000-01-01T00:00:00.000Z']) {
      expect(decode(encode(id, at))).toBeNull();
    }
    const leapDay = '2028-02-29T00:00:00.123456Z';
    expect(decode(encode(id, leapDay))?.occurredAt).toBe(leapDay);
  });

  it('rejects an invalid event id', () => {
    expect(decode(encode('not-a-uuid', new Date().toISOString()))).toBeNull();
  });

  it('rejects garbage', () => {
    expect(decode('not-base64')).toBeNull();
    expect(decode(undefined)).toBeNull();
    expect(decode('')).toBeNull();
  });

  it('produces URL-safe base64', () => {
    const cur = encode(
      '11111111-1111-4111-8111-111111111111',
      new Date().toISOString(),
    );
    expect(cur).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});

describe('opaque authenticated publication cursors', () => {
  const owner = {
    accountId: 'account-fixture', actorId: 'actor-fixture', graphId: 'graph-fixture', epoch: 'epoch-fixture',
  };
  const secret = 'synthetic-sync-cursor-test-secret-000001';
  const event = {
    eventId: '11111111-1111-4111-8111-111111111111', occurredAt: '2026-09-14T10:00:00.456789Z',
  };

  it('preserves exact bigint positions above JS number precision and deterministic caller-owned retries', () => {
    const position = 9007199254740993n;
    const raw = encodePublishedCursor(event, position, owner, secret);
    expect(raw).toBe(encodePublishedCursor(event, position, owner, secret));
    expect(raw).toMatch(/^[A-Za-z0-9_-]+$/);
    const cursor = decode(raw) as PublishedCursorState;
    expect(cursor).toMatchObject({ ...event, version: 2 });
    expect(openPublishedPosition(cursor, owner, secret)).toBe(position);
    const wire = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    // The old opaque cursor shape is still present; the added field is a
    // fixed-size ciphertext, not a readable global position/account/epoch.
    expect(Object.keys(wire).sort()).toEqual(['eventId', 'occurredAt', 'publication', 'version']);
    expect(wire.publication).toHaveLength(48);
    expect(JSON.stringify(wire)).not.toContain(position.toString());
    expect(JSON.stringify(wire)).not.toContain(owner.accountId);
    expect(encodePublishedCursor(event, position + 1n, owner, secret)).not.toBe(raw);
    expect(openPublishedPosition(decode(encodePublishedCursor(event, (1n << 63n) - 1n, owner, secret)) as PublishedCursorState,
      owner, secret)).toBe((1n << 63n) - 1n);
  });

  it('rejects another account, actor, graph, database, secret or altered authenticated metadata', () => {
    const cursor = decode(encodePublishedCursor(event, 99n, owner, secret)) as PublishedCursorState;
    for (const key of ['accountId', 'actorId', 'graphId', 'epoch'] as const) {
      expect(openPublishedPosition(cursor, { ...owner, [key]: 'different' }, secret)).toBeNull();
    }
    expect(openPublishedPosition(cursor, owner, secret + '-rotated')).toBeNull();
    expect(openPublishedPosition({ ...cursor, occurredAt: '2026-09-14T10:00:00.456790Z' }, owner, secret)).toBeNull();
    expect(openPublishedPosition({ ...cursor, eventId: '22222222-2222-4222-8222-222222222222' }, owner, secret)).toBeNull();
    const bytes = Buffer.from(cursor.publication, 'base64url');
    for (const index of [0, 12, 20, 35]) {
      const damaged = Buffer.from(bytes);
      damaged[index] = damaged[index]! ^ 1;
      expect(openPublishedPosition({ ...cursor, publication: damaged.toString('base64url') }, owner, secret)).toBeNull();
    }
    expect(() => encodePublishedCursor(event, 0n, owner, secret)).toThrow();
    expect(() => encodePublishedCursor(event, 1n << 63n, owner, secret)).toThrow();
  });

  it('does not reinterpret malformed or future-version tokens as an old time cursor', () => {
    const cursor = decode(encodePublishedCursor(event, 99n, owner, secret)) as PublishedCursorState;
    const wire = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    expect(decode(wire({ ...cursor, version: 3 }))).toBeNull();
    expect(decode(wire({ ...event, version: 2 }))).toBeNull();
    expect(decode(wire({ ...event, publication: cursor.publication }))).toBeNull();
    expect(decode(wire({ ...cursor, publication: 'invalid' }))).toBeNull();
    expect(decode(encode(event.eventId, event.occurredAt) + '=')).toBeNull();
    expect(decode(encode(event.eventId, event.occurredAt))).toMatchObject({ ...event, version: 1 });
  });
});

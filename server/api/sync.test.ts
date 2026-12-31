import { describe, expect, it } from 'vitest';

import { decodeCursor as decode, encodeCursor as encode, INITIAL_SYNC_CURSOR } from '../services/sync-cursor.js';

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

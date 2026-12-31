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

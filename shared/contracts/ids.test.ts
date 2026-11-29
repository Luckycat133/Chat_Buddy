import { afterEach, describe, expect, it, vi } from 'vitest';
import { asId, newId } from './ids.js';

afterEach(() => vi.unstubAllGlobals());

describe('opaque ID generation', () => {
  it('generates UUIDs using the runtime crypto provider', () => {
    const first = newId<'AccountId'>();
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(newId<'AccountId'>()).not.toBe(first);
  });

  it.each([undefined, {}])('rejects missing secure UUID generation instead of minting weak IDs', (crypto) => {
    vi.stubGlobal('crypto', crypto);
    expect(() => newId<'SessionId'>()).toThrow('Web Crypto randomUUID is required');
  });

  it('preserves stored identifiers without regenerating them', () => {
    vi.stubGlobal('crypto', undefined);
    expect(asId<'AccountId'>('legacy-imported-id')).toBe('legacy-imported-id');
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetMagicLinksForTests,
  consumeMagicLink,
  issueMagicLink,
} from './magic-link.js';
import { resetServerEnvForTests } from '../config.js';

describe('server/auth/magic-link', () => {
  beforeEach(() => {
    __resetMagicLinksForTests();
    resetServerEnvForTests();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-21T00:00:00.000Z'));
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('DATABASE_URL', 'postgres://localhost:5432/chat_buddy_test');
    vi.stubEnv(
      'SESSION_SIGNING_KEY',
      '0123456789abcdef0123456789abcdef0123456789abcdef',
    );
    vi.stubEnv('PUBLIC_WEB_URL', 'https://app.example.com///');
  });

  afterEach(() => {
    __resetMagicLinksForTests();
    resetServerEnvForTests();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('fails closed in production when issuing a magic link', () => {
    vi.stubEnv('NODE_ENV', 'production');
    resetServerEnvForTests();

    expect(() => issueMagicLink('user@example.com')).toThrow(
      'Magic-link delivery is not configured for production',
    );
  });

  it('issues a single-use magic link with normalized base URL and consumes it once', () => {
    const issued = issueMagicLink('alice@example.com');
    expect(issued.token).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(issued.link).toBe(
      `https://app.example.com/auth/magic?token=${encodeURIComponent(issued.token)}`,
    );
    expect(issued.expiresAt).toBe(Date.now() + 15 * 60 * 1000);

    expect(consumeMagicLink(issued.token)).toEqual({ email: 'alice@example.com' });
    expect(consumeMagicLink(issued.token)).toBeNull();
  });

  it('expires nonces after the 15-minute TTL', () => {
    const issued = issueMagicLink('ttl@example.com');

    vi.advanceTimersByTime(15 * 60 * 1000);
    expect(consumeMagicLink(issued.token)).toBeNull();
  });

  it('evicts oldest nonces when exceeding MAX_NONCES (10000)', () => {
    const total = 10_005;
    const issuedTokens: string[] = [];

    for (let i = 0; i < total; i += 1) {
      const { token } = issueMagicLink(`user-${i}@example.com`);
      issuedTokens.push(token);
    }

    for (let i = 0; i < 5; i += 1) {
      const evictedToken = issuedTokens[i];
      expect(evictedToken).toBeDefined();
      expect(consumeMagicLink(evictedToken!)).toBeNull();
    }

    const latestToken = issuedTokens.at(-1);
    expect(latestToken).toBeDefined();
    expect(consumeMagicLink(latestToken!)).toEqual({
      email: `user-${total - 1}@example.com`,
    });
    expect(consumeMagicLink(latestToken!)).toBeNull();
  });
});

/**
 * Magic-link sender stub per WEB_IMPLEMENTATION §4.3.
 *
 * Production wiring would call SendGrid / SES / Postmark; demo returns
 * the link in-band. The link is single-use, short-lived, and carries a
 * token that maps to a server-side nonce.
 */
import { randomBytes } from 'node:crypto';
import { isProduction, serverEnv } from '../config.js';

const TTL_SEC = 15 * 60;
const MAX_NONCES = 10_000;
const nonces = new Map<string, { email: string; expiresAt: number }>();

function pruneExpiredNonces(now = Date.now()): void {
  for (const [k, v] of nonces) {
    if (v.expiresAt <= now) nonces.delete(k);
  }
  if (nonces.size > MAX_NONCES) {
    const overflow = nonces.size - MAX_NONCES;
    const entriesByExpiry = Array.from(nonces.entries()).sort(
      (a, b) => a[1].expiresAt - b[1].expiresAt,
    );
    for (let i = 0; i < overflow && i < entriesByExpiry.length; i += 1) {
      nonces.delete(entriesByExpiry[i]![0]);
    }
  }
}

export function issueMagicLink(email: string): {
  token: string;
  link: string;
  expiresAt: number;
} {
  if (isProduction()) {
    throw new Error('Magic-link delivery is not configured for production');
  }
  const now = Date.now();
  pruneExpiredNonces(now);
  const token = randomBytes(24).toString('base64url');
  const expiresAt = now + TTL_SEC * 1000;
  nonces.set(token, { email, expiresAt });
  const base = serverEnv().PUBLIC_WEB_URL.replace(/\/+$/, '');
  const link = `${base}/auth/magic?token=${encodeURIComponent(token)}`;
  return { token, link, expiresAt };
}

export function consumeMagicLink(
  token: string,
): { email: string } | null {
  const now = Date.now();
  pruneExpiredNonces(now);
  const entry = nonces.get(token);
  if (!entry) return null;
  nonces.delete(token);
  if (entry.expiresAt <= now) return null;
  return { email: entry.email };
}

// Exposed for tests that need to clear state.
export function __resetMagicLinksForTests(): void {
  nonces.clear();
}
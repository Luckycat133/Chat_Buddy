import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { eq, and, gt, isNull, sql } from 'drizzle-orm';
import type { Database } from '../../db/index.js';
import { accounts, actors, devices, sessions } from '../../db/schema.js';
import { ApiError, ApiErrorCodes } from '../errors.js';
import { serverEnv } from '../config.js';
import { newId } from '../../shared/contracts/ids.js';
import { cancelAccountProactive } from '../services/proactive-control.js';
import { revokeOrdinaryAccountReplies } from '../services/reply-turn-registry.js';

/**
 * Session tokens follow WEB_IMPLEMENTATION §14:
 * - Short-lived signed access token with an independent random secret.
 * - Single-use rotating refresh token, stored only as a SHA-256 hash.
 *
 * The stable session row represents a logical device sign-in, not a
 * particular generation of either credential.
 */

const ACCESS_TTL_SEC = 15 * 60;
const REFRESH_BYTES = 48;

export interface IssuedTokens {
  accessToken: string;
  accessExpiresAt: Date;
  refreshToken: string;
  refreshExpiresAt: Date;
}

export interface AuthenticatedSession {
  accountId: string;
  accessExpiresAt: Date;
  sessionId: string;
}

export async function issueTokens(
  db: Database,
  accountId: string,
  userAgent = 'Unknown',
): Promise<IssuedTokens> {
  return db.transaction(async (tx) => {
    await lockActiveAccount(tx, accountId);
    return insertSession(tx, accountId, userAgent);
  });
}

async function lockAccount(db: Pick<Database, 'select'>, accountId: string, mode: 'share' | 'update' = 'update') {
  const [account] = await db
    .select({ status: accounts.status, deletedAt: accounts.deletedAt })
    .from(accounts)
    .where(eq(accounts.id, accountId))
    .for(mode);
  return account;
}

async function lockActiveAccount(db: Pick<Database, 'select'>, accountId: string, mode: 'share' | 'update' = 'update'): Promise<void> {
  const account = await lockAccount(db, accountId, mode);
  if (account?.status !== 'active') {
    throw new ApiError(ApiErrorCodes.Unauthorized, 'Account unavailable');
  }
}

/** The same eligibility rule is used at sign-in and on every authenticated request. */
export async function findActiveHumanActor(db: Pick<Database, 'select'>, accountId: string) {
  const [actor] = await db.select({ id: actors.id, socialGraphId: actors.socialGraphId })
    .from(actors)
    .where(and(eq(actors.accountId, accountId), eq(actors.type, 'human'), eq(actors.status, 'active')))
    .limit(1);
  return actor;
}

export async function issueTokensForHumanActor(
  db: Database,
  accountId: string,
  userAgent: string,
): Promise<IssuedTokens & { actorId: string }> {
  return db.transaction(async tx => {
    await lockActiveAccount(tx, accountId);
    const actor = await findActiveHumanActor(tx, accountId);
    if (!actor) throw new ApiError(ApiErrorCodes.Forbidden, 'No active human actor bound to account');
    return { ...await insertSession(tx, accountId, userAgent), actorId: actor.id };
  });
}

function mintTokens(accountId: string, now: Date): IssuedTokens {
  const rawAccess = randomBytes(32).toString('base64url');
  const refreshToken = randomBytes(REFRESH_BYTES).toString('base64url');
  const accessExpiresAt = new Date(now.getTime() + ACCESS_TTL_SEC * 1000);
  const refreshExpiresAt = new Date(now.getTime() + serverEnv().SESSION_TTL_SEC * 1000);
  return {
    accessToken: signAccessToken(rawAccess, accountId, accessExpiresAt),
    accessExpiresAt, refreshToken, refreshExpiresAt,
  };
}

function credentialFields(tokens: IssuedTokens) {
  return {
    refreshTokenHash: hashOpaqueToken(tokens.refreshToken),
    accessTokenHash: hashOpaqueToken(tokens.accessToken),
    expiresAt: tokens.refreshExpiresAt,
  };
}

async function insertSession(
  db: Pick<Database, 'insert'>,
  accountId: string,
  userAgent: string,
): Promise<IssuedTokens> {
  const now = new Date();
  const tokens = mintTokens(accountId, now);
  await db.insert(sessions).values({
    id: newId<string>(),
    accountId,
    ...credentialFields(tokens),
    userAgent: userAgent.trim().slice(0, 512) || 'Unknown',
    lastSeenAt: now,
  });
  return tokens;
}

export async function refreshSession(
  db: Database,
  presented: string,
): Promise<IssuedTokens & { accountId: string }> {
  return rotateRefresh(db, presented);
}

export async function rotateRefresh(
  db: Database,
  presented: string,
): Promise<IssuedTokens & { accountId: string }> {
  const presentedHash = hashOpaqueToken(presented);

  const [existing] = await db
    .select({ id: sessions.id, accountId: sessions.accountId })
    .from(sessions)
    .where(
      and(
        eq(sessions.refreshTokenHash, presentedHash),
        gt(sessions.expiresAt, new Date()),
        isNull(sessions.revokedAt),
      ),
    )
    .limit(1);
  if (!existing) {
    throw new ApiError(ApiErrorCodes.Unauthorized, 'Refresh token rejected');
  }

  return db.transaction(async (tx) => {
    // Issuance, rotation, logout and deletion all acquire the account
    // lock before touching session rows. A device ID survives rotation.
    await lockActiveAccount(tx, existing.accountId);
    const exact = and(
      eq(sessions.id, existing.id),
      eq(sessions.accountId, existing.accountId),
      eq(sessions.refreshTokenHash, presentedHash),
      isNull(sessions.revokedAt),
    );
    const [locked] = await tx.select({ expiresAt: sessions.expiresAt })
      .from(sessions).where(exact).for('update');
    const now = new Date();
    if (!locked || locked.expiresAt <= now) {
      throw new ApiError(ApiErrorCodes.Unauthorized, 'Refresh token rejected');
    }
    const tokens = mintTokens(existing.accountId, now);
    const [rotated] = await tx.update(sessions)
      .set({
        ...credentialFields(tokens),
        lastSeenAt: sql`greatest(${sessions.lastSeenAt}, clock_timestamp())`,
      })
      .where(and(exact, gt(sessions.expiresAt, now)))
      .returning({ id: sessions.id });
    if (!rotated) throw new ApiError(ApiErrorCodes.Unauthorized, 'Refresh token rejected');

    return { ...tokens, accountId: existing.accountId };
  });
}

export async function requestAccountDeletion(db: Database, token: string): Promise<Date> {
  const decoded = verifyAccessToken(token);
  if (!decoded) {
    throw new ApiError(ApiErrorCodes.Unauthorized, 'Invalid access token');
  }
  const { accountId, expiresAt } = decoded;
  const startedAt = await db.transaction(async (tx) => {
    const account = await lockAccount(tx, accountId);
    const pendingAt = account?.status === 'deleting' ? account.deletedAt : null;
    const tokenHash = pendingAt
      ? deletionReceiptHash(token, accountId, pendingAt)
      : hashOpaqueToken(token);
    const [session] = await tx
      .select({ id: sessions.id, revokedAt: sessions.revokedAt, expiresAt: sessions.expiresAt })
      .from(sessions)
      .where(and(
        eq(sessions.accountId, accountId),
        eq(sessions.accessTokenHash, tokenHash),
      ))
      .for('update');
    const now = new Date();
    if (session && session.expiresAt > now && expiresAt > now) {
      if (pendingAt && session.revokedAt?.getTime() === pendingAt.getTime()) {
        return pendingAt;
      }
      if (!session.revokedAt && account?.status === 'active') {
        await tx
          .update(accounts)
          .set({ status: 'deleting', deletedAt: now })
          .where(eq(accounts.id, accountId));
        await tx
          .update(sessions)
          .set({ revokedAt: now })
          .where(and(eq(sessions.accountId, accountId), isNull(sessions.revokedAt)));
        // Replace the initiator's revoked access hash with a receipt-only hash.
        await tx
          .update(sessions)
          .set({ accessTokenHash: deletionReceiptHash(token, accountId, now) })
          .where(eq(sessions.id, session.id));
        await tx
          .update(devices)
          .set({ notificationPermission: 'denied', pushTokenEncrypted: null })
          .where(eq(devices.accountId, accountId));
        await cancelAccountProactive(tx, accountId);
        return now;
      }
    }
    throw new ApiError(ApiErrorCodes.Unauthorized, 'Account or session unavailable');
  });
  revokeOrdinaryAccountReplies(db, accountId);
  return startedAt;
}

interface RevocationCaller {
  sessionId: string;
  accessToken: string;
}

export async function revokeSession(
  db: Database,
  accountId: string,
  sessionId?: string,
  caller?: RevocationCaller,
): Promise<void> {
  await db.transaction(async tx => {
    const account = await lockAccount(tx, accountId);
    if (caller) {
      // Revalidate the initiator under the same lock as the mutation. An
      // already admitted request cannot use a subsequently rotated bearer.
      const decoded = verifyAccessToken(caller.accessToken);
      if (account?.status !== 'active' || decoded?.accountId !== accountId) {
        throw new ApiError(ApiErrorCodes.Unauthorized, 'Account or session unavailable');
      }
      const [active] = await tx.select({ expiresAt: sessions.expiresAt }).from(sessions)
        .where(and(
          eq(sessions.id, caller.sessionId),
          eq(sessions.accountId, accountId),
          eq(sessions.accessTokenHash, hashOpaqueToken(caller.accessToken)),
          isNull(sessions.revokedAt),
          gt(sessions.expiresAt, new Date()),
        )).for('update');
      const now = new Date();
      if (!active || active.expiresAt <= now || decoded.expiresAt <= now) {
        throw new ApiError(ApiErrorCodes.Unauthorized, 'Account or session unavailable');
      }
    }

    if (sessionId && caller) {
      const [owned] = await tx.select({ id: sessions.id }).from(sessions)
        .where(and(eq(sessions.accountId, accountId), eq(sessions.id, sessionId))).limit(1);
      if (!owned) throw new ApiError(ApiErrorCodes.NotFound, 'Session not found');
      // The DB returns canonical UUIDs; a different textual spelling is
      // not a different logical device.
      if (owned.id === caller.sessionId) {
        throw new ApiError(ApiErrorCodes.Conflict, 'Cannot revoke the current session');
      }
    }
    await tx.update(sessions)
      .set({ revokedAt: new Date() })
      .where(and(
        eq(sessions.accountId, accountId),
        sessionId ? eq(sessions.id, sessionId) : undefined,
        isNull(sessions.revokedAt),
      ));
  });
}

export async function authenticateAccessToken(
  db: Database,
  token: string,
): Promise<AuthenticatedSession> {
  const decoded = verifyAccessToken(token);
  if (!decoded) throw new ApiError(ApiErrorCodes.Unauthorized, 'Invalid access token');

  return db.transaction(async tx => {
    // Shared account locks permit other sessions to authenticate concurrently
    // while consistently ordering authentication against account mutation.
    await lockActiveAccount(tx, decoded.accountId, 'share');
    const exact = and(
      eq(sessions.accountId, decoded.accountId),
      eq(sessions.accessTokenHash, hashOpaqueToken(token)),
      isNull(sessions.revokedAt),
    );
    const [locked] = await tx.select({ id: sessions.id, expiresAt: sessions.expiresAt })
      .from(sessions).where(exact).for('update');
    // Recheck expiry after lock acquisition, not before potentially waiting.
    const now = new Date();
    if (!locked || locked.expiresAt <= now || decoded.expiresAt <= now) {
      throw new ApiError(ApiErrorCodes.Unauthorized, 'Access token rejected or session expired');
    }
    const [session] = await tx.update(sessions)
      .set({ lastSeenAt: sql`greatest(${sessions.lastSeenAt}, clock_timestamp())` })
      .where(and(exact, eq(sessions.id, locked.id), gt(sessions.expiresAt, now)))
      .returning({ id: sessions.id, accountId: sessions.accountId });
    if (!session) throw new ApiError(ApiErrorCodes.Unauthorized, 'Access token rejected or session expired');
    return {
      accountId: session.accountId, accessExpiresAt: decoded.expiresAt, sessionId: session.id,
    };
  });
}

interface SignedAccess {
  accountId: string;
  expiresAt: Date;
}

function hashOpaqueToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function deletionReceiptHash(token: string, accountId: string, startedAt: Date): string {
  return hashOpaqueToken(`account-deletion-receipt\0${accountId}\0${startedAt.toISOString()}\0${token}`);
}

function signAccessToken(
  rawToken: string,
  accountId: string,
  expiresAt: Date,
): string {
  const payload = `${accountId}.${expiresAt.getTime()}.${rawToken}`;
  const sig = createHmac('sha256', serverEnv().SESSION_SIGNING_KEY)
    .update(payload)
    .digest('base64url');
  return `${Buffer.from(payload).toString('base64url')}.${sig}`;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-7][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

function verifyAccessToken(token: string): SignedAccess | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  if (!body || !sig) return null;
  let decoded: string;
  try {
    decoded = Buffer.from(body, 'base64url').toString('utf8');
  } catch {
    return null;
  }
  const segments = decoded.split('.');
  if (segments.length !== 3) return null;
  const [accountId, expiresRaw, rawToken] = segments;
  if (!accountId || !expiresRaw || !rawToken) return null;
  if (!isUuid(accountId)) return null;
  const expiresAt = new Date(Number(expiresRaw));
  if (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= Date.now()) {
    return null;
  }
  const expected = createHmac('sha256', serverEnv().SESSION_SIGNING_KEY)
    .update(`${accountId}.${expiresRaw}.${rawToken}`)
    .digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return null;
  if (!timingSafeEqual(a, b)) return null;
  return { accountId, expiresAt };
}

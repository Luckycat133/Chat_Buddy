import type { FastifyReply, FastifyRequest } from 'fastify';
import { and, eq } from 'drizzle-orm';
import type { Database } from '../../db/index.js';
import { accounts, actors } from '../../db/schema.js';
import { ApiError, ApiErrorCodes } from '../errors.js';
import { authenticateAccessToken } from './session.js';

/**
 * Authentication hook. Populates request.requestContext with the
 * derived account and primary human actor. Per WEB_IMPLEMENTATION §4.3,
 * the API derives `account_id` and `human_actor_id`; clients cannot
 * choose them.
 *
 * Routes that allow anonymous access call `optionalAuthenticate`.
 */
export async function requireAuth(
  request: FastifyRequest,
  _reply: FastifyReply,
): Promise<void> {
  await authenticate(request, true);
}

export async function optionalAuthenticate(
  request: FastifyRequest,
  _reply: FastifyReply,
): Promise<void> {
  await authenticate(request, false);
}

async function authenticate(
  request: FastifyRequest,
  required: boolean,
): Promise<void> {
  const token = required ? requireBearerToken(request) : readBearerToken(request);
  if (!token) return;
  const db = request.server.db as Database;
  const session = await authenticateAccessToken(db, token);

  // Derive the primary human actor owned by this account.
  const [account] = await db
    .select()
    .from(accounts)
    .where(eq(accounts.id, session.accountId))
    .limit(1);
  if (!account || account.status !== 'active') {
    throw new ApiError(ApiErrorCodes.Unauthorized, 'Account unavailable');
  }
  // Development sign-in is human-only. Existing participant sessions may
  // also represent an account-owned character backed by a template.
  // Never infer an identity for ambiguous or incomplete account bindings.
  const bound = await db.select({
    id: actors.id, socialGraphId: actors.socialGraphId,
    type: actors.type, templateId: actors.templateId,
  }).from(actors)
    .where(and(eq(actors.accountId, account.id), eq(actors.status, 'active')))
    .limit(2);
  const candidate = bound.length === 1 ? bound[0] : undefined;
  const actor = candidate && (candidate.type === 'human'
    || (candidate.type === 'character' && candidate.templateId != null))
    ? candidate : undefined;
  request.requestContext.accountId = account.id;
  request.requestContext.sessionId = session.sessionId;
  request.requestContext.actorId = actor?.id ?? null;
  request.requestContext.socialGraphId = actor?.socialGraphId ?? null;
}

export function requireActorId(request: FastifyRequest): string {
  const actorId = request.requestContext.actorId;
  if (!actorId) {
    throw new ApiError(ApiErrorCodes.Forbidden, 'No actor bound to session');
  }
  return actorId;
}

export function requireBearerToken(request: FastifyRequest): string {
  const token = readBearerToken(request);
  if (!token) {
    throw new ApiError(
      ApiErrorCodes.Unauthorized,
      token === null ? 'Missing bearer token' : 'Empty bearer token',
    );
  }
  return token;
}

function readBearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  return header?.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : null;
}

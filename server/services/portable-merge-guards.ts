import { createHmac, timingSafeEqual } from 'node:crypto';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import {
  accountPortableMergeQuotas,
  actors,
  conversationMembers,
  conversations,
} from '../../db/schema.js';
import type { PortableBackup } from '../../shared/contracts/portable-backup.js';
import { serverEnv } from '../config.js';
import { ApiError, ApiErrorCodes } from '../errors.js';
import {
  conversationAdvisoryKey,
  type ConversationWriteTransaction,
} from './conversation-writes.js';
import { digest } from './portable-merge-proof.js';

export const PORTABLE_MERGE_PREVIEW_TTL_MS = 5 * 60 * 1000;
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const STRICT_LOWER_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface PortableArchiveScope {
  accountId: string;
  actorId: string;
  socialGraphId: string;
}

export interface PrivateConversationMemberRow {
  conversationId: string;
  actorId: string;
  memberStatus: string;
  type: string;
  actorStatus: string;
  accountId: string | null;
  graphId: string;
}

type Attachment = NonNullable<PortableBackup['attachments']>[number];
type StoredConversation = typeof conversations.$inferSelect;

export function compareBigIntStrings(left: string, right: string): number {
  const a = BigInt(left);
  const b = BigInt(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

export function stalePortableMergePreview(): never {
  throw new ApiError(ApiErrorCodes.Conflict, 'Merge preview expired or changed. Preview again.');
}

export function forbiddenPortableArchive(): never {
  throw new ApiError(
    ApiErrorCodes.Forbidden,
    'The private archive does not belong to this account actor.',
  );
}

export function issuePortableMergePreviewToken(
  scope: PortableArchiveScope,
  fingerprint: string,
  deadline = Date.now() + PORTABLE_MERGE_PREVIEW_TTL_MS,
): string {
  const key = createHmac('sha256', serverEnv().SESSION_SIGNING_KEY)
    .update('chat-buddy:private-merge:v1')
    .digest();
  const signature = createHmac('sha256', key)
    .update(JSON.stringify([scope, fingerprint, deadline]))
    .digest('hex');
  return `${deadline}.${signature}`;
}

export function readPortableMergeTokenDeadline(token: string, now = Date.now()): number {
  if (!/^\d{13}\.[0-9a-f]{64}$/.test(token)) stalePortableMergePreview();
  const deadline = Number(token.split('.')[0]);
  if (deadline < now || deadline > now + PORTABLE_MERGE_PREVIEW_TTL_MS) {
    stalePortableMergePreview();
  }
  return deadline;
}

export function verifyPortableMergePreviewToken(
  token: string,
  scope: PortableArchiveScope,
  fingerprint: string,
  now = Date.now(),
): void {
  const deadline = readPortableMergeTokenDeadline(token, now);
  const expected = issuePortableMergePreviewToken(scope, fingerprint, deadline);
  if (!timingSafeEqual(Buffer.from(token), Buffer.from(expected))) {
    stalePortableMergePreview();
  }
}

/**
 * Keep client-selected IDs from probing/reserving global message primary keys.
 * The source identity stays stable within this private account/conversation.
 */
export function scopedMessageId(
  scope: PortableArchiveScope,
  conversationId: string,
  sourceId: string,
): string {
  const key = digest([
    'chat-buddy-portable-merge-v1',
    scope.accountId,
    scope.actorId,
    conversationId,
    sourceId,
  ]);
  return `${key.slice(0, 8)}-${key.slice(8, 12)}-8${key.slice(13, 16)}-a${key.slice(17, 20)}-${key.slice(20, 32)}`;
}

export function scopedAttachmentId(
  scope: PortableArchiveScope,
  conversationId: string,
  sourceId: string,
): string {
  return `backup:${digest(['chat-buddy-portable-attachment-v1', scope.accountId, scope.actorId, conversationId, sourceId])}`;
}

export function isSafePortableAttachment(attachment: Attachment): boolean {
  if (!attachment.contentBase64) return attachment.byteLength === 0;
  const prefix = Buffer.from(attachment.contentBase64.slice(0, 12), 'base64');
  return (
    (attachment.mimeType === 'image/png' &&
      prefix.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') ||
    (attachment.mimeType === 'image/jpeg' &&
      prefix.subarray(0, 3).toString('hex') === 'ffd8ff')
  );
}

/**
 * Shared private-direct membership check used by both deleted-archive upload
 * verification and private merge/rebuild eligibility: every member must be
 * active in the caller's social graph, with only the bound human actor and
 * accountless characters.
 */
export function hasPrivateDirectMembers(
  memberships: readonly PrivateConversationMemberRow[],
  scope: PortableArchiveScope,
): boolean {
  return (
    memberships.some((m) => m.actorId === scope.actorId) &&
    memberships.every(
      (m) =>
        m.memberStatus === 'active' &&
        m.actorStatus === 'active' &&
        m.graphId === scope.socialGraphId &&
        (m.actorId === scope.actorId
          ? m.type === 'human' && m.accountId === scope.accountId
          : m.type === 'character' && !m.accountId),
    )
  );
}

export function isEligiblePrivateDirectConversation(
  thread: { id: string; type: string },
  live: StoredConversation | undefined,
  memberships: readonly PrivateConversationMemberRow[],
  scope: PortableArchiveScope,
  allowDeleted: boolean,
): live is StoredConversation {
  return Boolean(
    STRICT_LOWER_UUID_PATTERN.test(thread.id) &&
      thread.type === 'direct' &&
      live &&
      live.socialGraphId === scope.socialGraphId &&
      live.type === 'direct' &&
      (live.status === 'active' || (allowDeleted && live.status === 'deleted')) &&
      live.createdByActorId === scope.actorId &&
      hasPrivateDirectMembers(memberships, scope),
  );
}

/**
 * Acquire deterministic numeric advisory locks (matching live writers) followed
 * by deterministically ordered row locks on owned candidate conversations and
 * their member/actor rows inside the caller's existing transaction.
 */
export async function lockPrivateMergeConversations(
  tx: ConversationWriteTransaction,
  scope: PortableArchiveScope,
  candidateIds: readonly string[],
  allowDeleted: boolean,
): Promise<{
  conversationsById: Map<string, StoredConversation>;
  members: PrivateConversationMemberRow[];
}> {
  const owners = candidateIds.length
    ? await tx
        .select({ id: conversations.id })
        .from(conversations)
        .where(
          and(
            inArray(conversations.id, [...candidateIds]),
            eq(conversations.socialGraphId, scope.socialGraphId),
            eq(conversations.createdByActorId, scope.actorId),
            eq(conversations.type, 'direct'),
            inArray(conversations.status, allowDeleted ? ['active', 'deleted'] : ['active']),
          ),
        )
        .orderBy(asc(conversations.id))
    : [];
  const ownIds = owners.map((row) => row.id);
  const lockKeys = [...new Set(ownIds.map(conversationAdvisoryKey))].sort(compareBigIntStrings);
  for (const key of lockKeys) {
    await tx.execute(sql`select pg_advisory_xact_lock(${key}::bigint)`);
  }
  const present = ownIds.length
    ? await tx
        .select()
        .from(conversations)
        .where(inArray(conversations.id, ownIds))
        .orderBy(asc(conversations.id))
        .for('update')
    : [];
  const members = ownIds.length
    ? await tx
        .select({
          conversationId: conversationMembers.conversationId,
          actorId: conversationMembers.actorId,
          memberStatus: conversationMembers.status,
          type: actors.type,
          actorStatus: actors.status,
          accountId: actors.accountId,
          graphId: actors.socialGraphId,
        })
        .from(conversationMembers)
        .innerJoin(actors, eq(conversationMembers.actorId, actors.id))
        .where(inArray(conversationMembers.conversationId, ownIds))
        .orderBy(asc(conversationMembers.conversationId), asc(conversationMembers.actorId))
        .for('update')
    : [];
  return {
    conversationsById: new Map(present.map((row) => [row.id, row])),
    members,
  };
}

export const portableMergeQuota = {
  windowMs: 24 * 60 * 60 * 1000,
  windowCommits: 12,
  windowRows: 5_000,
  windowBytes: 16 * 1024 * 1024,
  lifetimeRows: 50_000,
  lifetimeBytes: 128 * 1024 * 1024,
} as const;

/**
 * Call under the existing FOR UPDATE account lock. The quota and all new
 * messages commit/roll back together; archive replacement never resets it.
 */
export async function chargePortableMerge(
  tx: ConversationWriteTransaction,
  accountId: string,
  rows: number,
  bytes: number,
): Promise<void> {
  const [current] = await tx
    .select()
    .from(accountPortableMergeQuotas)
    .where(eq(accountPortableMergeQuotas.accountId, accountId));
  const now = new Date();
  const sameWindow =
    current && now.getTime() - current.windowStartedAt.getTime() < portableMergeQuota.windowMs;
  const next = {
    lifetimeRows: (current?.lifetimeRows ?? 0) + rows,
    lifetimeBytes: (current?.lifetimeBytes ?? 0) + bytes,
    windowStartedAt: sameWindow ? current.windowStartedAt : now,
    windowRows: (sameWindow ? current.windowRows : 0) + rows,
    windowBytes: (sameWindow ? current.windowBytes : 0) + bytes,
    windowCommits: (sameWindow ? current.windowCommits : 0) + 1,
  };
  if (
    next.lifetimeRows > portableMergeQuota.lifetimeRows ||
    next.lifetimeBytes > portableMergeQuota.lifetimeBytes
  ) {
    throw new ApiError(
      ApiErrorCodes.RateLimited,
      'The cumulative private archive merge limit was reached.',
    );
  }
  if (
    next.windowRows > portableMergeQuota.windowRows ||
    next.windowBytes > portableMergeQuota.windowBytes ||
    next.windowCommits > portableMergeQuota.windowCommits
  ) {
    throw new ApiError(
      ApiErrorCodes.RateLimited,
      'The daily private archive merge limit was reached.',
    );
  }
  await tx
    .insert(accountPortableMergeQuotas)
    .values({ accountId, ...next })
    .onConflictDoUpdate({ target: accountPortableMergeQuotas.accountId, set: next });
}

import { and, asc, eq, gt, inArray, isNull, ne, or } from 'drizzle-orm';
import type { Database } from '../../db/index.js';
import {
  accounts,
  actors,
  conversations,
  conversationMembers,
  messages,
} from '../../db/schema.js';
import {
  MAX_PORTABLE_BACKUP_BYTES,
  type PortableBackup,
} from '../../shared/contracts/portable-backup.js';
import { ApiError, ApiErrorCodes } from '../errors.js';
import type { ConversationWriteTransaction } from './conversation-writes.js';
import {
  invalidPortableBackup,
  validatePortableBackup,
} from './portable-backup-validator.js';
import { portableMessagePayload } from './portable-message.js';
import { groupMessageHistoryVisible, replyTarget, visibleReplyTarget } from './message-history.js';
import {
  hasPrivateDirectMembers,
  UUID_PATTERN,
  type PortableArchiveScope,
} from './portable-merge-guards.js';

type CloudArchiveConversations = NonNullable<PortableBackup['cloudAccount']>['conversations'];

const ATTACHMENTS_FIELD_OVERHEAD_BYTES = Buffer.byteLength(',"attachments":[]');

/**
 * Exact incremental UTF-8 wire-byte accumulator for streamed PortableBackup
 * JSON arrays across keyset database pages. Empty arrays in `initialPayload`
 * already account for `[]`, so only subsequent elements add a 1-byte comma.
 */
export function createPortableWireByteCounter(
  initialPayload: unknown,
  maxBytes: number = MAX_PORTABLE_BACKUP_BYTES,
) {
  let totalBytes = Buffer.byteLength(JSON.stringify(initialPayload));
  if (totalBytes > maxBytes) invalidPortableBackup();
  let attachmentsFieldAdded = false;

  return {
    get totalBytes() {
      return totalBytes;
    },
    addArrayElement(row: unknown, previousItems: number): void {
      totalBytes += Buffer.byteLength(JSON.stringify(row)) + (previousItems > 0 ? 1 : 0);
      if (totalBytes > maxBytes) invalidPortableBackup();
    },
    addUniqueAttachment(row: unknown, previousAttachments: number): void {
      if (!attachmentsFieldAdded && previousAttachments === 0) {
        totalBytes += ATTACHMENTS_FIELD_OVERHEAD_BYTES;
        attachmentsFieldAdded = true;
      }
      totalBytes += Buffer.byteLength(JSON.stringify(row)) + (previousAttachments > 0 ? 1 : 0);
      if (totalBytes > maxBytes) invalidPortableBackup();
    },
  };
}

/**
 * Verify in 256-conversation batches that an uploaded cloud archive references
 * only conversations and message authors within the bound actor's graph and
 * membership (including private-direct eligibility for deleted threads).
 */
export async function verifyUploadedCloudConversations(
  tx: ConversationWriteTransaction,
  input: {
    accountId: string;
    actorId: string;
    socialGraphId: string | null | undefined;
  },
  archive: CloudArchiveConversations,
  checkWork: () => void,
): Promise<void> {
  const effectiveGraphId = input.socialGraphId ?? '00000000-0000-0000-0000-000000000000';
  for (let i = 0; i < archive.length; i += 256) {
    checkWork();
    const batch = archive.slice(i, i + 256);
    const ids = batch.map((thread) => thread.id);
    if (ids.some((id) => !UUID_PATTERN.test(id))) invalidPortableBackup();

    const owned = await tx
      .select({ id: conversations.id, status: conversations.status })
      .from(conversationMembers)
      .innerJoin(conversations, eq(conversations.id, conversationMembers.conversationId))
      .where(
        and(
          inArray(conversations.id, ids),
          eq(conversationMembers.actorId, input.actorId),
          eq(conversationMembers.status, 'active'),
          or(
            eq(conversations.status, 'active'),
            and(
              eq(conversations.status, 'deleted'),
              eq(conversations.createdByActorId, input.actorId),
              eq(conversations.socialGraphId, effectiveGraphId),
              eq(conversations.type, 'direct'),
            ),
          ),
          ne(conversations.type, 'hidden_ai_direct'),
        ),
      );
    if (owned.length !== batch.length) {
      throw new ApiError(ApiErrorCodes.Forbidden, 'Backup contains an unavailable conversation');
    }

    const memberRows = await tx
      .select({
        conversationId: conversationMembers.conversationId,
        actorId: conversationMembers.actorId,
        accountId: actors.accountId,
        graphId: actors.socialGraphId,
        actorStatus: actors.status,
        memberStatus: conversationMembers.status,
        type: actors.type,
      })
      .from(conversationMembers)
      .innerJoin(actors, eq(conversationMembers.actorId, actors.id))
      .where(inArray(conversationMembers.conversationId, ids));

    for (const thread of owned.filter((row) => row.status === 'deleted')) {
      const rows = memberRows.filter((row) => row.conversationId === thread.id);
      if (
        !input.socialGraphId ||
        !hasPrivateDirectMembers(rows, {
          accountId: input.accountId,
          actorId: input.actorId,
          socialGraphId: input.socialGraphId,
        })
      ) {
        throw new ApiError(ApiErrorCodes.Forbidden, 'Backup contains an unavailable conversation');
      }
    }

    const membership = new Set(memberRows.map((row) => `${row.conversationId}:${row.actorId}`));
    if (
      batch.some((thread) =>
        thread.messages.some((message) => !membership.has(`${thread.id}:${message.senderActorId}`)),
      )
    ) {
      throw new ApiError(ApiErrorCodes.Forbidden, 'Backup contains an untrusted message author');
    }
  }
}

/**
 * Stream a repeatable-read, keyset-paginated live portable backup snapshot for
 * the authenticated account actor within the 4 MiB wire budget.
 */
export async function exportLivePortableBackup(
  db: Database,
  scope: PortableArchiveScope,
): Promise<string> {
  const { accountId, actorId } = scope;
  return db.transaction(
    async (tx) => {
      const [account] = await tx
        .select({
          displayName: accounts.displayName,
          locale: accounts.locale,
          timezone: accounts.timezone,
        })
        .from(accounts)
        .where(and(eq(accounts.id, accountId), eq(accounts.status, 'active')))
        .for('share');
      if (!account) throw new ApiError(ApiErrorCodes.Unauthorized, 'Account unavailable');

      const list: CloudArchiveConversations = [];
      const result: PortableBackup = {
        _meta: {
          app: 'Chat Buddy',
          version: 2,
          exportedAt: new Date().toISOString(),
          includesIndexedDB: true,
        },
        localStorage: {},
        indexedDB: {},
        cloudAccount: { accountId, actorId, ...account, conversations: list },
      };

      const visible = and(
        eq(conversationMembers.actorId, actorId),
        eq(conversationMembers.status, 'active'),
        eq(conversations.status, 'active'),
        ne(conversations.type, 'hidden_ai_direct'),
      );
      let threadCursor: string | undefined;
      const wireCounter = createPortableWireByteCounter(result, MAX_PORTABLE_BACKUP_BYTES);

      for (;;) {
        const threads = await tx
          .select({
            id: conversations.id,
            type: conversations.type,
            publicName: conversations.publicName,
            createdAt: conversations.createdAt,
            lastReadSequence: conversationMembers.lastReadSequence,
          })
          .from(conversationMembers)
          .innerJoin(conversations, eq(conversations.id, conversationMembers.conversationId))
          .where(and(visible, threadCursor ? gt(conversations.id, threadCursor) : undefined))
          .orderBy(asc(conversations.id))
          .limit(256);
        for (const thread of threads) {
          const row = { ...thread, createdAt: thread.createdAt.toISOString(), messages: [] };
          wireCounter.addArrayElement(row, list.length);
          list.push(row);
        }
        if (threads.length < 256) break;
        threadCursor = threads.at(-1)!.id;
      }

      const exportById = new Map(list.map((row) => [row.id, row]));
      const attachments = new Map<string, NonNullable<PortableBackup['attachments']>[number]>();
      let messageCursor: { conversationId: string; sequence: number } | undefined;

      for (;;) {
        const rows = await tx
          .select({
            id: messages.id,
            conversationId: messages.conversationId,
            senderActorId: messages.senderActorId,
            sequence: messages.sequence,
            content: messages.content,
            kind: messages.kind,
            status: messages.status,
            structuredPayload: messages.structuredPayload,
            replyToMessageId: replyTarget.id,
            createdAt: messages.createdAt,
            editedAt: messages.editedAt,
          })
          .from(messages)
          .innerJoin(conversations, eq(conversations.id, messages.conversationId))
          .innerJoin(conversationMembers, eq(conversationMembers.conversationId, conversations.id))
          .leftJoin(replyTarget, visibleReplyTarget())
          .where(
            and(
              visible,
              isNull(messages.deletedAt),
              groupMessageHistoryVisible(),
              messageCursor
                ? or(
                    gt(messages.conversationId, messageCursor.conversationId),
                    and(
                      eq(messages.conversationId, messageCursor.conversationId),
                      gt(messages.sequence, messageCursor.sequence),
                    ),
                  )
                : undefined,
            ),
          )
          .orderBy(asc(messages.conversationId), asc(messages.sequence))
          .limit(256);

        for (const { conversationId, ...row } of rows) {
          const projected = portableMessagePayload(row);
          if (!projected) invalidPortableBackup();
          const { payload, attachments: items } = projected;
          const message = {
            ...row,
            createdAt: row.createdAt.toISOString(),
            editedAt: row.editedAt?.toISOString() ?? null,
            structuredPayload: payload,
          };
          for (const item of items) {
            const known = attachments.get(item.id);
            if (known && JSON.stringify(known) !== JSON.stringify(item)) invalidPortableBackup();
            if (!known) {
              wireCounter.addUniqueAttachment(item, attachments.size);
              attachments.set(item.id, item);
            }
          }
          const portable = items.length
            ? { ...message, attachmentIds: items.map((item) => item.id) }
            : message;
          const target = exportById.get(conversationId);
          if (!target) invalidPortableBackup();
          wireCounter.addArrayElement(portable, target.messages.length);
          target.messages.push(portable);
        }
        if (rows.length < 256) break;
        messageCursor = rows.at(-1)!;
      }

      if (attachments.size) result.attachments = [...attachments.values()];
      const serialized = JSON.stringify(result);
      validatePortableBackup(serialized);
      return serialized;
    },
    { isolationLevel: 'repeatable read' },
  );
}

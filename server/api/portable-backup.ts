import { createHash } from 'node:crypto';
import { and, asc, eq, gt, inArray, isNull, lte, ne, or, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Database } from '../../db/index.js';
import {
  accounts,
  accountPortableBackups,
  actors,
  conversations,
  conversationMembers,
  messages,
} from '../../db/schema.js';
import {
  MAX_PORTABLE_BACKUP_BYTES,
  PortableBackupDocumentSchema,
  PortableMergeCommitSchema,
  type PortableBackup,
} from '../../shared/contracts/portable-backup.js';
import { portableMessagePayload } from '../services/portable-message.js';
import { mergePrivateArchive } from '../services/portable-merge.js';
import { hasPrivateDirectMembers, UUID_PATTERN } from '../services/portable-merge-guards.js';
import {
  invalidPortableBackup,
  parseWithBudget,
  PortableUploadGate,
  validatePortableBackup,
} from '../services/portable-backup-validator.js';
import { requireAuth } from '../auth/middleware.js';
import { ApiError, ApiErrorCodes } from '../errors.js';

function privateDownload(reply: FastifyReply, document: string) {
  return reply
    .header('cache-control', 'private, no-store')
    .header('content-disposition', 'attachment; filename="chat-buddy-web-v2.json"')
    .header('x-content-type-options', 'nosniff')
    .type('application/json')
    .send(document);
}

export function registerPortableBackupRoutes(app: FastifyInstance): void {
  const gate = new PortableUploadGate();

  // Register this route family in a Fastify child scope. Parse its PUT body
  // as bounded text so malicious envelope nesting never reaches JSON.parse.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'string' },
    (_request, body, callback) => callback(null, body),
  );

  for (const mode of ['preview', 'commit'] as const) {
    app.post(
      `/v1/account/backup/merge/${mode}`,
      { onRequest: requireAuth, bodyLimit: 1024 },
      async (request, reply) => {
        const { accountId, actorId, socialGraphId } = request.requestContext;
        if (!accountId || !actorId || !socialGraphId) {
          throw new ApiError(ApiErrorCodes.Unauthorized, 'No account actor');
        }
        // Older cached Web clients decode the exact v0.5.5 response shape.
        const rebuild = (request.query as { rebuild?: unknown } | undefined)?.rebuild === '1';
        const parsed =
          typeof request.body === 'string'
            ? parseWithBudget(request.body, { remaining: 12 }, 2)
            : null;
        let token: string | undefined;
        if (mode === 'commit') {
          const result = PortableMergeCommitSchema.safeParse(parsed);
          if (!result.success) invalidPortableBackup();
          token = result.data.previewToken;
        } else if (
          !parsed ||
          typeof parsed !== 'object' ||
          Array.isArray(parsed) ||
          Object.keys(parsed).length !== 0
        ) {
          invalidPortableBackup();
        }
        reply.header('cache-control', 'private, no-store');
        const releaseMerge = gate.acquireMergeSlot(accountId);
        try {
          return await mergePrivateArchive(
            request.server.db as Database,
            { accountId, actorId, socialGraphId },
            validatePortableBackup,
            token,
            rebuild,
          );
        } catch (error) {
          if (error instanceof ApiError) throw error;
          // Drizzle driver exceptions can embed SQL bindings with private chat
          // contents and attachment bytes. Keep both response and logs generic.
          request.log.warn({ mode }, 'private archive merge transaction failed');
          throw new ApiError(ApiErrorCodes.Internal, 'Private archive merge did not complete');
        } finally {
          releaseMerge();
        }
      },
    );
  }

  app.get('/v1/account/backup', { preHandler: requireAuth }, async (request, reply) => {
    const accountId = request.requestContext.accountId;
    if (!accountId) throw new ApiError(ApiErrorCodes.Unauthorized, 'No account bound to session');
    const db = request.server.db as Database;
    const [backup] = await db
      .select()
      .from(accountPortableBackups)
      .where(eq(accountPortableBackups.accountId, accountId));
    if (!backup) throw new ApiError(ApiErrorCodes.NotFound, 'No imported backup');
    return privateDownload(reply, backup.document);
  });

  app.put(
    '/v1/account/backup',
    {
      onRequest: [
        requireAuth,
        async (request, reply) => {
          const accountId = request.requestContext.accountId;
          if (!accountId) {
            throw new ApiError(ApiErrorCodes.Unauthorized, 'No account bound to session');
          }
          gate.admitUploadRequest(request, reply, accountId);
        },
      ],
      onResponse: async (request) => gate.abortReceiptIfUnprocessed(request),
      onRequestAbort: async (request) => gate.abortReceiptIfUnprocessed(request),
      bodyLimit: MAX_PORTABLE_BACKUP_BYTES * 2 + 32,
    },
    async (request, reply) => {
      const { accountId, actorId } = request.requestContext;
      if (!accountId) throw new ApiError(ApiErrorCodes.Unauthorized, 'No account bound to session');
      if (!gate.beginUploadProcessing(request) || typeof request.body !== 'string') {
        invalidPortableBackup();
      }
      const deadline = Date.now() + 10_000;
      const checkWork = () => {
        if (reply.raw.destroyed || Date.now() > deadline) {
          throw new ApiError(ApiErrorCodes.RateLimited, 'Archive replacement did not complete');
        }
      };
      try {
        // Bound the work on large submissions, including invalid ones. Small
        // interactive files are already protected by lexical/node work caps.
        gate.chargeLargeUploadBytes(accountId, Buffer.byteLength(request.body));
        const { document } = PortableBackupDocumentSchema.parse(
          parseWithBudget(request.body, { remaining: 12 }, 2),
        );
        const data = validatePortableBackup(document);
        if (
          data.cloudAccount &&
          (data.cloudAccount.accountId !== accountId || data.cloudAccount.actorId !== actorId)
        ) {
          throw new ApiError(ApiErrorCodes.Forbidden, 'Backup is bound to a different account');
        }
        const sha256 = createHash('sha256').update(document).digest('hex');
        const db = request.server.db as Database;
        checkWork();
        return await db.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL statement_timeout = '5s'`);
          await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
          checkWork();
          const [owner] = await tx
            .select({ status: accounts.status })
            .from(accounts)
            .where(eq(accounts.id, accountId))
            .for('update');
          if (owner?.status !== 'active') {
            throw new ApiError(ApiErrorCodes.Unauthorized, 'Account unavailable');
          }
          // Imported cloud histories remain read-only and cannot claim authors or
          // conversations outside the bound user's actual graph and membership.
          if (actorId && data.cloudAccount) {
            const socialGraphId =
              request.requestContext.socialGraphId ?? '00000000-0000-0000-0000-000000000000';
            const archive = data.cloudAccount.conversations;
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
                    eq(conversationMembers.actorId, actorId),
                    eq(conversationMembers.status, 'active'),
                    or(
                      eq(conversations.status, 'active'),
                      and(
                        eq(conversations.status, 'deleted'),
                        eq(conversations.createdByActorId, actorId),
                        eq(conversations.socialGraphId, socialGraphId),
                        eq(conversations.type, 'direct'),
                      ),
                    ),
                    ne(conversations.type, 'hidden_ai_direct'),
                  ),
                );
              if (owned.length !== batch.length) {
                throw new ApiError(
                  ApiErrorCodes.Forbidden,
                  'Backup contains an unavailable conversation',
                );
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
                  !request.requestContext.socialGraphId ||
                  !hasPrivateDirectMembers(rows, {
                    accountId,
                    actorId,
                    socialGraphId: request.requestContext.socialGraphId,
                  })
                ) {
                  throw new ApiError(
                    ApiErrorCodes.Forbidden,
                    'Backup contains an unavailable conversation',
                  );
                }
              }
              const membership = new Set(
                memberRows.map((row) => `${row.conversationId}:${row.actorId}`),
              );
              if (
                batch.some((thread) =>
                  thread.messages.some(
                    (message) => !membership.has(`${thread.id}:${message.senderActorId}`),
                  ),
                )
              ) {
                throw new ApiError(
                  ApiErrorCodes.Forbidden,
                  'Backup contains an untrusted message author',
                );
              }
            }
          }
          const [existing] = await tx
            .select({ sha256: accountPortableBackups.sha256 })
            .from(accountPortableBackups)
            .where(eq(accountPortableBackups.accountId, accountId));
          checkWork();
          if (existing?.sha256 === sha256) return { sha256, updated: false };
          await tx
            .insert(accountPortableBackups)
            .values({ accountId, sha256, document })
            .onConflictDoUpdate({
              target: accountPortableBackups.accountId,
              set: { sha256, document, updatedAt: new Date() },
            });
          checkWork();
          return { sha256, updated: true };
        });
      } finally {
        gate.finishUpload(request);
      }
    },
  );

  app.get('/v1/account/backup/live', { preHandler: requireAuth }, async (request, reply) => {
    const { accountId, actorId, socialGraphId } = request.requestContext;
    if (!accountId || !actorId || !socialGraphId) {
      throw new ApiError(ApiErrorCodes.Unauthorized, 'No account actor');
    }
    const db = request.server.db as Database;
    const document = await db.transaction(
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
        const list: NonNullable<PortableBackup['cloudAccount']>['conversations'] = [];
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
        let totalBytes = Buffer.byteLength(JSON.stringify(result));
        const countBytes = (row: unknown) => {
          totalBytes += Buffer.byteLength(JSON.stringify(row)) + 1;
          if (totalBytes > MAX_PORTABLE_BACKUP_BYTES + 128) invalidPortableBackup();
        };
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
            countBytes(row);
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
              replyToMessageId: messages.replyToMessageId,
              createdAt: messages.createdAt,
              editedAt: messages.editedAt,
            })
            .from(messages)
            .innerJoin(conversations, eq(conversations.id, messages.conversationId))
            .innerJoin(conversationMembers, eq(conversationMembers.conversationId, conversations.id))
            .where(
              and(
                visible,
                isNull(messages.deletedAt),
                or(
                  ne(conversations.type, 'group'),
                  lte(conversationMembers.joinedAt, messages.createdAt),
                ),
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
                countBytes(item);
                attachments.set(item.id, item);
              }
            }
            const portable = items.length
              ? { ...message, attachmentIds: items.map((item) => item.id) }
              : message;
            countBytes(portable);
            exportById.get(conversationId)?.messages.push(portable);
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
    return privateDownload(reply, document);
  });
}

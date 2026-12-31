import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Database } from '../../db/index.js';
import { accounts, accountPortableBackups } from '../../db/schema.js';
import {
  MAX_PORTABLE_BACKUP_BYTES,
  PortableBackupDocumentSchema,
  PortableMergeCommitSchema,
} from '../../shared/contracts/portable-backup.js';
import { mergePrivateArchive } from '../services/portable-merge.js';
import {
  exportLivePortableBackup,
  verifyUploadedCloudConversations,
} from '../services/portable-live-export.js';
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
      try {
        const { accountId, actorId } = request.requestContext;
        if (!accountId) throw new ApiError(ApiErrorCodes.Unauthorized, 'No account bound to session');
        // Beginning processing cancels the receive timer and prevents response
        // hooks from releasing the slot. Even body-shape failures therefore
        // belong inside the same finally scope as validation and persistence.
        if (!gate.beginUploadProcessing(request) || typeof request.body !== 'string') {
          invalidPortableBackup();
        }
        const deadline = Date.now() + 10_000;
        const checkWork = () => {
          if (reply.raw.destroyed || Date.now() > deadline) {
            throw new ApiError(ApiErrorCodes.RateLimited, 'Archive replacement did not complete');
          }
        };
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
            await verifyUploadedCloudConversations(
              tx,
              {
                accountId,
                actorId,
                socialGraphId: request.requestContext.socialGraphId,
              },
              data.cloudAccount.conversations,
              checkWork,
            );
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
    const document = await exportLivePortableBackup(request.server.db as Database, {
      accountId,
      actorId,
      socialGraphId,
    });
    return privateDownload(reply, document);
  });
}

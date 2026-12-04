import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Database } from '../../db/index.js';
import {
  accounts,
  accountPortableBackups,
  conversations,
  messages,
} from '../../db/schema.js';
import type { PortableBackup } from '../../shared/contracts/portable-backup.js';
import { ApiError, ApiErrorCodes } from '../errors.js';
import { attachmentHash, digest } from './portable-merge-proof.js';
import {
  chargePortableMerge,
  forbiddenPortableArchive,
  isEligiblePrivateDirectConversation,
  isSafePortableAttachment,
  issuePortableMergePreviewToken,
  lockPrivateMergeConversations,
  readPortableMergeTokenDeadline,
  stalePortableMergePreview,
  STRICT_LOWER_UUID_PATTERN,
  verifyPortableMergePreviewToken,
  type PortableArchiveScope,
} from './portable-merge-guards.js';
import {
  reconcileActivePrivateThread,
  reconcileDeletedPrivateThread,
  type ArchiveManifestIndex,
  type MergeAccumulator,
} from './portable-thread-reconciler.js';

export { portableMergeQuota } from './portable-merge-guards.js';

const stats = () => ({ insert: 0, skip: 0, conflict: 0 });

export async function mergePrivateArchive(
  db: Database,
  scope: PortableArchiveScope,
  validate: (raw: string) => PortableBackup,
  token?: string,
  rebuild = false,
) {
  if (token !== undefined) readPortableMergeTokenDeadline(token);
  const { accountId, actorId } = scope;
  return db.transaction(
    async (tx) => {
      await tx.execute(sql`set local lock_timeout = '4s'`);
      await tx.execute(sql`set local statement_timeout = '8s'`);
      const [account] = await tx
        .select({ id: accounts.id })
        .from(accounts)
        .where(and(eq(accounts.id, accountId), eq(accounts.status, 'active')))
        .for('update');
      if (!account) forbiddenPortableArchive();

      const [backup] = await tx
        .select()
        .from(accountPortableBackups)
        .where(eq(accountPortableBackups.accountId, accountId));
      if (!backup) throw new ApiError(ApiErrorCodes.NotFound, 'No imported backup');

      const archive = validate(backup.document);
      if (
        archive.cloudAccount &&
        (archive.cloudAccount.accountId !== accountId || archive.cloudAccount.actorId !== actorId)
      ) {
        forbiddenPortableArchive();
      }

      const threads = archive.cloudAccount?.conversations ?? [];
      // A given request must hold a bounded number of locks and parameters.
      if (threads.length > 100 || threads.reduce((n, t) => n + t.messages.length, 0) > 2000) {
        throw new ApiError(
          ApiErrorCodes.ValidationFailed,
          'Merge supports at most 100 conversations and 2000 messages.',
        );
      }

      const manifest = new Map((archive.attachments ?? []).map((a) => [a.id, a]));
      const candidateIds = threads
        .map((t) => t.id)
        .filter((id) => STRICT_LOWER_UUID_PATTERN.test(id))
        .sort();
      const occurrence = new Map<string, number>();
      for (const t of threads) {
        for (const m of t.messages) {
          occurrence.set(m.id, (occurrence.get(m.id) ?? 0) + 1);
        }
      }
      const index: ArchiveManifestIndex = {
        manifest,
        manifestHashes: new Map([...manifest].map(([id, a]) => [id, attachmentHash(a)])),
        unsafeAssets: new Set(
          [...manifest].filter(([, a]) => !isSafePortableAttachment(a)).map(([id]) => id),
        ),
        assetBytes: new Map(
          [...manifest].map(([id, a]) => [id, Buffer.byteLength(JSON.stringify(a))]),
        ),
        occurrence,
      };

      const unsupportedConversationIds: string[] = [];
      const conflicts = {
        conversations: [] as string[],
        messages: [] as string[],
        attachments: [] as string[],
      };
      const recordConflict = (kind: keyof typeof conflicts, id: string) => {
        if (conflicts[kind].length < 50 && !conflicts[kind].includes(id)) conflicts[kind].push(id);
      };
      const assets = new Map<string, 'insert' | 'skip' | 'conflict'>();
      const markAsset = (id: string, status: 'insert' | 'skip' | 'conflict') => {
        const prev = assets.get(id);
        if (
          !prev ||
          (prev !== 'conflict' && status === 'conflict') ||
          (prev === 'skip' && status === 'insert')
        ) {
          assets.set(id, status);
        }
      };

      const state: MergeAccumulator = {
        projectionBytes: 0,
        counts: { conversations: stats(), messages: stats(), attachments: stats() },
        inserts: [],
        restored: new Map<string, number>(),
        restoredRows: 0,
        restoredBytes: 0,
        fingerprints: [],
        recordConflict,
        markAsset,
      };

      const { conversationsById, members } = await lockPrivateMergeConversations(
        tx,
        scope,
        candidateIds,
        rebuild,
      );

      for (const thread of threads) {
        const live = conversationsById.get(thread.id);
        const memberships = members.filter((m) => m.conversationId === thread.id);
        const blocked = () => {
          state.counts.conversations.conflict++;
          recordConflict('conversations', thread.id);
          if (unsupportedConversationIds.length < 50) unsupportedConversationIds.push(thread.id);
          state.counts.messages.conflict += thread.messages.length;
          for (const m of thread.messages) recordConflict('messages', m.id);
          for (const m of thread.messages) {
            for (const id of m.attachmentIds ?? []) markAsset(id, 'conflict');
          }
          state.fingerprints.push([thread.id, 'blocked']);
        };

        // Never reveal metadata, keys or contents of a collision or shared thread.
        if (!isEligiblePrivateDirectConversation(thread, live, memberships, scope, rebuild)) {
          blocked();
          continue;
        }

        if (live.status === 'deleted') {
          const ok = await reconcileDeletedPrivateThread(
            tx,
            scope,
            thread,
            memberships,
            index,
            state,
          );
          if (!ok) blocked();
          continue;
        }

        await reconcileActivePrivateThread(tx, scope, thread, memberships, index, state);
      }

      for (const [id] of manifest) {
        const status = assets.get(id) ?? 'skip';
        state.counts.attachments[status]++;
        if (status === 'conflict') recordConflict('attachments', id);
      }

      const binding = [
        backup.sha256,
        state.counts,
        state.inserts,
        state.fingerprints,
        [...assets].sort(),
      ];
      const fingerprint = digest(rebuild ? [...binding, 'rebuild-v1'] : binding);
      const receipt = {
        archiveSha256: backup.sha256,
        counts: state.counts,
        conflicts,
        ...(rebuild
          ? { restoredConversationIds: [...state.restored.keys()], unsupportedConversationIds }
          : {}),
      };
      if (token === undefined) {
        return { ...receipt, previewToken: issuePortableMergePreviewToken(scope, fingerprint) };
      }
      verifyPortableMergePreviewToken(token, scope, fingerprint);

      if (state.inserts.length || state.restored.size) {
        const bytes = state.inserts.reduce(
          (n, row) => n + Buffer.byteLength(JSON.stringify(row)) + 64,
          0,
        );
        await chargePortableMerge(
          tx,
          accountId,
          state.inserts.length + state.restoredRows,
          bytes + state.restoredBytes,
        );
      }

      for (let i = 0; i < state.inserts.length; i += 100) {
        await tx.insert(messages).values(
          state.inserts
            .slice(i, i + 100)
            .map((row) => ({ ...row, clientIdempotencyKey: `private-archive:${randomUUID()}` })),
        );
      }

      let restoredAt: string | undefined;
      if (state.restored.size) {
        const reopened = await tx
          .update(conversations)
          .set({ status: 'active' })
          .where(
            and(
              inArray(conversations.id, [...state.restored.keys()]),
              eq(conversations.status, 'deleted'),
            ),
          )
          .returning({
            at: sql<string>`to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
          });
        if (reopened.length !== state.restored.size) stalePortableMergePreview();
        restoredAt = reopened.map((row) => row.at).sort().at(-1);
      }

      const starts = new Map<string, number>(state.restored);
      for (const row of state.inserts) {
        if (!starts.has(row.conversationId)) starts.set(row.conversationId, row.sequence);
      }
      return {
        ...receipt,
        affectedConversationIds: [...starts.keys()],
        affectedConversationStarts: Object.fromEntries(starts),
        ...(restoredAt ? { restoredAt } : {}),
      };
    },
    { isolationLevel: 'read committed' },
  );
}

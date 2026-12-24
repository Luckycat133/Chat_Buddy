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
import {
  chargePortableMerge,
  forbiddenPortableArchive,
  isEligiblePrivateDirectConversation,
  issuePortableMergePreviewToken,
  lockPrivateMergeConversations,
  readPortableMergeTokenDeadline,
  stalePortableMergePreview,
  verifyPortableMergePreviewToken,
  type PortableArchiveScope,
} from './portable-merge-guards.js';
import {
  reconcileActivePrivateThread,
  reconcileDeletedPrivateThread,
} from './portable-thread-reconciler.js';
import {
  createPortableMergePlan,
  finalizePortableMergePlan,
  recordBlockedPortableThread,
} from './portable-merge-plan.js';

export { portableMergeQuota } from './portable-merge-guards.js';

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

      const plan = createPortableMergePlan(archive);
      const { threads, candidateIds, index, state } = plan;

      const { conversationsById, members } = await lockPrivateMergeConversations(
        tx,
        scope,
        candidateIds,
        rebuild,
      );

      for (const thread of threads) {
        const live = conversationsById.get(thread.id);
        const memberships = members.filter((m) => m.conversationId === thread.id);
        const blocked = () => recordBlockedPortableThread(plan, thread);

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

      const { fingerprint, receipt } = finalizePortableMergePlan(plan, backup.sha256, rebuild);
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

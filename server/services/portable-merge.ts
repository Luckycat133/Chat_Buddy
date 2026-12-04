import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Database } from '../../db/index.js';
import {
  accounts,
  accountPortableBackups,
  conversations,
  messages,
} from '../../db/schema.js';
import {
  MAX_PORTABLE_BACKUP_BYTES,
  PortableAttachmentSchema,
  type PortableBackup,
} from '../../shared/contracts/portable-backup.js';
import { ApiError, ApiErrorCodes } from '../errors.js';
import { portableMessagePayload } from './portable-message.js';
import { attachmentHash, canonical, digest, proveRetainedArchive } from './portable-merge-proof.js';
import {
  chargePortableMerge,
  forbiddenPortableArchive,
  isEligiblePrivateDirectConversation,
  isSafePortableAttachment,
  issuePortableMergePreviewToken,
  lockPrivateMergeConversations,
  readPortableMergeTokenDeadline,
  scopedAttachmentId,
  scopedMessageId,
  stalePortableMergePreview,
  STRICT_LOWER_UUID_PATTERN,
  verifyPortableMergePreviewToken,
  type PortableArchiveScope,
} from './portable-merge-guards.js';

export { portableMergeQuota } from './portable-merge-guards.js';

const stats = () => ({ insert: 0, skip: 0, conflict: 0 });
type Cloud = NonNullable<PortableBackup['cloudAccount']>;
type Attachment = NonNullable<PortableBackup['attachments']>[number];
type StoredMessage = typeof messages.$inferSelect;

export async function mergePrivateArchive(
  db: Database,
  scope: PortableArchiveScope,
  validate: (raw: string) => PortableBackup,
  token?: string,
  rebuild = false,
) {
  if (token !== undefined) readPortableMergeTokenDeadline(token);
  const { accountId, actorId } = scope;
  return db.transaction(async (tx) => {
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
    const manifestHashes = new Map([...manifest].map(([id, a]) => [id, attachmentHash(a)]));
    const unsafeAssets = new Set(
      [...manifest].filter(([, a]) => !isSafePortableAttachment(a)).map(([id]) => id),
    );
    const assetBytes = new Map(
      [...manifest].map(([id, a]) => [id, Buffer.byteLength(JSON.stringify(a))]),
    );

    let projectionBytes = 0;
    const counts = { conversations: stats(), messages: stats(), attachments: stats() };
    const inserts: Array<typeof messages.$inferInsert> = [];
    const restored = new Map<string, number>();
    const unsupportedConversationIds: string[] = [];
    let restoredRows = 0;
    let restoredBytes = 0;
    const conflicts = {
      conversations: [] as string[],
      messages: [] as string[],
      attachments: [] as string[],
    };
    const record = (kind: keyof typeof conflicts, id: string) => {
      if (conflicts[kind].length < 50 && !conflicts[kind].includes(id)) conflicts[kind].push(id);
    };
    const fingerprints: unknown[] = [];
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

    const { conversationsById, members } = await lockPrivateMergeConversations(
      tx,
      scope,
      candidateIds,
      rebuild,
    );

    const occurrence = new Map<string, number>();
    for (const t of threads) {
      for (const m of t.messages) {
        occurrence.set(m.id, (occurrence.get(m.id) ?? 0) + 1);
      }
    }

    for (const thread of threads) {
      const live = conversationsById.get(thread.id);
      const memberships = members.filter((m) => m.conversationId === thread.id);
      const blocked = () => {
        counts.conversations.conflict++;
        record('conversations', thread.id);
        if (unsupportedConversationIds.length < 50) unsupportedConversationIds.push(thread.id);
        counts.messages.conflict += thread.messages.length;
        for (const m of thread.messages) record('messages', m.id);
        for (const m of thread.messages) {
          for (const id of m.attachmentIds ?? []) markAsset(id, 'conflict');
        }
        fingerprints.push([thread.id, 'blocked']);
      };

      // Never reveal metadata, keys or contents of a collision or shared thread.
      if (!isEligiblePrivateDirectConversation(thread, live, memberships, scope, rebuild)) {
        blocked();
        continue;
      }

      if (live.status === 'deleted') {
        // Reopening changes visibility for the entire thread, not individual
        // messages. Require exact coverage of every still-visible original row.
        const where = and(eq(messages.conversationId, thread.id), isNull(messages.deletedAt));
        const [proofBudget] = await tx
          .select({
            rows: sql<number>`count(*)::int`,
            bytes: sql<number>`coalesce(sum(octet_length(content) + coalesce(octet_length(structured_payload::text), 0)),0)::double precision`,
          })
          .from(messages)
          .where(where);
        if (
          proofBudget?.rows !== thread.messages.length ||
          (proofBudget?.bytes ?? 0) > MAX_PORTABLE_BACKUP_BYTES
        ) {
          blocked();
          continue;
        }
        const original = await tx
          .select()
          .from(messages)
          .where(where)
          .orderBy(asc(messages.sequence))
          .for('update');
        const retainedAssetIds = proveRetainedArchive(
          original,
          thread.messages,
          actorId,
          new Set(memberships.map((member) => member.actorId)),
          occurrence,
          manifest,
          manifestHashes,
        );
        if (!retainedAssetIds) {
          blocked();
          continue;
        }
        const bytes = Buffer.byteLength(JSON.stringify(original));
        projectionBytes += bytes;
        if (projectionBytes > MAX_PORTABLE_BACKUP_BYTES * 2) {
          throw new ApiError(ApiErrorCodes.ValidationFailed, 'Expanded merge would exceed 8 MiB.');
        }
        restored.set(thread.id, original[0]?.sequence || 1);
        restoredRows += Math.max(1, original.length);
        restoredBytes += bytes;
        counts.conversations.insert++;
        counts.messages.insert += original.length;
        for (const id of retainedAssetIds) markAsset(id, 'insert');
        fingerprints.push([
          thread.id,
          'reopen',
          thread.messages.map((m) => m.id),
          memberships.map((m) => m.actorId).sort(),
        ]);
        continue;
      }

      const liveIds = new Set(
        thread.messages
          .flatMap((m) => [m.id, ...(m.replyToMessageId ? [m.replyToMessageId] : [])])
          .filter((id) => STRICT_LOWER_UUID_PATTERN.test(id)),
      );
      for (const id of [...liveIds]) liveIds.add(scopedMessageId(scope, thread.id, id));

      const wanted = [...new Set(thread.messages.flatMap((m) => m.attachmentIds ?? []))];
      const searchIds = [
        ...new Set(wanted.flatMap((ref) => [ref, scopedAttachmentId(scope, thread.id, ref)])),
      ];
      for (const id of wanted) {
        const imageId = id.startsWith('image:') ? id.slice(6) : '';
        if (STRICT_LOWER_UUID_PATTERN.test(imageId)) liveIds.add(imageId);
      }

      // Read just referenced rows and the sequence high-water mark. Existing attachments
      // are expanded narrowly below without modifying any stored live payload.
      const rows = liveIds.size
        ? await tx
            .select()
            .from(messages)
            .where(and(eq(messages.conversationId, thread.id), inArray(messages.id, [...liveIds])))
            .for('update')
        : [];
      const [high] = await tx
        .select({ max: sql<number>`coalesce(max(${messages.sequence}), 0)` })
        .from(messages)
        .where(eq(messages.conversationId, thread.id));
      let sequence = high?.max ?? 0;

      const onlineAssets = wanted.length
        ? await tx
            .select({
              count: sql<number>`count(*)::int`,
              bytes: sql<number>`coalesce(sum(octet_length(assets.item::text)), 0)::double precision`,
              items: sql<unknown[]>`case when count(*) <= 4000 and coalesce(sum(octet_length(assets.item::text)), 0) <= ${MAX_PORTABLE_BACKUP_BYTES}
                then jsonb_agg(assets.item) else '[]'::jsonb end`,
            })
            .from(sql`(
              select distinct a.item as item from ${messages}
              cross join lateral jsonb_array_elements(case when jsonb_typeof(structured_payload->'attachments') = 'array'
                then structured_payload->'attachments' else '[]'::jsonb end) a(item)
              where conversation_id = ${thread.id}::uuid and a.item->>'id' in (${sql.join(
                searchIds.map((id) => sql`${id}`),
                sql`, `,
              )})
              limit 4001
            ) assets`)
        : [];
      const onlineItems = onlineAssets[0]?.items ?? [];
      if (
        (onlineAssets[0]?.count ?? 0) > 4000 ||
        (onlineAssets[0]?.bytes ?? 0) > MAX_PORTABLE_BACKUP_BYTES
      ) {
        throw new ApiError(ApiErrorCodes.ValidationFailed, 'Too many matching attachments');
      }

      const known = new Map<string, string>();
      for (const item of onlineItems) {
        const parsed = PortableAttachmentSchema.safeParse(item);
        const id = (item as { id?: string } | null)?.id;
        if (!id) continue;
        const hash = parsed.success ? attachmentHash(parsed.data) : 'invalid';
        known.set(id, known.has(id) && known.get(id) !== hash ? 'conflicting' : hash);
      }

      // The prior live exporter also synthesizes image:<messageId> for
      // rows that store the inline image solely in their content column.
      for (const row of rows) {
        const id = `image:${row.id}`;
        if (
          row.kind !== 'image' ||
          !manifest.has(id) ||
          (row.structuredPayload as { attachments?: unknown } | null)?.attachments !== undefined
        ) {
          continue;
        }
        const [, mimeType, contentBase64] =
          row.content.match(/^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/=]+)$/) ?? [];
        const hash = attachmentHash({
          id,
          name: 'Image',
          mimeType: mimeType ?? 'application/octet-stream',
          byteLength: contentBase64 ? Buffer.from(contentBase64, 'base64').length : 0,
          ...(contentBase64 ? { contentBase64 } : {}),
        });
        known.set(id, known.has(id) && known.get(id) !== hash ? 'conflicting' : hash);
      }

      const rowsById = new Map(rows.map((m) => [m.id, m]));
      const target = (source: string) =>
        rowsById.has(source) ? source : scopedMessageId(scope, thread.id, source);
      const same = (
        row: StoredMessage,
        m: Cloud['conversations'][number]['messages'][number],
      ) =>
        !row.deletedAt &&
        row.senderActorId === m.senderActorId &&
        row.kind === m.kind &&
        row.status === m.status &&
        row.content === m.content &&
        row.replyToMessageId === (m.replyToMessageId ? target(m.replyToMessageId) : null) &&
        row.createdAt.getTime() === Date.parse(m.createdAt) &&
        (row.editedAt?.getTime() ?? null) === (m.editedAt ? Date.parse(m.editedAt) : null);

      // Only existing or newly accepted same-ID reply targets in the same thread may be linked.
      const accepted = new Set(rows.filter((row) => !row.deletedAt).map((row) => row.id));
      const denied = new Set<string>();

      for (const m of [...thread.messages].sort((a, b) => a.sequence - b.sequence)) {
        const id = target(m.id);
        const row = rowsById.get(id);
        const refs = m.attachmentIds ?? [];
        if (
          row &&
          row.id === m.id &&
          !row.deletedAt &&
          same(row, m) &&
          !denied.has(m.replyToMessageId ?? '') &&
          occurrence.get(m.id) === 1
        ) {
          const exact = portableMessagePayload(row);
          if (
            exact &&
            digest(canonical(exact.payload)) === digest(canonical(m.structuredPayload)) &&
            digest(exact.attachments.map((item) => item.id)) === digest(refs) &&
            exact.attachments.every(
              (item) => attachmentHash(item) === manifestHashes.get(item.id),
            )
          ) {
            counts.messages.skip++;
            for (const ref of refs) markAsset(ref, 'skip');
            continue;
          }
        }

        const attachments = refs.map((ref) => manifest.get(ref)!);
        projectionBytes +=
          refs.reduce((n, ref) => n + assetBytes.get(ref)!, 0) + Buffer.byteLength(m.content);
        if (projectionBytes > MAX_PORTABLE_BACKUP_BYTES * 2) {
          throw new ApiError(ApiErrorCodes.ValidationFailed, 'Expanded merge would exceed 8 MiB.');
        }

        const hashes = refs.map((ref) => manifestHashes.get(ref)!);
        const scopedRefs = refs.map((ref) => scopedAttachmentId(scope, thread.id, ref));
        const targetRefs = refs.map((ref, i) => (known.has(ref) ? ref : scopedRefs[i]!));
        const targetAssets = attachments.map((asset, i) => ({ ...asset, id: targetRefs[i]! }));
        const assetConflict =
          new Set(refs).size !== refs.length ||
          refs.some((ref) => unsafeAssets.has(ref)) ||
          refs.some(
            (ref, i) =>
              (known.has(ref) && known.get(ref) !== hashes[i]) ||
              (known.has(scopedRefs[i]!) && known.get(scopedRefs[i]!) !== hashes[i]),
          );
        const imageContent =
          m.kind !== 'image' ||
          (attachments.length > 0 &&
            (!m.content.startsWith('data:') ||
              attachments.some(
                (a) =>
                  a.contentBase64 &&
                  m.content === `data:${a.mimeType};base64,${a.contentBase64}`,
              )));
        const body = m.structuredPayload;
        const safePayload = body === null || Object.keys(body).every((k) => k === 'attachments');
        const embedded = m.structuredPayload?.attachments;
        const refsAgree =
          embedded === undefined || digest(canonical(embedded)) === digest(canonical(attachments));
        const rowAssets = row?.structuredPayload as { attachments?: Attachment[] } | undefined;
        const livePayloadSafe =
          !row?.structuredPayload ||
          Object.keys(row.structuredPayload).every((k) => k === 'attachments');
        const existingRefsAgree =
          (!refs.length && !rowAssets?.attachments?.length) ||
          digest(canonical(rowAssets?.attachments)) === digest(canonical(targetAssets)) ||
          (refs.length === 1 &&
            m.kind === 'image' &&
            refs[0] === `image:${m.id}` &&
            !rowAssets?.attachments?.length &&
            (attachments[0]!.contentBase64
              ? row?.content ===
                `data:${attachments[0]!.mimeType};base64,${attachments[0]!.contentBase64}`
              : row?.content === m.content));

        if (
          assetConflict ||
          !STRICT_LOWER_UUID_PATTERN.test(m.id) ||
          occurrence.get(m.id) !== 1 ||
          (m.senderActorId !== actorId && !row) ||
          m.content.length > 32_000 ||
          m.content.includes('\0') ||
          !imageContent ||
          !safePayload ||
          !refsAgree ||
          (m.replyToMessageId &&
            (!accepted.has(target(m.replyToMessageId)) || denied.has(m.replyToMessageId))) ||
          (row
            ? !same(row, m) || !livePayloadSafe || !existingRefsAgree
            : !['text', 'image'].includes(m.kind) ||
              m.status !== 'accepted' ||
              sequence >= 2147483647)
        ) {
          counts.messages.conflict++;
          record('messages', m.id);
          denied.add(m.id);
          for (const ref of refs) markAsset(ref, 'conflict');
          continue;
        }

        accepted.add(id);
        if (row) {
          counts.messages.skip++;
          for (const ref of refs) markAsset(ref, 'skip');
        } else {
          counts.messages.insert++;
          for (const [i, ref] of refs.entries()) {
            markAsset(ref, known.has(targetRefs[i]!) ? 'skip' : 'insert');
            known.set(targetRefs[i]!, hashes[i]!);
          }
          inserts.push({
            id,
            conversationId: thread.id,
            senderActorId: actorId,
            sequence: ++sequence,
            clientIdempotencyKey: m.id,
            kind: m.kind as 'text' | 'image',
            content: m.content,
            structuredPayload: targetAssets.length ? { attachments: targetAssets } : null,
            status: 'accepted',
            replyToMessageId: m.replyToMessageId ? target(m.replyToMessageId) : null,
            createdAt: new Date(m.createdAt),
            editedAt: m.editedAt ? new Date(m.editedAt) : null,
          });
        }
      }
      counts.conversations.skip++;
      fingerprints.push([
        thread.id,
        memberships.map((m) => m.actorId).sort(),
        high?.max ?? 0,
        rows
          .map((r) => [
            r.id,
            digest(
              canonical({
                ...r,
                createdAt: +r.createdAt,
                editedAt: r.editedAt?.getTime(),
                deletedAt: r.deletedAt?.getTime(),
              }),
            ),
          ])
          .sort(),
      ]);
    }

    for (const [id] of manifest) {
      const status = assets.get(id) ?? 'skip';
      counts.attachments[status]++;
      if (status === 'conflict') record('attachments', id);
    }

    const binding = [backup.sha256, counts, inserts, fingerprints, [...assets].sort()];
    const fingerprint = digest(rebuild ? [...binding, 'rebuild-v1'] : binding);
    const receipt = {
      archiveSha256: backup.sha256,
      counts,
      conflicts,
      ...(rebuild
        ? { restoredConversationIds: [...restored.keys()], unsupportedConversationIds }
        : {}),
    };
    if (token === undefined) {
      return { ...receipt, previewToken: issuePortableMergePreviewToken(scope, fingerprint) };
    }
    verifyPortableMergePreviewToken(token, scope, fingerprint);

    if (inserts.length || restored.size) {
      const bytes = inserts.reduce((n, row) => n + Buffer.byteLength(JSON.stringify(row)) + 64, 0);
      await chargePortableMerge(tx, accountId, inserts.length + restoredRows, bytes + restoredBytes);
    }

    for (let i = 0; i < inserts.length; i += 100) {
      await tx.insert(messages).values(
        inserts
          .slice(i, i + 100)
          .map((row) => ({ ...row, clientIdempotencyKey: `private-archive:${randomUUID()}` })),
      );
    }

    let restoredAt: string | undefined;
    if (restored.size) {
      const reopened = await tx
        .update(conversations)
        .set({ status: 'active' })
        .where(
          and(inArray(conversations.id, [...restored.keys()]), eq(conversations.status, 'deleted')),
        )
        .returning({
          at: sql<string>`to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
        });
      if (reopened.length !== restored.size) stalePortableMergePreview();
      restoredAt = reopened.map((row) => row.at).sort().at(-1);
    }

    const starts = new Map<string, number>(restored);
    for (const row of inserts) {
      if (!starts.has(row.conversationId)) starts.set(row.conversationId, row.sequence);
    }
    return {
      ...receipt,
      affectedConversationIds: [...starts.keys()],
      affectedConversationStarts: Object.fromEntries(starts),
      ...(restoredAt ? { restoredAt } : {}),
    };
  }, { isolationLevel: 'read committed' });
}

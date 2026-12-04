import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { messages } from '../../db/schema.js';
import {
  MAX_PORTABLE_BACKUP_BYTES,
  PortableAttachmentSchema,
  type PortableBackup,
} from '../../shared/contracts/portable-backup.js';
import { ApiError, ApiErrorCodes } from '../errors.js';
import type { ConversationWriteTransaction } from './conversation-writes.js';
import { portableMessagePayload } from './portable-message.js';
import { attachmentHash, canonical, digest, proveRetainedArchive } from './portable-merge-proof.js';
import {
  scopedAttachmentId,
  scopedMessageId,
  STRICT_LOWER_UUID_PATTERN,
  type PortableArchiveScope,
  type PrivateConversationMemberRow,
} from './portable-merge-guards.js';

type Cloud = NonNullable<PortableBackup['cloudAccount']>;
type PortableThread = Cloud['conversations'][number];
type Attachment = NonNullable<PortableBackup['attachments']>[number];
type StoredMessage = typeof messages.$inferSelect;

export interface MergeAccumulator {
  projectionBytes: number;
  counts: {
    conversations: { insert: number; skip: number; conflict: number };
    messages: { insert: number; skip: number; conflict: number };
    attachments: { insert: number; skip: number; conflict: number };
  };
  inserts: Array<typeof messages.$inferInsert>;
  restored: Map<string, number>;
  restoredRows: number;
  restoredBytes: number;
  fingerprints: unknown[];
  recordConflict: (kind: 'conversations' | 'messages' | 'attachments', id: string) => void;
  markAsset: (id: string, status: 'insert' | 'skip' | 'conflict') => void;
}

export interface ArchiveManifestIndex {
  manifest: Map<string, Attachment>;
  manifestHashes: Map<string, string>;
  unsafeAssets: Set<string>;
  assetBytes: Map<string, number>;
  occurrence: Map<string, number>;
}

export function addProjectedMergeBytes(state: MergeAccumulator, delta: number): void {
  state.projectionBytes += delta;
  if (state.projectionBytes > MAX_PORTABLE_BACKUP_BYTES * 2) {
    throw new ApiError(ApiErrorCodes.ValidationFailed, 'Expanded merge would exceed 8 MiB.');
  }
}

export async function reconcileDeletedPrivateThread(
  tx: ConversationWriteTransaction,
  scope: PortableArchiveScope,
  thread: PortableThread,
  memberships: readonly PrivateConversationMemberRow[],
  index: ArchiveManifestIndex,
  state: MergeAccumulator,
): Promise<boolean> {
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
    return false;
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
    scope.actorId,
    new Set(memberships.map((member) => member.actorId)),
    index.occurrence,
    index.manifest,
    index.manifestHashes,
  );
  if (!retainedAssetIds) {
    return false;
  }

  const bytes = Buffer.byteLength(JSON.stringify(original));
  addProjectedMergeBytes(state, bytes);
  state.restored.set(thread.id, original[0]?.sequence || 1);
  state.restoredRows += Math.max(1, original.length);
  state.restoredBytes += bytes;
  state.counts.conversations.insert++;
  state.counts.messages.insert += original.length;
  for (const id of retainedAssetIds) state.markAsset(id, 'insert');
  state.fingerprints.push([
    thread.id,
    'reopen',
    thread.messages.map((m) => m.id),
    memberships.map((m) => m.actorId).sort(),
  ]);
  return true;
}

export async function loadLiveThreadAttachmentHashes(
  tx: ConversationWriteTransaction,
  threadId: string,
  wanted: readonly string[],
  searchIds: readonly string[],
  rows: readonly StoredMessage[],
  manifest: ReadonlyMap<string, Attachment>,
): Promise<Map<string, string>> {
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
          where conversation_id = ${threadId}::uuid and a.item->>'id' in (${sql.join(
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

  return known;
}

export async function reconcileActivePrivateThread(
  tx: ConversationWriteTransaction,
  scope: PortableArchiveScope,
  thread: PortableThread,
  memberships: readonly PrivateConversationMemberRow[],
  index: ArchiveManifestIndex,
  state: MergeAccumulator,
): Promise<void> {
  const { actorId } = scope;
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

  // Read just referenced rows in deterministic ID order and the sequence high-water mark.
  const rows = liveIds.size
    ? await tx
        .select()
        .from(messages)
        .where(and(eq(messages.conversationId, thread.id), inArray(messages.id, [...liveIds])))
        .orderBy(asc(messages.id))
        .for('update')
    : [];
  const [high] = await tx
    .select({ max: sql<number>`coalesce(max(${messages.sequence}), 0)` })
    .from(messages)
    .where(eq(messages.conversationId, thread.id));
  let sequence = high?.max ?? 0;

  const known = await loadLiveThreadAttachmentHashes(
    tx,
    thread.id,
    wanted,
    searchIds,
    rows,
    index.manifest,
  );

  const rowsById = new Map(rows.map((m) => [m.id, m]));
  const target = (source: string) =>
    rowsById.has(source) ? source : scopedMessageId(scope, thread.id, source);
  const same = (row: StoredMessage, m: PortableThread['messages'][number]) =>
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
      index.occurrence.get(m.id) === 1
    ) {
      const exact = portableMessagePayload(row);
      if (
        exact &&
        digest(canonical(exact.payload)) === digest(canonical(m.structuredPayload)) &&
        digest(exact.attachments.map((item) => item.id)) === digest(refs) &&
        exact.attachments.every((item) => attachmentHash(item) === index.manifestHashes.get(item.id))
      ) {
        state.counts.messages.skip++;
        for (const ref of refs) state.markAsset(ref, 'skip');
        continue;
      }
    }

    const attachments = refs.map((ref) => index.manifest.get(ref)!);
    addProjectedMergeBytes(
      state,
      refs.reduce((n, ref) => n + index.assetBytes.get(ref)!, 0) + Buffer.byteLength(m.content),
    );

    const hashes = refs.map((ref) => index.manifestHashes.get(ref)!);
    const scopedRefs = refs.map((ref) => scopedAttachmentId(scope, thread.id, ref));
    const targetRefs = refs.map((ref, i) => (known.has(ref) ? ref : scopedRefs[i]!));
    const targetAssets = attachments.map((asset, i) => ({ ...asset, id: targetRefs[i]! }));
    const assetConflict =
      new Set(refs).size !== refs.length ||
      refs.some((ref) => index.unsafeAssets.has(ref)) ||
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
              a.contentBase64 && m.content === `data:${a.mimeType};base64,${a.contentBase64}`,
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
      index.occurrence.get(m.id) !== 1 ||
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
      state.counts.messages.conflict++;
      state.recordConflict('messages', m.id);
      denied.add(m.id);
      for (const ref of refs) state.markAsset(ref, 'conflict');
      continue;
    }

    accepted.add(id);
    if (row) {
      state.counts.messages.skip++;
      for (const ref of refs) state.markAsset(ref, 'skip');
    } else {
      state.counts.messages.insert++;
      for (const [i, ref] of refs.entries()) {
        state.markAsset(ref, known.has(targetRefs[i]!) ? 'skip' : 'insert');
        known.set(targetRefs[i]!, hashes[i]!);
      }
      state.inserts.push({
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
  state.counts.conversations.skip++;
  state.fingerprints.push([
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

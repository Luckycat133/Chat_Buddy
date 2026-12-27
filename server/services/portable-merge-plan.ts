import type { messages } from '../../db/schema.js';
import { MAX_PORTABLE_BACKUP_BYTES, type PortableBackup } from '../../shared/contracts/portable-backup.js';
import { ApiError, ApiErrorCodes } from '../errors.js';
import { attachmentHash, digest } from './portable-merge-proof.js';
import { isSafePortableAttachment, STRICT_LOWER_UUID_PATTERN } from './portable-merge-guards.js';

type Cloud = NonNullable<PortableBackup['cloudAccount']>;
type PortableThread = Cloud['conversations'][number];
type Attachment = NonNullable<PortableBackup['attachments']>[number];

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

const stats = () => ({ insert: 0, skip: 0, conflict: 0 });

/** Read-only planning state for a validated archive. All DB reads and locks
 * remain with the transaction owner; building a plan does not authorize writes. */
export function createPortableMergePlan(archive: PortableBackup) {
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

  return { threads, candidateIds, index, state, unsupportedConversationIds, conflicts, assets };
}

type PortableMergePlan = ReturnType<typeof createPortableMergePlan>;

export function recordBlockedPortableThread(plan: PortableMergePlan, thread: PortableThread): void {
  const { state, unsupportedConversationIds } = plan;
  state.counts.conversations.conflict++;
  state.recordConflict('conversations', thread.id);
  if (unsupportedConversationIds.length < 50) unsupportedConversationIds.push(thread.id);
  state.counts.messages.conflict += thread.messages.length;
  for (const m of thread.messages) state.recordConflict('messages', m.id);
  for (const m of thread.messages) {
    for (const id of m.attachmentIds ?? []) state.markAsset(id, 'conflict');
  }
  state.fingerprints.push([thread.id, 'blocked']);
}

/** Finalize exactly once after reconciliation. Preserve binding order and
 * optional rebuild receipt fields for existing Web/iOS preview tokens. */
export function finalizePortableMergePlan(plan: PortableMergePlan, archiveSha256: string, rebuild: boolean) {
  const { state, index, assets, conflicts, unsupportedConversationIds } = plan;
  for (const [id] of index.manifest) {
    const status = assets.get(id) ?? 'skip';
    state.counts.attachments[status]++;
    if (status === 'conflict') state.recordConflict('attachments', id);
  }

  const binding = [
    archiveSha256,
    state.counts,
    state.inserts,
    state.fingerprints,
    [...assets].sort(),
  ];
  const fingerprint = digest(rebuild ? [...binding, 'rebuild-v1'] : binding);
  const receipt = {
    archiveSha256,
    counts: state.counts,
    conflicts,
    ...(rebuild
      ? { restoredConversationIds: [...state.restored.keys()], unsupportedConversationIds }
      : {}),
  };
  return { fingerprint, receipt };
}

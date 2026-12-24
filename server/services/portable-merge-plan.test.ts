import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { PortableBackupSchema, PortableMergeReceiptSchema } from '../../shared/contracts/portable-backup.js';
import {
  createPortableMergePlan,
  finalizePortableMergePlan,
  recordBlockedPortableThread,
} from './portable-merge-plan.js';

const golden = PortableBackupSchema.parse(JSON.parse(readFileSync(
  new URL('../../docs/fixtures/web-v2-cloud-backup-golden.json', import.meta.url),
  'utf8',
)));
const sha = '1'.repeat(64);

describe('portable merge planning', () => {
  it('indexes the shared Web/iOS fixture without changing the archive', () => {
    const before = JSON.stringify(golden);
    const { threads, candidateIds, index } = createPortableMergePlan(golden);
    expect(threads).toEqual(golden.cloudAccount!.conversations);
    expect(candidateIds).toEqual(['33333333-3333-4333-8333-333333333333']);
    expect([...index.occurrence]).toEqual(threads[0]!.messages.map(m => [m.id, 1]));
    expect([...index.manifest.keys()]).toEqual(golden.attachments!.map(a => a.id));
    expect([...index.assetBytes]).toEqual(golden.attachments!.map(a => [a.id, Buffer.byteLength(JSON.stringify(a))]));
    expect(JSON.stringify(golden)).toBe(before);
  });

  it('preserves the receipt and archived-only preview fingerprint for an unchanged merge', () => {
    for (const rebuild of [false, true]) {
      const plan = createPortableMergePlan(golden);
      const { fingerprint, receipt } = finalizePortableMergePlan(plan, sha, rebuild);
      expect(PortableMergeReceiptSchema.parse(receipt)).toEqual(receipt);
      const counts = {
        conversations: { insert: 0, skip: 0, conflict: 0 },
        messages: { insert: 0, skip: 0, conflict: 0 },
        attachments: { insert: 0, skip: 2, conflict: 0 },
      };
      expect(receipt.counts).toEqual(counts);
      expect(receipt).toEqual({
        archiveSha256: sha,
        counts,
        conflicts: { conversations: [], messages: [], attachments: [] },
        ...(rebuild ? { restoredConversationIds: [], unsupportedConversationIds: [] } : {}),
      });
      const binding = [sha, counts, [], [], []];
      expect(fingerprint).toBe(createHash('sha256').update(JSON.stringify(
        rebuild ? [...binding, 'rebuild-v1'] : binding,
      )).digest('hex'));
    }
  });

  it('keeps reconciliation accounting distinct from transaction mutations', () => {
    const plan = createPortableMergePlan(golden);
    const thread = plan.threads[0]!;
    recordBlockedPortableThread(plan, thread);
    const { receipt } = finalizePortableMergePlan(plan, sha, true);
    expect(receipt.unsupportedConversationIds).toEqual([thread.id]);
    expect(receipt.conflicts.conversations).toEqual([thread.id]);
    expect(receipt.conflicts.messages).toEqual(thread.messages.map(m => m.id));
    expect(receipt.counts.messages.conflict).toBe(thread.messages.length);
    expect(plan.state.inserts).toEqual([]);
    expect(plan.state.restored.size).toBe(0);
    expect(plan.state.restoredRows).toBe(0);
  });
});

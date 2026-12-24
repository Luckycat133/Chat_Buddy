import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { PortableBackupSchema, PortableMergeReceiptSchema } from '../../shared/contracts/portable-backup.js';
import { createPortableWireByteCounter } from './portable-live-export.js';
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

describe('portable merge planning & live export byte accounting', () => {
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

  it('matches serialized UTF-8 JSON bytes across multi-page arrays, attachments, and exact quota ceilings', () => {
    const conversations: Array<{ id: string; messages: Array<{ id: string; text: string }> }> = [];
    const draft: Record<string, unknown> = {
      _meta: { app: 'Chat Buddy', version: 2 },
      cloudAccount: { conversations },
    };
    const counter = createPortableWireByteCounter(draft, 65536);

    for (let i = 0; i < 260; i++) {
      const thread = { id: `t-${i}`, messages: [] as Array<{ id: string; text: string }> };
      counter.addArrayElement(thread, conversations.length);
      conversations.push(thread);
    }
    for (let i = 1; i < 260; i++) {
      const msg = { id: `m-${i}-1`, text: '中文🏮"\\\n' };
      counter.addArrayElement(msg, conversations[i]!.messages.length);
      conversations[i]!.messages.push(msg);
    }
    const extraMsg = { id: 'm-1-2', text: 'second' };
    counter.addArrayElement(extraMsg, conversations[1]!.messages.length);
    conversations[1]!.messages.push(extraMsg);
    expect(counter.totalBytes).toBe(Buffer.byteLength(JSON.stringify(draft)));

    const attachments: Array<{ id: string; mime: string }> = [];
    for (const asset of [{ id: 'a1', mime: 'image/png' }, { id: 'a2', mime: 'audio/wav' }]) {
      counter.addUniqueAttachment(asset, attachments.length);
      attachments.push(asset);
    }
    draft.attachments = attachments;
    const exactLimit = Buffer.byteLength(JSON.stringify(draft));
    expect(counter.totalBytes).toBe(exactLimit);

    const exactCounter = createPortableWireByteCounter({ items: [] }, Buffer.byteLength('{"items":["ok"]}'));
    exactCounter.addArrayElement('ok', 0);
    expect(exactCounter.totalBytes).toBe(Buffer.byteLength('{"items":["ok"]}'));
    expect(() => exactCounter.addArrayElement('x', 1)).toThrow();
  });
});

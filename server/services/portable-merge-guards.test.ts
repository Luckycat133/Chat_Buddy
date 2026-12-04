import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { resetServerEnvForTests } from '../config.js';
import {
  parseWithBudget,
  PortableUploadGate,
  validateSafeMetadata,
} from './portable-backup-validator.js';
import {
  hasPrivateDirectMembers,
  isEligiblePrivateDirectConversation,
  isSafePortableAttachment,
  issuePortableMergePreviewToken,
  PORTABLE_MERGE_PREVIEW_TTL_MS,
  readPortableMergeTokenDeadline,
  scopedAttachmentId,
  scopedMessageId,
  verifyPortableMergePreviewToken,
  type PortableArchiveScope,
} from './portable-merge-guards.js';

describe('portable-backup-validator & portable-merge-guards', () => {
  beforeEach(() => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('DATABASE_URL', 'postgres://localhost:5432/test');
    vi.stubEnv('SESSION_SIGNING_KEY', 'b'.repeat(64));
    resetServerEnvForTests();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetServerEnvForTests();
  });

  it('enforces structural token and nesting budgets without miscounting quoted delimiters', () => {
    const parsed = parseWithBudget('{"note":"a,{b:[1,2]},\\"escaped\\""}', { remaining: 4 }, 2);
    expect(parsed).toEqual({ note: 'a,{b:[1,2]},"escaped"' });

    expect(() => parseWithBudget('[[[1]]]', { remaining: 20 }, 2)).toThrow(
      /Unsupported or invalid Web v2 backup/,
    );
    expect(() => parseWithBudget('{"a":1,"b":2}', { remaining: 2 }, 4)).toThrow(
      /Unsupported or invalid Web v2 backup/,
    );
  });

  it('rejects secret-shaped metadata keys recursively regardless of casing or separators', () => {
    expect(() => validateSafeMetadata({ safe: [{ nested: 'ok' }] })).not.toThrow();
    expect(() => validateSafeMetadata({ nested: { 'apple_refresh-token': 'x' } })).toThrow(
      /Unsupported or invalid Web v2 backup/,
    );
    expect(() => validateSafeMetadata([{ sessionApiKey: 'secret' }])).toThrow(
      /Unsupported or invalid Web v2 backup/,
    );
  });

  it('bounds concurrent merge/upload slots and sliding large-upload byte budgets', () => {
    const gate = new PortableUploadGate({
      maxConcurrentMerges: 2,
      maxConcurrentUploads: 1,
      largeUploadThresholdBytes: 100,
      largeUploadMaxBytes: 250,
      largeUploadWindowMs: 1_000,
    });

    const releaseFirst = gate.acquireMergeSlot('acc-1');
    expect(() => gate.acquireMergeSlot('acc-1')).toThrow(/already in progress/);
    const releaseSecond = gate.acquireMergeSlot('acc-2');
    expect(() => gate.acquireMergeSlot('acc-3')).toThrow(/already in progress/);
    releaseFirst();
    releaseSecond();
    const releaseAgain = gate.acquireMergeSlot('acc-1');
    releaseAgain();

    const makeReply = () => {
      const raw = Object.assign(new EventEmitter(), { destroy: vi.fn(), destroyed: false });
      return { hijack: vi.fn(), raw } as unknown as FastifyReply;
    };
    const req1 = {} as FastifyRequest;
    const req2 = {} as FastifyRequest;
    const reply1 = makeReply();

    gate.admitUploadRequest(req1, reply1, 'acc-1');
    expect(() => gate.admitUploadRequest(req2, makeReply(), 'acc-2')).toThrow(
      /upload is already in progress/,
    );
    expect(gate.beginUploadProcessing(req1)).toBe(true);
    // Once processing starts, early socket close does not release the permit prematurely.
    gate.abortReceiptIfUnprocessed(req1);
    expect(() => gate.admitUploadRequest(req2, makeReply(), 'acc-2')).toThrow(
      /upload is already in progress/,
    );
    gate.finishUpload(req1);
    gate.admitUploadRequest(req2, makeReply(), 'acc-2');
    gate.abortReceiptIfUnprocessed(req2);

    gate.chargeLargeUploadBytes('acc-1', 150, 1_000);
    expect(() => gate.chargeLargeUploadBytes('acc-1', 150, 1_500)).toThrow(
      /Large backup upload budget exhausted/,
    );
    expect(() => gate.chargeLargeUploadBytes('acc-1', 150, 2_500)).not.toThrow();
  });

  it('validates private direct membership and deleted-thread eligibility consistently', () => {
    const scope: PortableArchiveScope = {
      accountId: randomUUID(),
      actorId: randomUUID(),
      socialGraphId: randomUUID(),
    };
    const conversationId = randomUUID();
    const characterId = randomUUID();

    const validMembers = [
      {
        conversationId,
        actorId: scope.actorId,
        memberStatus: 'active',
        type: 'human',
        actorStatus: 'active',
        accountId: scope.accountId,
        graphId: scope.socialGraphId,
      },
      {
        conversationId,
        actorId: characterId,
        memberStatus: 'active',
        type: 'character',
        actorStatus: 'active',
        accountId: null,
        graphId: scope.socialGraphId,
      },
    ];

    expect(hasPrivateDirectMembers(validMembers, scope)).toBe(true);
    expect(
      hasPrivateDirectMembers(
        [
          ...validMembers,
          {
            conversationId,
            actorId: randomUUID(),
            memberStatus: 'active',
            type: 'human',
            actorStatus: 'active',
            accountId: randomUUID(),
            graphId: scope.socialGraphId,
          },
        ],
        scope,
      ),
    ).toBe(false);

    const deletedConversation: Parameters<typeof isEligiblePrivateDirectConversation>[1] = {
      id: conversationId,
      socialGraphId: scope.socialGraphId,
      type: 'direct',
      status: 'deleted',
      publicName: null,
      avatarAssetId: null,
      createdByActorId: scope.actorId,
      importKey: null,
      createdAt: new Date(),
    };

    expect(
      isEligiblePrivateDirectConversation(
        { id: conversationId, type: 'direct' },
        deletedConversation,
        validMembers,
        scope,
        false,
      ),
    ).toBe(false);
    expect(
      isEligiblePrivateDirectConversation(
        { id: conversationId, type: 'direct' },
        deletedConversation,
        validMembers,
        scope,
        true,
      ),
    ).toBe(true);
  });

  it('derives deterministic account/conversation-scoped IDs, checks image headers, and verifies preview tokens', () => {
    const scopeA: PortableArchiveScope = {
      accountId: '11111111-1111-4111-8111-111111111111',
      actorId: '22222222-2222-4222-8222-222222222222',
      socialGraphId: '33333333-3333-4333-8333-333333333333',
    };
    const scopeB: PortableArchiveScope = {
      ...scopeA,
      accountId: '44444444-4444-4444-8444-444444444444',
    };
    const cid = '55555555-5555-4555-8555-555555555555';
    const src = '66666666-6666-4666-8666-666666666666';

    const idA = scopedMessageId(scopeA, cid, src);
    expect(idA).toBe(scopedMessageId(scopeA, cid, src));
    expect(idA).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(idA).not.toBe(scopedMessageId(scopeB, cid, src));

    const attA = scopedAttachmentId(scopeA, cid, 'att-1');
    expect(attA).toMatch(/^backup:[0-9a-f]{64}$/);
    expect(attA).not.toBe(scopedAttachmentId(scopeB, cid, 'att-1'));

    const pngHeader = Buffer.from('89504e470d0a1a0a0000000d', 'hex').toString('base64');
    expect(
      isSafePortableAttachment({
        id: 'a1',
        name: 'ok.png',
        mimeType: 'image/png',
        byteLength: 12,
        contentBase64: pngHeader,
      }),
    ).toBe(true);
    expect(
      isSafePortableAttachment({
        id: 'a2',
        name: 'spoof.png',
        mimeType: 'image/png',
        byteLength: 4,
        contentBase64: Buffer.from('not-png').toString('base64'),
      }),
    ).toBe(false);

    const now = 1_800_000_000_000;
    const token = issuePortableMergePreviewToken(scopeA, 'fp-123', now + 60_000);
    expect(readPortableMergeTokenDeadline(token, now)).toBe(now + 60_000);
    expect(() => verifyPortableMergePreviewToken(token, scopeA, 'fp-123', now)).not.toThrow();
    expect(() => verifyPortableMergePreviewToken(token, scopeA, 'fp-tampered', now)).toThrow(
      /Merge preview expired or changed/,
    );
    expect(() =>
      readPortableMergeTokenDeadline(token, now + PORTABLE_MERGE_PREVIEW_TTL_MS + 1),
    ).toThrow(/Merge preview expired or changed/);
  });
});

describe('compareBigIntStrings numeric advisory lock ordering', () => {
  it('orders multi-digit 63-bit advisory keys numerically rather than lexicographically', async () => {
    const { compareBigIntStrings } = await import('./portable-merge-guards.js');
    const rawKeys = [
      '1000000000000000000',
      '99999999999999999',
      '200000000000000000',
      '999999999999999999',
    ];
    // Lexicographical .sort() would put '1000000000000000000' BEFORE '99999999999999999'.
    const sorted = [...rawKeys].sort(compareBigIntStrings);
    expect(sorted).toEqual([
      '99999999999999999',
      '200000000000000000',
      '999999999999999999',
      '1000000000000000000',
    ]);
  });
});

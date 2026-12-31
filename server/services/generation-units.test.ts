import { describe, expect, it, vi } from 'vitest';
import { MemoryConfidence, MemoryType } from '../../shared/contracts/enums.js';
import {
  extractMemoryPatches,
  extractToolRequests,
  parseEnvelopeObject,
  replyBubbleEventKey,
  replyDecisionKey,
} from './generation.js';
import { persistMemoryPatches } from './generation-persistence.js';
import { parseCompletionBubbles } from './generation-replies.js';
import type { ConversationWriteTransaction } from './conversation-writes.js';

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = 'postgres://localhost:5432/test';
process.env.SESSION_SIGNING_KEY = '0'.repeat(32);

describe('generation envelope & persistence key helpers', () => {
  it('unwraps optional json code fences and rejects arrays or plain prose', () => {
    expect(parseEnvelopeObject('```json\n{"message":"hello"}\n```')).toEqual({
      message: 'hello',
    });
    expect(parseEnvelopeObject('{"tool_requests":[]}')).toEqual({ tool_requests: [] });
    expect(parseEnvelopeObject('["not-an-object"]')).toBeNull();
    expect(parseEnvelopeObject('Just plain chat reply')).toBeNull();
    expect(parseEnvelopeObject('{broken json')).toBeNull();
  });

  it('bounds legacy envelope bubbles and rejects NUL before persistence like native tools', () => {
    const content = JSON.stringify({ messages: [
      { text: 'invalid\u0000input' },
      ...Array.from({ length: 16 }, (_, i) => ({ text: `${i}${'🌸'.repeat(2100)}` })),
    ] });
    const bubbles = parseCompletionBubbles({ content, model: 'fixture' });
    expect(bubbles).toHaveLength(7); // eight proposed slots, one unsafe bubble rejected
    expect(bubbles.every(bubble => Array.from(bubble.text).length === 2000 && !bubble.text.includes('\u0000'))).toBe(true);
  });

  it('builds stable decision and bubble event idempotency keys', () => {
    const decision = replyDecisionKey('burst-1', 'actor-char');
    expect(decision).toBe('burst-1:actor-char');
    expect(replyBubbleEventKey(decision, 0)).toBe('reply_bubble:burst-1:actor-char:0');
    expect(replyBubbleEventKey(decision, 2)).toBe('reply_bubble:burst-1:actor-char:2');
  });

  it('drops malformed tool_requests envelopes safely without throwing', () => {
    expect(
      extractToolRequests(
        JSON.stringify({
          tool_requests: [{ toolName: 'weather', arguments: { city: 'Singapore' } }],
        }),
      ),
    ).toEqual([{ toolName: 'weather', arguments: { city: 'Singapore' } }]);
    expect(extractToolRequests(JSON.stringify({ tool_requests: [{ toolName: '' }] }))).toEqual([]);
  });

  it('dedupes normalized memory_patches and counts policy-widening rejections', () => {
    const extraction = extractMemoryPatches(
      JSON.stringify({
        memory_patches: [
          {
            type: MemoryType.Private,
            objectiveFact: 'User likes   matcha  latte',
            subjectiveInterpretation: 'Remember beverage preference',
            confidence: MemoryConfidence.Observed,
          },
          {
            type: MemoryType.Private,
            objectiveFact: 'user likes matcha latte',
            subjectiveInterpretation: 'Duplicate normalized fact',
            confidence: MemoryConfidence.Reported,
          },
          {
            type: MemoryType.Private,
            objectiveFact: 'Unauthorized share override',
            subjectiveInterpretation: 'Tries to widen access',
            confidence: MemoryConfidence.Observed,
            sharePolicy: { conversationIds: ['other'] },
          },
        ],
      }),
    );

    expect(extraction.accepted).toHaveLength(1);
    expect(extraction.accepted[0]?.objectiveFact).toBe('User likes   matcha  latte');
    expect(extraction.rejected).toBe(1);
  });

  it('persists memory patches and emits structured info log via createLogger', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const valuesMock = vi.fn().mockResolvedValue(undefined);
    const insertMock = vi.fn().mockReturnValue({ values: valuesMock });
    const tx = { insert: insertMock } as unknown as ConversationWriteTransaction;

    await persistMemoryPatches(tx, {
      conversationId: 'conv-1',
      characterActorId: 'actor-char',
      patches: [
        {
          type: MemoryType.Private,
          objectiveFact: 'Prefers oat milk',
          subjectiveInterpretation: 'Dietary preference',
          confidence: MemoryConfidence.Observed,
        },
      ],
      source: { eventId: 'evt-1', actorId: 'actor-human' },
      scope: { relationshipId: null, conversationId: 'conv-1' } as never,
    });

    expect(insertMock).toHaveBeenCalledTimes(1);
    expect(valuesMock).toHaveBeenCalledTimes(1);
    expect(stdoutSpy).toHaveBeenCalled();
    const lastOutput = stdoutSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(lastOutput).toContain('ai_memory_patches_persisted');
    expect(lastOutput).toContain('conv-1');
    stdoutSpy.mockRestore();
  });
});

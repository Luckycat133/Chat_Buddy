/**
 * AI generation service: orchestrates prompt compilation, model gateway
 * invocation (with empty-reply recovery), capability rounds, and atomic
 * conversation persistence.
 *
 * Invariants (DOMAIN_ARCHITECTURE §10-§11):
 *   - Generation never runs for hidden AI conversations (their writes
 *     come from the hidden worker only).
 *   - Failures are logged and swallowed; they must never fail the user
 *     request that triggered them.
 */
import { and, eq, isNotNull } from 'drizzle-orm';
import type { Database } from '../../db/index.js';
import {
  actors,
  conversationMembers,
  conversations,
  messageBursts,
} from '../../db/schema.js';
import { compilePrompt } from '../runtime/prompts/compiler.js';
import { authorizedReplyAudience } from './generation-authorization.js';
import { abortableReplyWork, claimOrdinaryReply, ReplyRevokedError } from './reply-turn-registry.js';
import {
  createChatCompletion,
  DEFAULT_GATEWAY_MODEL,
  ModelGatewayError,
  ModelGatewayErrorCode,
  type ChatCompletionResult,
} from './model-gateway.js';
import {
  fallbackReplyText,
  intentionalSilence,
  SEND_MESSAGE_TOOLS,
} from './generation-replies.js';
import {
  resolveReplyFromCompletion,
  type ResolvedCompletionReply,
} from './generation-capabilities.js';
import {
  persistGeneratedCharacterTurn,
  hasPriorCharacterReply,
  replyDecisionKey,
} from './generation-persistence.js';

export {
  fallbackReplyText,
  filterEchoedReplies,
  MAX_SEND_DELAY_MS,
  MAX_SEND_MESSAGE_TEXT_CHARS,
  parseEnvelopeObject,
  parseReplyContent,
  parseSendMessageToolCalls,
  SEND_MESSAGE_TOOL,
  SEND_MESSAGE_TOOL_NAME,
  SEND_MESSAGE_TOOLS,
  type SendMessageBubble,
  splitPlainReplyIntoBubbles,
} from './generation-replies.js';

export {
  extractMemoryPatches,
  extractToolRequests,
  type MemoryPatchExtraction,
  type MemoryPatchInput,
  type ResolvedCompletionReply,
  resolveReplyFromCompletion,
  resolveWeatherToolReply,
} from './generation-capabilities.js';

export {
  persistGeneratedCharacterTurn,
  persistMemoryPatches,
  replyBubbleEventKey,
  replyDecisionKey,
} from './generation-persistence.js';

function buildSystemPrompt(sections: {
  persona: string;
  actorState: string;
  relationship: string;
  memories: string;
  socialContext: string;
  capabilities: string;
  outputSchema: string;
  productPolicy: string;
}): string {
  return [
    sections.persona,
    sections.actorState,
    sections.relationship,
    sections.memories,
    sections.socialContext,
    sections.capabilities,
    sections.outputSchema,
    sections.productPolicy,
    "Always reply in the same language as the user's most recent message.",
  ]
    .filter((s) => s.length > 0)
    .join('\n\n');
}

function buildUserPrompt(sections: {
  burst: string;
  recentEvents: string;
}): string {
  return [sections.burst, sections.recentEvents]
    .filter((s) => s.length > 0)
    .join('\n\n');
}

async function requestCharacterTurnReply(
  db: Database,
  input: {
    conversationId: string;
    system: string;
    prompt: string;
    model: string;
    burstContents: string[];
    signal: AbortSignal;
    assertCurrent: () => Promise<void>;
  },
): Promise<{
  resolved: ResolvedCompletionReply;
  modelUsed: string;
  degraded: boolean;
}> {
  const { conversationId, system, prompt, model, burstContents, signal, assertCurrent } = input;
  const request = async (maxTokens: number) => {
    await assertCurrent();
    const completion = await abortableReplyWork(signal, () => createChatCompletion({
      model, system, prompt, maxTokens, tools: SEND_MESSAGE_TOOLS,
      signal, beforeAttempt: assertCurrent,
    }));
    await assertCurrent();
    return completion;
  };
  const resolve = async (completion: ChatCompletionResult): Promise<ResolvedCompletionReply> => {
    if (intentionalSilence(completion)) return { bubbles: [], memoryPatches: { accepted: [], rejected: 0 }, silent: true };
    return resolveReplyFromCompletion(db, {
      conversationId, completion, system, prompt, model, burstContents, signal, assertCurrent,
    });
  };
  let completion: ChatCompletionResult | null = null;
  try {
    completion = await request(2048);
  } catch (err) {
    if (!(err instanceof ModelGatewayError) || err.code !== ModelGatewayErrorCode.EmptyResponse) throw err;
  }
  let degraded = false;
  let resolved: ResolvedCompletionReply = completion
    ? await resolve(completion)
    : { bubbles: [], memoryPatches: { accepted: [], rejected: 0 } };

  if (resolved.bubbles.length === 0 && !resolved.silent) {
    if (resolved.toolRoundUsed) throw new Error('Weather follow-up emitted no non-echo reply');
    let retryCompletion: ChatCompletionResult | null;
    try {
      retryCompletion = await request(4096);
    } catch (err) {
      // Cancellation and real provider failures are not intentional silence
      // or evidence that a fallback message was authorized.
      if (!(err instanceof ModelGatewayError) || err.code !== ModelGatewayErrorCode.EmptyResponse) throw err;
      retryCompletion = null;
    }
    if (retryCompletion) {
      completion = retryCompletion;
      resolved = await resolve(retryCompletion);
    }
    if (resolved.bubbles.length === 0 && !resolved.silent) {
      if (resolved.toolRoundUsed) throw new Error('Weather follow-up emitted no non-echo reply');
      await assertCurrent();
      resolved = {
        bubbles: [{ text: fallbackReplyText(burstContents), sendDelayMs: 0 }],
        memoryPatches: { accepted: [], rejected: 0 },
      };
      degraded = true;
      console.warn(JSON.stringify({
        level: 'warn', msg: 'ai_reply_degraded_empty_response',
        conversationId, model: completion?.model ?? model,
      }));
    }
  }
  return { resolved, modelUsed: completion?.model ?? model, degraded };
}

function logFailure(error: unknown, conversationId: string, actorId?: string) {
  if (error instanceof ReplyRevokedError) return;
  // Do not include provider body/prompt/private data in error logs.
  console.error(JSON.stringify({
    level: 'error', msg: 'ai_generation_failed',
    conversationId, actorId,
    code: error instanceof ModelGatewayError ? error.code : 'generation_failed',
  }));
}

/** Fire-and-forget contract: never throws to the caller. An individual
 * character's failure cannot consume another character's ordinary turn.
 * No scheduler/attention worker is registered here. */
export async function generateRepliesForConversation(
  db: Database,
  conversationId: string,
  triggerBurstId: string | null,
): Promise<void> {
  try {
    if (!triggerBurstId) return;
    const burstId = triggerBurstId.toLowerCase();
    const [conv] = await db.select().from(conversations).where(eq(conversations.id, conversationId));
    if (!conv || conv.status !== 'active' || conv.type === 'hidden_ai_direct') return;
    const [trigger] = await db.select({ sender: messageBursts.senderActorId }).from(messageBursts)
      .where(and(eq(messageBursts.id, burstId), eq(messageBursts.conversationId, conv.id), isNotNull(messageBursts.closedAt)));
    if (!trigger) return;

    const members = await db.select({
      actorId: actors.id, type: actors.type, status: actors.status, accountId: actors.accountId,
    }).from(conversationMembers).innerJoin(actors, eq(actors.id, conversationMembers.actorId))
      .where(and(eq(conversationMembers.conversationId, conv.id), eq(conversationMembers.status, 'active')))
      .orderBy(actors.id);
    if (!members.some(member => member.actorId === trigger.sender && member.type === 'human' && member.status === 'active')) return;
    const characters = members.filter(member => member.type === 'character' && member.status === 'active' && member.actorId !== trigger.sender);
    if (!characters.length) return;
    const { serverEnv } = await import('../config.js');
    const model = serverEnv().MODEL_GATEWAY_MODEL ?? DEFAULT_GATEWAY_MODEL;

    // Reserve all per-character turns before the first async model call.
    // Duplicate invocations cannot slip into the later actors' slots while
    // an earlier actor is still running. Deadlines start when each runs.
    const claimed = characters.flatMap(character => {
      const decision = replyDecisionKey(burstId, character.actorId);
      const claim = claimOrdinaryReply(db, {
        key: `${conv.id}:${decision}`, conversationId: conv.id,
        characterActorId: character.actorId, direct: conv.type === 'direct',
        members: members.map(member => member.actorId),
        accounts: members.flatMap(member => member.accountId ? [member.accountId] : []),
      });
      return claim ? [{ character, decision, claim }] : [];
    });
    for (const { character, decision, claim } of claimed) {
      claim.start();
      let terminal = false;
      try {
        if (await hasPriorCharacterReply(db, conv, character.actorId, decision)) continue;
        claim.signal.throwIfAborted();
        const sections = await compilePrompt(db, { actorId: character.actorId, burstId, conversationId: conv.id });
        const provenance = sections.provenance;
        if (!provenance?.burstContents.length) { terminal = true; continue; }
        const { burstContents, scope, source } = provenance;
        const assertCurrent = async () => {
          claim.signal.throwIfAborted();
          if (!(await authorizedReplyAudience(db, {
            conversationId: conv.id, graphId: conv.socialGraphId,
            triggerBurstId: burstId, characterActorId: character.actorId, scope,
          }))) throw new ReplyRevokedError();
          claim.signal.throwIfAborted();
        };
        const { resolved, modelUsed, degraded } = await requestCharacterTurnReply(db, {
          conversationId: conv.id, system: buildSystemPrompt(sections), prompt: buildUserPrompt(sections),
          model, burstContents, signal: claim.signal, assertCurrent,
        });
        await assertCurrent();
        if (resolved.silent) { terminal = true; continue; }
        const status = await persistGeneratedCharacterTurn(db, {
          conversation: conv, characterActorId: character.actorId, decision, triggerBurstId: burstId,
          signal: claim.signal, resolved, modelUsed, degraded, scope, source,
        });
        terminal = status === 'revoked';
      } catch (error) {
        terminal = error instanceof ReplyRevokedError;
        logFailure(error, conv.id, character.actorId);
      } finally {
        claim.finish(terminal);
      }
    }
  } catch (error) {
    logFailure(error, conversationId);
  }
}

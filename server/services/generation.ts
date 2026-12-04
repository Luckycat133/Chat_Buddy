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
import { and, eq, ne } from 'drizzle-orm';
import type { Database } from '../../db/index.js';
import {
  actors,
  conversationMembers,
  conversations,
  messageBursts,
} from '../../db/schema.js';
import { compilePrompt } from '../runtime/prompts/compiler.js';
import { findConversationEvent } from './conversation-writes.js';
import {
  createChatCompletion,
  DEFAULT_GATEWAY_MODEL,
  ModelGatewayError,
  ModelGatewayErrorCode,
  type ChatCompletionResult,
} from './model-gateway.js';
import {
  fallbackReplyText,
  SEND_MESSAGE_TOOLS,
} from './generation-replies.js';
import {
  resolveReplyFromCompletion,
  type ResolvedCompletionReply,
} from './generation-capabilities.js';
import {
  persistGeneratedCharacterTurn,
  replyBubbleEventKey,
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
  },
): Promise<{
  resolved: ResolvedCompletionReply;
  modelUsed: string;
  degraded: boolean;
}> {
  const { conversationId, system, prompt, model, burstContents } = input;

  let completion: ChatCompletionResult | null = null;
  try {
    completion = await createChatCompletion({
      model,
      system,
      prompt,
      maxTokens: 2048,
      tools: SEND_MESSAGE_TOOLS,
    });
  } catch (err) {
    if (
      !(err instanceof ModelGatewayError) ||
      err.code !== ModelGatewayErrorCode.EmptyResponse
    ) {
      throw err;
    }
  }

  let degraded = false;
  let resolved: ResolvedCompletionReply = completion
    ? await resolveReplyFromCompletion(db, {
        conversationId,
        completion,
        system,
        prompt,
        model,
        burstContents,
      })
    : { bubbles: [], memoryPatches: { accepted: [], rejected: 0 } };

  if (resolved.bubbles.length === 0) {
    let retryCompletion: ChatCompletionResult | null;
    try {
      retryCompletion = await createChatCompletion({
        model,
        system,
        prompt,
        maxTokens: 4096,
        tools: SEND_MESSAGE_TOOLS,
      });
    } catch {
      retryCompletion = null;
    }
    if (retryCompletion) {
      completion = retryCompletion;
      resolved = await resolveReplyFromCompletion(db, {
        conversationId,
        completion: retryCompletion,
        system,
        prompt,
        model,
        burstContents,
      });
    }
    if (resolved.bubbles.length === 0) {
      resolved = {
        bubbles: [{ text: fallbackReplyText(burstContents), sendDelayMs: 0 }],
        memoryPatches: { accepted: [], rejected: 0 },
      };
      degraded = true;
      console.warn(
        JSON.stringify({
          level: 'warn',
          msg: 'ai_reply_degraded_empty_response',
          conversationId,
          model: completion?.model ?? model,
        }),
      );
    }
  }

  return {
    resolved,
    modelUsed: completion?.model ?? model,
    degraded,
  };
}

/**
 * Generate replies for every active character member of the conversation.
 * Fire-and-forget contract: never throws to the caller.
 */
export async function generateRepliesForConversation(
  db: Database,
  conversationId: string,
  triggerBurstId: string | null,
): Promise<void> {
  try {
    if (!triggerBurstId) return;
    const [conv] = await db
      .select()
      .from(conversations)
      .where(eq(conversations.id, conversationId))
      .limit(1);
    if (!conv || conv.status !== 'active' || conv.type === 'hidden_ai_direct') return;

    const [trigger] = await db
      .select({ sender: messageBursts.senderActorId })
      .from(messageBursts)
      .where(
        and(
          eq(messageBursts.id, triggerBurstId),
          eq(messageBursts.conversationId, conversationId),
        ),
      );
    if (!trigger) return;

    const characters = await db
      .select({
        actorId: actors.id,
        name: actors.publicName,
      })
      .from(conversationMembers)
      .innerJoin(actors, eq(actors.id, conversationMembers.actorId))
      .where(
        and(
          eq(conversationMembers.conversationId, conversationId),
          eq(conversationMembers.status, 'active'),
          eq(actors.type, 'character'),
          ne(actors.id, trigger.sender),
        ),
      );
    if (characters.length === 0) return;

    const { serverEnv } = await import('../config.js');
    const model = serverEnv().MODEL_GATEWAY_MODEL ?? DEFAULT_GATEWAY_MODEL;

    for (const character of characters) {
      const decision = replyDecisionKey(triggerBurstId, character.actorId);
      if (await findConversationEvent(db, conv, replyBubbleEventKey(decision, 0))) {
        continue;
      }

      const sections = await compilePrompt(db, {
        actorId: character.actorId,
        burstId: triggerBurstId,
        conversationId,
      });
      const provenance = sections.provenance;
      if (!provenance?.burstContents.length) continue;

      const { burstContents, scope, source } = provenance;
      const system = buildSystemPrompt(sections);
      const prompt = buildUserPrompt(sections);

      const { resolved, modelUsed, degraded } = await requestCharacterTurnReply(db, {
        conversationId,
        system,
        prompt,
        model,
        burstContents,
      });

      await persistGeneratedCharacterTurn(db, {
        conversation: conv,
        characterActorId: character.actorId,
        decision,
        resolved,
        modelUsed,
        degraded,
        scope,
        source,
      });
    }
  } catch (err) {
    const code =
      err instanceof ModelGatewayError ? err.code : 'generation_failed';
    const detail = err instanceof Error ? err.message : 'unknown';
    console.error(
      JSON.stringify({
        level: 'error',
        msg: 'ai_generation_failed',
        code,
        detail,
      }),
    );
  }
}

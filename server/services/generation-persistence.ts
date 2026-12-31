import type { Database } from '../../db/index.js';
import { memoryItems, type conversations } from '../../db/schema.js';
import { MessageKind } from '../../shared/contracts/enums.js';
import {
  hasVisibleSource,
  isPromptScopeCurrent,
  readPromptAudience,
  type GeneratedScope,
} from '../runtime/prompts/privacy.js';
import {
  appendConversationMessage,
  findConversationEvent,
  withConversationWrite,
  type ConversationWriteTransaction,
} from './conversation-writes.js';
import type { MemoryPatchInput, ResolvedCompletionReply } from './generation-capabilities.js';
import { createLogger } from '../logger.js';
import { lockActiveConversationContacts } from './contact-relationships.js';

function logger() {
  return createLogger();
}

type StoredConversation = typeof conversations.$inferSelect;

export function replyDecisionKey(triggerBurstId: string, characterActorId: string): string {
  return `${triggerBurstId}:${characterActorId}`;
}

export function replyBubbleEventKey(decision: string, index: number): string {
  return `reply_bubble:${decision}:${index}`;
}

/** Generated facts inherit the scope of their observed conversation. */
export async function persistMemoryPatches(
  tx: ConversationWriteTransaction,
  input: {
    conversationId: string;
    characterActorId: string;
    patches: MemoryPatchInput[];
    source: { eventId: string; actorId: string };
    scope: GeneratedScope;
  },
): Promise<void> {
  for (const patch of input.patches) {
    await tx.insert(memoryItems).values({
      ownerActorId: input.characterActorId,
      relationshipId: input.scope.relationshipId,
      sourceEventId: input.source.eventId,
      sourceActorId: input.source.actorId,
      type: input.scope.relationshipId ? 'private' : 'shared',
      objectiveFact: patch.objectiveFact,
      subjectiveInterpretation: patch.subjectiveInterpretation,
      confidence: patch.confidence,
      visibilityPolicy: input.scope,
      sharePolicy: { conversationIds: [input.conversationId] },
      relevanceTags: [],
    });
  }
  logger().info(
    { conversationId: input.conversationId, count: input.patches.length },
    'ai_memory_patches_persisted',
  );
}

/**
 * Persist all generated bubbles and validated memory patches for one character
 * turn inside a single advisory-locked conversation write transaction.
 */
export async function persistGeneratedCharacterTurn(
  db: Database,
  input: {
    conversation: Pick<StoredConversation, 'id' | 'socialGraphId'>;
    characterActorId: string;
    decision: string;
    resolved: ResolvedCompletionReply;
    modelUsed: string;
    degraded: boolean;
    scope: GeneratedScope;
    source: { eventId: string; actorId: string } | null | undefined;
  },
): Promise<void> {
  const { conversation: expectedConversation, characterActorId, decision, resolved } = input;
  const conversationId = expectedConversation.id;

  await withConversationWrite(db, conversationId, async (tx, conversation) => {
    if (
      !conversation ||
      conversation.socialGraphId !== expectedConversation.socialGraphId ||
      (await findConversationEvent(tx, conversation, replyBubbleEventKey(decision, 0)))
    ) {
      return;
    }
    await lockActiveConversationContacts(tx, conversationId);
    const audience = await readPromptAudience(tx, conversationId);
    if (!audience || !(await isPromptScopeCurrent(tx, audience, characterActorId, input.scope))) {
      return;
    }

    // Timestamps carry typing rhythm without sleeping inside the transaction.
    const now = Date.now();
    let cumulativeDelayMs = 0;
    for (const [index, bubble] of resolved.bubbles.entries()) {
      await appendConversationMessage(
        tx,
        conversation,
        {
          senderActorId: characterActorId,
          clientIdempotencyKey: `ai:burst:${decision}:${index}`,
          kind: MessageKind.Text,
          content: bubble.text,
          createdAt: new Date(now + cumulativeDelayMs),
        },
        {
          openBurst: true,
          event: {
            idempotencyKey: replyBubbleEventKey(decision, index),
            causedByEventId: input.source?.eventId,
            payload: {
              model: input.modelUsed,
              ...(bubble.sendDelayMs > 0 ? { sendDelayMs: bubble.sendDelayMs } : {}),
              ...(input.degraded ? { degraded: true } : {}),
            },
          },
        },
      );
      cumulativeDelayMs += bubble.sendDelayMs;
    }

    // §7.4 step 7: persist approved memory patches atomically with the reply.
    if (resolved.memoryPatches.rejected > 0) {
      logger().warn(
        { conversationId, count: resolved.memoryPatches.rejected },
        'ai_memory_patches_rejected',
      );
    }
    if (
      resolved.memoryPatches.accepted.length > 0 &&
      (input.scope.relationshipId || audience.type === 'group') &&
      input.source &&
      input.source.actorId !== characterActorId &&
      (await hasVisibleSource(tx, audience, input.source.eventId, input.source.actorId))
    ) {
      await persistMemoryPatches(tx, {
        conversationId,
        characterActorId,
        patches: resolved.memoryPatches.accepted,
        source: input.source,
        scope: input.scope,
      });
    }
  });
}

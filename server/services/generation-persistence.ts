import { and, eq, sql } from 'drizzle-orm';
import type { Database } from '../../db/index.js';
import { conversationMembers, memoryItems, messages, type conversations } from '../../db/schema.js';
import { MessageKind } from '../../shared/contracts/enums.js';
import {
  hasVisibleSource,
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
import { lockContactActors } from './contact-relationships.js';
import { contactAccountsActive } from './contact-accounts.js';
import { authorizedReplyAudience } from './generation-authorization.js';
import { ReplyRevokedError } from './reply-turn-registry.js';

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

/** Older reply writers could commit a message before its required event.
 * The reserved key and actual character sender are ambiguous delivery
 * evidence: do not generate a duplicate or call a human's colliding key
 * an AI receipt. Existing event receipts still have first priority. */
export async function hasPriorCharacterReply(
  db: Pick<Database, 'select'>,
  conversation: Pick<StoredConversation, 'id' | 'socialGraphId'>,
  characterActorId: string,
  decision: string,
): Promise<boolean> {
  if (await findConversationEvent(db, conversation, replyBubbleEventKey(decision, 0))) return true;
  const prefix = `ai:burst:${decision}:`;
  const [message] = await db.select({ id: messages.id }).from(messages).where(and(
    eq(messages.conversationId, conversation.id),
    eq(messages.senderActorId, characterActorId),
    sql`left(${messages.clientIdempotencyKey}, ${prefix.length}) = ${prefix}`,
  )).limit(1);
  return !!message;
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
    triggerBurstId: string;
    signal: AbortSignal;
    resolved: ResolvedCompletionReply;
    modelUsed: string;
    degraded: boolean;
    scope: GeneratedScope;
    source: { eventId: string; actorId: string } | null | undefined;
  },
): Promise<'committed' | 'duplicate' | 'revoked'> {
  const { conversation: expectedConversation, characterActorId, decision, resolved } = input;
  const conversationId = expectedConversation.id;

  return withConversationWrite(db, conversationId, async (tx, conversation) => {
    if (input.signal.aborted || !conversation || conversation.socialGraphId !== expectedConversation.socialGraphId) return 'revoked';
    if (await hasPriorCharacterReply(tx, conversation, characterActorId, decision)) return 'duplicate';

    // Order matches the contact/account deletion protocol. Hold these row
    // locks only during authorization and atomic message/memory persistence.
    const active = await tx.select({ id: conversationMembers.actorId }).from(conversationMembers).where(and(
      eq(conversationMembers.conversationId, conversationId), eq(conversationMembers.status, 'active'),
    ));
    const participantIds = active.map(member => member.id);
    if (!(await contactAccountsActive(tx, participantIds, true))) return 'revoked';
    await lockContactActors(tx, participantIds);
    const check = () => authorizedReplyAudience(tx, {
      conversationId, graphId: conversation.socialGraphId,
      triggerBurstId: input.triggerBurstId, characterActorId, scope: input.scope,
    });
    const audience = await check();
    if (!audience || input.signal.aborted) return 'revoked';

    // Timestamps carry typing rhythm without sleeping inside the transaction.
    const now = Date.now();
    let cumulativeDelayMs = 0;
    for (const [index, bubble] of resolved.bubbles.entries()) {
      input.signal.throwIfAborted();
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
    input.signal.throwIfAborted();
    // If a source was withdrawn by a non-contact writer during persistence,
    // abort the whole transaction rather than retaining a partial reply.
    if (!(await check())) throw new ReplyRevokedError();
    input.signal.throwIfAborted();
    return 'committed';
  });
}

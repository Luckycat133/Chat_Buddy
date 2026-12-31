import { and, eq, isNotNull } from 'drizzle-orm';
import type { Database } from '../../db/index.js';
import { messageBursts, messages } from '../../db/schema.js';
import { isPromptScopeCurrent, readPromptAudience, visiblePromptMessages, type GeneratedScope } from '../runtime/prompts/privacy.js';
import { contactAccountsActive, readContactPreference } from './contact-accounts.js';
import { findRelationship } from './contact-relationships.js';

type Reader = Pick<Database, 'select' | 'selectDistinct'>;

/** Ordinary replies require the actual closed human burst, active audience,
 * and currently accepted direct contact. Existing invited/admitted direct
 * conversations with no relationship row remain usable; retained deleted,
 * blocked or ambiguous relationships never grant new generation. */
export async function authorizedReplyAudience(db: Reader, input: {
  conversationId: string;
  graphId: string;
  triggerBurstId: string;
  characterActorId: string;
  scope: GeneratedScope;
}) {
  const audience = await readPromptAudience(db, input.conversationId);
  if (!audience || audience.type === 'hidden_ai_direct' || audience.graphId !== input.graphId ||
      !audience.members.some(member => member.id === input.characterActorId && member.type === 'character')) return null;
  if (!(await contactAccountsActive(db, audience.members.map(member => member.id)))) return null;
  const [trigger] = await db.select({ sender: messageBursts.senderActorId }).from(messageBursts).where(and(
    eq(messageBursts.id, input.triggerBurstId),
    eq(messageBursts.conversationId, input.conversationId),
    isNotNull(messageBursts.closedAt),
  ));
  if (!trigger || !audience.members.some(member => member.id === trigger.sender && member.type === 'human')) return null;
  const [source] = await db.select({ id: messages.id }).from(messages).where(and(
    visiblePromptMessages(audience), eq(messages.burstId, input.triggerBurstId),
    eq(messages.senderActorId, trigger.sender),
  )).limit(1);
  if (!source) return null;
  if (audience.type === 'direct') {
    const relationship = await findRelationship(db, trigger.sender, input.characterActorId);
    if (relationship) {
      if (relationship.state !== 'accepted' || relationship.id !== audience.relationshipId) return null;
      for (const owner of [trigger.sender, input.characterActorId]) {
        if ((await readContactPreference(db, relationship.id, owner))?.allowDirectMessage === false) return null;
      }
    }
  }
  return await isPromptScopeCurrent(db, audience, input.characterActorId, input.scope) ? audience : null;
}

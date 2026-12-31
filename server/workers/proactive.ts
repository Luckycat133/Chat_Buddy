/** Proactive deliveries commit one message + receipt + terminal state
 * transactionally. A short durable lease fences returning/stalled workers;
 * the model runs outside DB locks. Push is post-commit, permission-gated
 * and best effort: an uncertain/failed push never requeues a sent message.
 */
import { and, asc, eq, gt, inArray, isNotNull, isNull, lte, ne, or, sql } from 'drizzle-orm';
import type { Database } from '../../db/index.js';
import {
  conversationMembers, conversations, devices, messages, proactiveIntents, pushDeliveryAttempts, worldEvents,
} from '../../db/schema.js';
import { MessageKind, ProactiveStatus } from '../../shared/contracts/enums.js';
import { newId } from '../../shared/contracts/ids.js';
import { inQuietHours, nextQuietEnd, parseQuietHoursPolicy } from './quiet-hours.js';
import { NoopPushPort, type PushPort } from '../services/push.js';
import { appendConversationMessage, conversationAdvisoryKey, withConversationWrite } from '../services/conversation-writes.js';
import { readPromptAudience } from '../runtime/prompts/privacy.js';
import { lockContactActors } from '../services/contact-relationships.js';
import { contactAccountsActive, readContactPreference } from '../services/contact-accounts.js';
import { clearedClaim } from '../services/proactive-control.js';

type Intent = typeof proactiveIntents.$inferSelect;
type Reader = Pick<Database, 'select' | 'selectDistinct'>;
type Writer = Pick<Database, 'update'>;
export const PROACTIVE_CLAIM_LEASE_MS = 60_000;
const GENERATION_TIMEOUT_MS = 30_000;
const PUSH_TIMEOUT_MS = 5_000;

export interface ProactiveMessageInput {
  intentId: string;
  sourceActorId: string;
  targetActorId: string;
  reason: string;
  desiredEffect: string;
  conversationId: string;
  signal?: AbortSignal;
}
export type ProactiveMessageGenerator = (input: ProactiveMessageInput) => Promise<string>;
export interface ProactiveTickOptions {
  now?: Date;
  /** Injectable moving clock; the production default is actual current time. */
  clock?: () => Date;
  pushPort?: PushPort;
  generateMessage?: ProactiveMessageGenerator;
}
export interface ProactiveTickResult {
  claimed: number;
  sent: number;
  skipped: number;
  failed: number;
  expired: number;
}

const DEFAULT_MESSAGE_GENERATOR: ProactiveMessageGenerator = async () => {
  // Production wiring remains disabled. A missing gateway is never a
  // reason to fabricate a message or claim APNs delivery.
  throw new Error('proactive message generator is not configured');
};

function owned(intentId: string, token: string) {
  return and(eq(proactiveIntents.id, intentId), eq(proactiveIntents.status, ProactiveStatus.Claimed),
    eq(proactiveIntents.claimToken, token));
}

function eligible(now: Date) {
  return and(lte(proactiveIntents.notBefore, now), gt(proactiveIntents.expiresAt, now),
    or(eq(proactiveIntents.status, ProactiveStatus.Pending),
      and(eq(proactiveIntents.status, ProactiveStatus.Claimed), isNotNull(proactiveIntents.claimToken),
        lte(proactiveIntents.claimExpiresAt, now))));
}

async function finish(db: Writer, id: string, token: string, status: Intent['status'], notBefore?: Date) {
  return db.update(proactiveIntents).set({ status, ...clearedClaim, ...(notBefore ? { notBefore } : {}) })
    .where(owned(id, token)).returning({ id: proactiveIntents.id });
}

async function hasSentReceipt(db: Reader, intent: Intent) {
  const [event] = await db.select({ id: worldEvents.id }).from(worldEvents).where(and(
    eq(worldEvents.type, 'proactive_message_sent'), eq(worldEvents.actorId, intent.sourceActorId),
    eq(worldEvents.idempotencyKey, `proactive_message_sent:${intent.id}`),
    sql`${worldEvents.payload}->>'intentId' = ${intent.id}`,
    sql`${worldEvents.subjectActorIds} ? ${intent.targetActorId}`,
  )).limit(1);
  return Boolean(event);
}

/** Very old runtimes could persist a message without its event. A
 * matching reserved sender/key is ambiguous evidence of actual delivery:
 * never regenerate it automatically, and never claim confirmed success. */
async function hasUnconfirmedMessage(db: Reader, intent: Intent) {
  const key = `proactive:${intent.id}`;
  const [message] = await db.select({ id: messages.id }).from(messages).where(and(
    eq(messages.senderActorId, intent.sourceActorId),
    or(eq(messages.clientIdempotencyKey, key), sql`${messages.clientIdempotencyKey} LIKE ${key + ':%'}`),
  )).limit(1);
  return Boolean(message);
}

class DeferredCommit extends Error {
  constructor(readonly gate: { status: 'expired' | 'pending'; notBefore?: Date }) { super('Delivery no longer due'); }
}

function scheduleGate(intent: Intent, now: Date): { status: 'expired' | 'pending'; notBefore?: Date } | null {
  if (intent.expiresAt <= now) return { status: 'expired' };
  if (intent.notBefore > now) return { status: 'pending', notBefore: intent.notBefore };
  const policy = parseQuietHoursPolicy(intent.quietHoursPolicy);
  if (!policy || !inQuietHours(now, policy)) return null;
  const next = nextQuietEnd(now, policy);
  return next && next < intent.expiresAt ? { status: 'pending', notBefore: next } : { status: 'expired' };
}

/** Keep external calls bounded; a late result never owns a new claim. */
async function bounded<T>(timeoutMs: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(() => work(controller.signal)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error('Operation deadline exceeded'));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function runProactiveTick(db: Database, options: ProactiveTickOptions = {}): Promise<ProactiveTickResult> {
  const clock = options.clock ?? (() => options.now ?? new Date());
  const start = clock();
  const pushPort = options.pushPort ?? new NoopPushPort();
  const generateMessage = options.generateMessage ?? DEFAULT_MESSAGE_GENERATOR;

  // An authoritative prior event means delivery already committed, even
  // if an old worker did not leave a correct status. Never push it again.
  await db.update(proactiveIntents).set({ status: ProactiveStatus.Sent, ...clearedClaim }).where(and(
    inArray(proactiveIntents.status, [ProactiveStatus.Pending, ProactiveStatus.Claimed]),
    sql`EXISTS (SELECT 1 FROM world_events we
      WHERE we.type = 'proactive_message_sent'
        AND we.actor_id = ${proactiveIntents.sourceActorId}
        AND we.idempotency_key = 'proactive_message_sent:' || ${proactiveIntents.id}::text
        AND we.payload->>'intentId' = ${proactiveIntents.id}::text
        AND we.subject_actor_ids ? ${proactiveIntents.targetActorId}::text)`,
  ));

  const expiredRows = await db.update(proactiveIntents).set({ status: ProactiveStatus.Expired, ...clearedClaim })
    .where(and(inArray(proactiveIntents.status, [ProactiveStatus.Pending, ProactiveStatus.Claimed]),
      lte(proactiveIntents.expiresAt, start))).returning({ id: proactiveIntents.id });
  // The old schema's claimed rows had no ownership or completion proof.
  // Treat an unresolved old claim as failed instead of risking a duplicate
  // historical send. Only claims made by the new fenced protocol recover.
  const legacyFailed = await db.update(proactiveIntents).set({ status: ProactiveStatus.Failed, ...clearedClaim })
    .where(and(eq(proactiveIntents.status, ProactiveStatus.Claimed), isNull(proactiveIntents.claimToken)))
    .returning({ id: proactiveIntents.id });

  const due = await db.select({ id: proactiveIntents.id }).from(proactiveIntents).where(eligible(start))
    .orderBy(asc(proactiveIntents.notBefore), asc(proactiveIntents.id)).limit(50);
  let claimed = 0, sent = 0, skipped = 0, failed = legacyFailed.length, expired = expiredRows.length;

  for (const candidate of due) {
    const token = newId<string>();
    const claimAt = clock();
    const leaseEnd = new Date(claimAt.getTime() + PROACTIVE_CLAIM_LEASE_MS);
    const [intent] = await db.update(proactiveIntents).set({
      status: ProactiveStatus.Claimed, claimToken: token,
      claimExpiresAt: sql`least(${proactiveIntents.expiresAt}, ${leaseEnd.toISOString()}::timestamptz)`,
    }).where(and(eq(proactiveIntents.id, candidate.id), eligible(claimAt))).returning();
    if (!intent) { skipped += 1; continue; }
    claimed += 1;
    let appending = false;
    try {
      if (await hasSentReceipt(db, intent)) {
        await finish(db, intent.id, token, ProactiveStatus.Sent);
        skipped += 1;
        continue;
      }
      if (await hasUnconfirmedMessage(db, intent)) {
        await finish(db, intent.id, token, ProactiveStatus.Failed);
        failed += 1;
        continue;
      }
      const gate = scheduleGate(intent, clock());
      if (gate) {
        const updated = await finish(db, intent.id, token, gate.status, gate.notBefore);
        if (gate.status === 'expired' && updated.length) expired += 1;
        skipped += 1;
        continue;
      }

      // Find an actual two-member active direct chat, not a group or
      // malformed legacy multi-party direct row.
      const [shared] = await db.select({ conversationId: conversationMembers.conversationId })
        .from(conversationMembers).innerJoin(conversations, eq(conversations.id, conversationMembers.conversationId))
        .where(and(eq(conversations.type, 'direct'), eq(conversations.status, 'active'),
          eq(conversationMembers.status, 'active'), eq(conversationMembers.actorId, intent.sourceActorId),
          sql`EXISTS (SELECT 1 FROM conversation_members cm
            WHERE cm.conversation_id = ${conversationMembers.conversationId}
              AND cm.actor_id = ${intent.targetActorId} AND cm.status = 'active')`,
          sql`NOT EXISTS (SELECT 1 FROM conversation_members cm
            WHERE cm.conversation_id = ${conversationMembers.conversationId}
              AND cm.status = 'active' AND cm.actor_id NOT IN (${intent.sourceActorId}, ${intent.targetActorId}))`,
        )).orderBy(conversations.createdAt, conversations.id).limit(1);
      const conversationId = shared?.conversationId;
      if (!conversationId || !(await deliveryPolicy(db, conversationId, intent))) {
        await finish(db, intent.id, token, ProactiveStatus.Cancelled);
        skipped += 1;
        continue;
      }
      const [stillOwned] = await db.select({ id: proactiveIntents.id }).from(proactiveIntents).where(and(
        owned(intent.id, token), gt(proactiveIntents.claimExpiresAt, clock())));
      if (!stillOwned) { skipped += 1; continue; }

      const content = await bounded(GENERATION_TIMEOUT_MS, signal => generateMessage({
        intentId: intent.id, sourceActorId: intent.sourceActorId, targetActorId: intent.targetActorId,
        reason: intent.reason, desiredEffect: intent.desiredEffect, conversationId, signal,
      }));
      if (typeof content !== 'string' || !content.trim() || content.length > 32_000 || content.includes('\u0000')) {
        throw new Error('Invalid generated message');
      }

      appending = true;
      const persisted = await withConversationWrite(db, conversationId, async (tx, conversation) => {
        // Account -> actor -> intent locking order matches revocation paths.
        // Never hold these locks during model inference.
        const accountsActive = await contactAccountsActive(tx, [intent.sourceActorId, intent.targetActorId], true);
        if (accountsActive) await lockContactActors(tx, [intent.sourceActorId, intent.targetActorId]);
        const [current] = await tx.select().from(proactiveIntents).where(eq(proactiveIntents.id, intent.id)).for('update');
        if (!current || current.status !== ProactiveStatus.Claimed || current.claimToken !== token) return null;
        const now = clock();
        if (await hasSentReceipt(tx, current)) {
          await finish(tx, current.id, token, ProactiveStatus.Sent);
          return null;
        }
        if (await hasUnconfirmedMessage(tx, current)) {
          await finish(tx, current.id, token, ProactiveStatus.Failed);
          return 'ambiguous' as const;
        }
        const gate = scheduleGate(current, now);
        if (gate) {
          await finish(tx, current.id, token, gate.status, gate.notBefore);
          if (gate.status === 'expired') return 'expired' as const;
          return null;
        }
        if (!current.claimExpiresAt || current.claimExpiresAt <= now) {
          await finish(tx, current.id, token, ProactiveStatus.Pending);
          return null;
        }
        if (!conversation || !accountsActive || !(await deliveryPolicy(tx, conversationId, current))) {
          await finish(tx, current.id, token, ProactiveStatus.Cancelled);
          return null;
        }
        const message = await appendConversationMessage(tx, conversation, {
          senderActorId: current.sourceActorId, clientIdempotencyKey: `proactive:${current.id}`,
          kind: MessageKind.Text, content,
        }, {
          openBurst: false, event: {
            type: 'proactive_message_sent', idempotencyKey: `proactive_message_sent:${current.id}`,
            subjectActorIds: [current.targetActorId], payload: { intentId: current.id, reason: current.reason },
          },
        });
        // A slow append itself may cross a deadline or quiet boundary.
        // Throw before status commit so the message/event roll back together.
        const beforeCommit = clock();
        const lateGate = scheduleGate(current, beforeCommit);
        if (lateGate) throw new DeferredCommit(lateGate);
        if (current.claimExpiresAt <= beforeCommit) throw new DeferredCommit({ status: 'pending' });
        await finish(tx, current.id, token, ProactiveStatus.Sent);
        return message;
      });
      if (persisted === 'expired') { expired += 1; skipped += 1; continue; }
      if (persisted === 'ambiguous') { failed += 1; continue; }
      if (!persisted) { skipped += 1; continue; }
      sent += 1;

      // A second permission gate after message commit. Account, actor and
      // device revocation writers serialize with this bounded push call.
      // A transport failure or uncertain commit is NEVER a send retry.
      // This is deliberately not withConversationWrite's retry wrapper:
      // an external push must never be replayed on an uncertain receipt.
      await db.transaction(async tx => {
        await tx.execute(sql`select pg_advisory_xact_lock(${conversationAdvisoryKey(conversationId)})`);
        const [conversation] = await tx.select().from(conversations).where(eq(conversations.id, conversationId));
        if (!conversation || !(await contactAccountsActive(tx, [intent.sourceActorId, intent.targetActorId], true))) return;
        const locked = await lockContactActors(tx, [intent.sourceActorId, intent.targetActorId]);
        const currentPolicy = await deliveryPolicy(tx, conversationId, intent);
        if (!currentPolicy) return;
        const accountId = locked.get(intent.targetActorId)?.accountId;
        if (!accountId) return;
        const preference = currentPolicy.preference;
        const now = clock();
        if ((preference && preference.notificationLevel !== 'all') ||
            (preference?.mutedUntil && preference.mutedUntil > now)) return;
        const [latest] = await tx.select().from(proactiveIntents).where(eq(proactiveIntents.id, intent.id));
        if (!latest || latest.status !== ProactiveStatus.Sent || scheduleGate(latest, now)) return;
        const eligibleDevices = await tx.select({ id: devices.id }).from(devices).where(and(
          eq(devices.accountId, accountId), eq(devices.notificationPermission, 'granted'),
          eq(devices.platform, pushPort.channel === 'apns' ? 'ios' : 'web'), isNotNull(devices.pushTokenEncrypted), ne(devices.pushTokenEncrypted, ''),
        )).orderBy(asc(devices.id)).for('share');
        if (!eligibleDevices.length) return;
        const result = await bounded(PUSH_TIMEOUT_MS, signal => pushPort.send({
          actorId: intent.targetActorId, intentId: intent.id, conversationId, messageId: persisted.id, body: content, signal,
        })).catch(() => ({ ok: false, detail: 'Push transport failed or timed out' }));
        await tx.insert(pushDeliveryAttempts).values({
          intentId: intent.id, actorId: intent.targetActorId, channel: pushPort.channel,
          ok: result.ok, detail: result.detail,
        });
      });
    } catch (error) {
      if (error instanceof DeferredCommit) {
        const updated = await finish(db, intent.id, token, error.gate.status, error.gate.notBefore);
        if (error.gate.status === 'expired' && updated.length) expired += 1;
        skipped += 1;
        continue;
      }
      failed += 1;
      // If append committed despite a lost response, its token already
      // cleared and this CAS changes nothing. No notification is retried.
      await finish(db, intent.id, token, appending ? ProactiveStatus.Pending : ProactiveStatus.Failed);
    }
  }
  return { claimed, sent, skipped, failed, expired };
}

async function deliveryPolicy(db: Reader, conversationId: string, intent: Intent) {
  if (!(await contactAccountsActive(db, [intent.sourceActorId, intent.targetActorId]))) return null;
  const audience = await readPromptAudience(db, conversationId);
  if (audience?.type !== 'direct' || !audience.relationshipId ||
      !audience.members.some(member => member.id === intent.sourceActorId) ||
      !audience.members.some(member => member.id === intent.targetActorId)) return null;
  const preference = await readContactPreference(db, audience.relationshipId, intent.targetActorId);
  if (preference?.allowDirectMessage === false || preference?.allowProactiveMessage === false) return null;
  return { preference };
}

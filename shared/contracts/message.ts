import { z } from 'zod';
import {
  AttentionAction,
  AttentionUrgency,
  BurstClosedReason,
  MessageKind,
  MessageStatus,
} from './enums.js';

export const MIRA_WELCOME_MESSAGE_KEY = 'mira-first-contact-v1';

const isoDatetime = z.string().datetime();

export const MessageSchema = z.object({
  id: z.guid(),
  conversationId: z.guid(),
  senderActorId: z.guid(),
  sequence: z.number().int().min(0),
  clientIdempotencyKey: z.string().min(8).max(128),
  kind: z.nativeEnum(MessageKind),
  content: z.string().max(32_000),
  structuredPayload: z.record(z.string(), z.unknown()).nullable(),
  replyToMessageId: z.guid().nullable(),
  burstId: z.guid().nullable(),
  status: z.nativeEnum(MessageStatus),
  createdAt: isoDatetime,
  editedAt: isoDatetime.nullable(),
  deletedAt: isoDatetime.nullable(),
});
export type Message = z.infer<typeof MessageSchema>;

// Optional, explicitly requested live-history paging. Legacy message reads
// retain their ascending inclusive cursor and { items } envelope.
export const MessageWindowModeSchema = z.enum(['latest', 'older', 'newer', 'through']);
export type MessageWindowMode = z.infer<typeof MessageWindowModeSchema>;

export const MessageWindowSchema = z.object({
  window: MessageWindowModeSchema,
  anchor: z.number().int().min(0).max(2147483647).optional(),
  hasOlder: z.boolean(),
  hasNewer: z.boolean(),
}).refine(page => (page.window === 'latest') === (page.anchor === undefined), {
  message: 'Latest windows do not take an anchor; other windows require one',
});

// A preview contains no actor-directory data, attachments or raw nontext payload.
export const MessageQuotePreviewSchema = z.object({
  id: z.guid(),
  sequence: z.number().int().min(0).max(2147483647),
  kind: z.nativeEnum(MessageKind),
  preview: z.string().max(320).nullable(),
}).refine(value => value.kind === 'text'
  ? value.preview !== null && Array.from(value.preview).length <= 160
  : value.preview === null, {
  message: 'Only bounded text may be included in a quote preview',
});
export type MessageQuotePreview = z.infer<typeof MessageQuotePreviewSchema>;

export const MessageListSchema = z.object({
  items: z.array(MessageSchema),
  page: MessageWindowSchema.optional(),
  // Absent on legacy reads. The selected draft target is looked up under
  // the same membership and admission snapshot as the current history page.
  replyPreviews: z.array(MessageQuotePreviewSchema).max(200).optional(),
  quoteTarget: MessageQuotePreviewSchema.nullable().optional(),
});
export type MessageList = z.infer<typeof MessageListSchema>;


export const MessageBurstSchema = z.object({
  id: z.guid(),
  conversationId: z.guid(),
  senderActorId: z.guid(),
  firstMessageSequence: z.number().int().min(0),
  lastMessageSequence: z.number().int().min(0),
  closedReason: z.nativeEnum(BurstClosedReason).nullable(),
  openedAt: isoDatetime,
  closedAt: isoDatetime.nullable(),
});
export type MessageBurst = z.infer<typeof MessageBurstSchema>;

export const AttentionDecisionSchema = z.object({
  action: z.nativeEnum(AttentionAction),
  targetActorId: z.guid().nullable(),
  decisionSummary: z.string().max(400),
  urgency: z.nativeEnum(AttentionUrgency),
  replyPlan: z.string().max(4000).nullable(),
  followUpAfter: isoDatetime.nullable(),
});
export type AttentionDecision = z.infer<typeof AttentionDecisionSchema>;

/** Envelope returned by attention engine for a single (burst, actor). */
export const AttentionDecisionEnvelopeSchema = z.object({
  burstId: z.guid(),
  actorId: z.guid(),
  decision: AttentionDecisionSchema,
  modelMetadata: z.object({
    modelId: z.string().max(120),
    templateRevision: z.number().int().min(1),
    requestId: z.guid(),
    latencyMs: z.number().int().min(0),
  }),
});
export type AttentionDecisionEnvelope = z.infer<
  typeof AttentionDecisionEnvelopeSchema
>;

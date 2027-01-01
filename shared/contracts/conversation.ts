import { z } from 'zod';
import {
  ConversationMemberStatus,
  ConversationType,
  MessageKind,
  MessageStatus,
} from './enums.js';

const isoDatetime = z.string().datetime();

export const ConversationSchema = z.object({
  id: z.guid(),
  socialGraphId: z.guid(),
  type: z.nativeEnum(ConversationType),
  publicName: z.string().max(120).nullable(),
  avatarAssetId: z.guid().nullable(),
  createdByActorId: z.guid(),
  status: z.enum(['active', 'archived']),
  createdAt: isoDatetime,
});
export type Conversation = z.infer<typeof ConversationSchema>;

export const ConversationMemberSchema = z.object({
  conversationId: z.guid(),
  actorId: z.guid(),
  status: z.nativeEnum(ConversationMemberStatus),
  role: z.enum(['member', 'moderator']),
  invitedByActorId: z.guid().nullable(),
  joinedAt: isoDatetime.nullable(),
  leftAt: isoDatetime.nullable(),
  lastReadSequence: z.number().int().min(0).default(0),
});
export type ConversationMember = z.infer<typeof ConversationMemberSchema>;

// Opt-in read-only Web catalog. The original /v1/conversations list
// envelope and selection remain compatible for legacy and targeted-ID callers.
export const CatalogConversationSchema = z.object({
  id: z.guid(),
  type: z.enum(['direct', 'group']),
  publicName: z.string().max(240).nullable(),
  avatarAssetId: z.guid().nullable(),
  createdAt: isoDatetime,
  activityAt: isoDatetime,
  memberStatus: z.literal('active'),
  lastReadSequence: z.number().int().min(0),
  latest: z.object({
    sequence: z.number().int().min(0),
    kind: z.nativeEnum(MessageKind),
    status: z.nativeEnum(MessageStatus),
    preview: z.string().max(320).nullable(),
    createdAt: isoDatetime,
  }).refine(value => value.kind === 'text' || value.preview === null, {
    message: 'Only text messages may include a catalog preview',
  }).nullable(),
});
export type CatalogConversation = z.infer<typeof CatalogConversationSchema>;

export const ConversationCatalogSchema = z.object({
  items: z.array(CatalogConversationSchema).max(200),
  catalog: z.object({
    nextCursor: z.string().min(1).max(512).nullable(),
    onboarding: z.enum(['active', 'missing', 'unavailable']),
    firstContact: CatalogConversationSchema.extend({ type: z.literal('direct'), welcomeUnread: z.boolean() }).nullable(),
  }).refine(value => (value.onboarding === 'active') === (value.firstContact !== null), {
    message: 'First contact must match the onboarding availability',
  }),
});
export type ConversationCatalog = z.infer<typeof ConversationCatalogSchema>;

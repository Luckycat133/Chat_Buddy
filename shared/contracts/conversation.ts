import { z } from 'zod';
import {
  ConversationMemberStatus,
  ConversationType,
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

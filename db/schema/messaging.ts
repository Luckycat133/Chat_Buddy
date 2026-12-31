import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { actors, socialGraphs } from './actors.js';
import {
  burstClosedReasonEnum,
  conversationMemberStatusEnum,
  conversationTypeEnum,
  invitationStatusEnum,
  messageKindEnum,
  messageStatusEnum,
} from './enums.js';

/* -------------------------------------------------------------------------- */
/*                              conversations & messages                       */
/* -------------------------------------------------------------------------- */

export const conversations = pgTable('conversations', {
  id: uuid('id').primaryKey().defaultRandom(),
  socialGraphId: uuid('social_graph_id')
    .notNull()
    .references(() => socialGraphs.id, { onDelete: 'cascade' }),
  type: conversationTypeEnum('type').notNull(),
  publicName: text('public_name'),
  avatarAssetId: uuid('avatar_asset_id'),
  createdByActorId: uuid('created_by_actor_id')
    .notNull()
    .references(() => actors.id, { onDelete: 'restrict' }),
  status: text('status').notNull().default('active'),
  importKey: text('import_key'),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const conversationMembers = pgTable(
  'conversation_members',
  {
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    actorId: uuid('actor_id')
      .notNull()
      .references(() => actors.id, { onDelete: 'cascade' }),
    status: conversationMemberStatusEnum('status').notNull().default('invited'),
    role: text('role').notNull().default('member'),
    invitedByActorId: uuid('invited_by_actor_id').references(() => actors.id, {
      onDelete: 'set null',
    }),
    joinedAt: timestamp('joined_at', { withTimezone: true }),
    // Exclusive sequence boundary captured under the conversation write lock.
    // NULL retains legacy time-based admission; -1 means no existing message.
    historyAfterSequence: integer('history_after_sequence'),
    leftAt: timestamp('left_at', { withTimezone: true }),
    lastReadSequence: integer('last_read_sequence').notNull().default(0),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.conversationId, table.actorId] }),
    statusIdx: index('conversation_members_status_idx').on(table.status),
    historyBoundary: check('conversation_members_history_boundary', sql`${table.historyAfterSequence} >= -1`),
  }),
);

export const groupInvitations = pgTable(
  'group_invitations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    inviterActorId: uuid('inviter_actor_id')
      .notNull()
      .references(() => actors.id, { onDelete: 'cascade' }),
    inviteeActorId: uuid('invitee_actor_id')
      .notNull()
      .references(() => actors.id, { onDelete: 'cascade' }),
    visibleMemberSnapshot: jsonb('visible_member_snapshot')
      .notNull()
      .default([]),
    purpose: text('purpose').notNull(),
    status: invitationStatusEnum('status').notNull().default('pending'),
    decisionReasonCode: text('decision_reason_code'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
  },
  (table) => ({
    inviteeIdx: index('group_invitations_invitee_idx').on(table.inviteeActorId),
    statusIdx: index('group_invitations_status_idx').on(table.status),
  }),
);

export const messages = pgTable(
  'messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    senderActorId: uuid('sender_actor_id')
      .notNull()
      .references(() => actors.id, { onDelete: 'cascade' }),
    sequence: integer('sequence').notNull(),
    clientIdempotencyKey: text('client_idempotency_key').notNull(),
    kind: messageKindEnum('kind').notNull(),
    content: text('content').notNull(),
    structuredPayload: jsonb('structured_payload'),
    replyToMessageId: uuid('reply_to_message_id'),
    burstId: uuid('burst_id'),
    status: messageStatusEnum('status').notNull().default('accepted'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    editedAt: timestamp('edited_at', { withTimezone: true }),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (table) => ({
    convSeqIdx: uniqueIndex('messages_conv_seq_idx').on(
      table.conversationId,
      table.sequence,
    ),
    idempotencyIdx: uniqueIndex('messages_idempotency_idx').on(
      table.conversationId,
      table.clientIdempotencyKey,
    ),
    burstIdx: index('messages_burst_idx').on(table.burstId),
  }),
);

export const messageBursts = pgTable(
  'message_bursts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    senderActorId: uuid('sender_actor_id')
      .notNull()
      .references(() => actors.id, { onDelete: 'cascade' }),
    firstMessageSequence: integer('first_message_sequence').notNull(),
    lastMessageSequence: integer('last_message_sequence').notNull(),
    closedReason: burstClosedReasonEnum('closed_reason'),
    openedAt: timestamp('opened_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    closedAt: timestamp('closed_at', { withTimezone: true }),
  },
  (table) => ({
    senderIdx: index('message_bursts_sender_idx').on(table.senderActorId),
  }),
);


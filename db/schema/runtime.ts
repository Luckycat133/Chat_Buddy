import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  doublePrecision,
  integer,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { accounts } from './accounts.js';
import { actors, socialGraphs } from './actors.js';
import { conversations } from './messaging.js';
import { relationships } from './relationships.js';
import { proactiveIntents } from './social.js';
import { toolExecutionStatusEnum } from './enums.js';

/* -------------------------------------------------------------------------- */
/*                    P1: friend capabilities state (§19)                     */
/* -------------------------------------------------------------------------- */

/**
 * Per-actor capability consent and defaults. Weather stores only the
 * selected city or coarse (0.1°) approximate location; calendar records
 * the connected provider so only a provider response can mark completion.
 */
export const actorCapabilitySettings = pgTable('actor_capability_settings', {
  actorId: uuid('actor_id')
    .primaryKey()
    .references(() => actors.id, { onDelete: 'cascade' }),
  weatherCity: text('weather_city'),
  weatherConsentAt: timestamp('weather_consent_at', { withTimezone: true }),
  weatherLocationLat: doublePrecision('weather_location_lat'),
  weatherLocationLon: doublePrecision('weather_location_lon'),
  calendarProvider: text('calendar_provider'),
  calendarConnectedAt: timestamp('calendar_connected_at', {
    withTimezone: true,
  }),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/** User-submitted report against an actor (§P1 safety). */
export const actorReports = pgTable(
  'actor_reports',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    socialGraphId: uuid('social_graph_id')
      .notNull()
      .references(() => socialGraphs.id, { onDelete: 'cascade' }),
    reporterActorId: uuid('reporter_actor_id')
      .notNull()
      .references(() => actors.id, { onDelete: 'cascade' }),
    reportedActorId: uuid('reported_actor_id')
      .notNull()
      .references(() => actors.id, { onDelete: 'cascade' }),
    reason: text('reason').notNull(),
    details: text('details'),
    status: text('status').notNull().default('open'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    graphIdx: index('actor_reports_graph_idx').on(table.socialGraphId),
    reporterIdx: index('actor_reports_reporter_idx').on(
      table.reporterActorId,
    ),
    reportedIdx: index('actor_reports_reported_idx').on(
      table.reportedActorId,
    ),
  }),
);

/** Contact invite links for human friends (§P1). */
export const contactInvites = pgTable(
  'contact_invites',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    socialGraphId: uuid('social_graph_id')
      .notNull()
      .references(() => socialGraphs.id, { onDelete: 'cascade' }),
    code: text('code').notNull(),
    createdByActorId: uuid('created_by_actor_id')
      .notNull()
      .references(() => actors.id, { onDelete: 'cascade' }),
    status: text('status').notNull().default('pending'),
    acceptedByActorId: uuid('accepted_by_actor_id').references(
      () => actors.id,
      { onDelete: 'set null' },
    ),
    relationshipId: uuid('relationship_id').references(
      () => relationships.id,
      { onDelete: 'set null' },
    ),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    codeIdx: uniqueIndex('contact_invites_code_idx').on(table.code),
    graphIdx: index('contact_invites_graph_idx').on(table.socialGraphId),
    creatorIdx: index('contact_invites_creator_idx').on(table.createdByActorId),
  }),
);

/** Push delivery audit rows for proactive intents (§P1). */
export const pushDeliveryAttempts = pgTable(
  'push_delivery_attempts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    intentId: uuid('intent_id').references(() => proactiveIntents.id, {
      onDelete: 'set null',
    }),
    actorId: uuid('actor_id')
      .notNull()
      .references(() => actors.id, { onDelete: 'cascade' }),
    channel: text('channel').notNull(),
    ok: boolean('ok').notNull(),
    detail: text('detail').notNull(),
    attemptedAt: timestamp('attempted_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    intentIdx: index('push_delivery_attempts_intent_idx').on(table.intentId),
    actorIdx: index('push_delivery_attempts_actor_idx').on(table.actorId),
  }),
);

export const toolExecutions = pgTable(
  'tool_executions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    requestingActorId: uuid('requesting_actor_id')
      .notNull()
      .references(() => actors.id, { onDelete: 'cascade' }),
    targetHumanActorId: uuid('target_human_actor_id').references(
      () => actors.id,
      { onDelete: 'set null' },
    ),
    conversationId: uuid('conversation_id').references(() => conversations.id, {
      onDelete: 'cascade',
    }),
    toolName: text('tool_name').notNull(),
    arguments: jsonb('arguments').notNull(),
    permissionState: toolExecutionStatusEnum('permission_state')
      .notNull()
      .default('requested'),
    result: jsonb('result'),
    sourceMetadata: jsonb('source_metadata').notNull().default({}),
    requestedAt: timestamp('requested_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (table) => ({
    convIdx: index('tool_executions_conv_idx').on(table.conversationId),
  }),
);

/* -------------------------------------------------------------------------- */
/*                              immutable event log                           */
/* -------------------------------------------------------------------------- */

export const worldEvents = pgTable(
  'world_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    socialGraphId: uuid('social_graph_id')
      .notNull()
      .references(() => socialGraphs.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    actorId: uuid('actor_id')
      .notNull()
      .references(() => actors.id, { onDelete: 'cascade' }),
    subjectActorIds: jsonb('subject_actor_ids').notNull().default([]),
    conversationId: uuid('conversation_id'),
    momentId: uuid('moment_id'),
    payload: jsonb('payload').notNull().default({}),
    visibilityPolicy: jsonb('visibility_policy').notNull().default({}),
    occurredAt: timestamp('occurred_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    causedByEventId: uuid('caused_by_event_id'),
    idempotencyKey: text('idempotency_key').notNull(),
  },
  (table) => ({
    graphOccurredIdx: index('world_events_graph_occurred_idx').on(
      table.socialGraphId,
      table.occurredAt,
    ),
    idempotencyIdx: uniqueIndex('world_events_idempotency_idx').on(
      table.socialGraphId,
      table.idempotencyKey,
    ),
    typeIdx: index('world_events_type_idx').on(table.type),
    // Bound the index width even for malformed legacy JSON. The reader
    // also compares the complete messageId, so a prefix is not authority.
    messageReceiptIdx: index('world_events_message_receipt_idx')
      .on(table.conversationId, table.actorId, sql`left(${table.payload}->>'messageId', 36)`, table.occurredAt)
      .where(sql`${table.type} IN ('message_sent', 'proactive_message_sent')`),
  }),
);

/**
 * Internal, commit-safe publication metadata. An INSERT trigger enqueues
 * every world event in its own transaction without acquiring a global lock.
 * A sync publisher later orders only already committed pending events.
 * The event log itself remains immutable; no publication rank is public.
 */
export const worldEventPublications = pgTable('world_event_publications', {
  eventId: uuid('event_id').primaryKey()
    .references(() => worldEvents.id, { onDelete: 'cascade' }),
  // Keep the immutable event's original sort key in the internal queue,
  // so a bounded publication can seek by pending order instead of sorting
  // an entire global backlog on every poll.
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
  position: bigint('position', { mode: 'bigint' }),
}, table => [
  uniqueIndex('world_event_publications_position_idx').on(table.position),
  index('world_event_publications_pending_idx').on(table.occurredAt, table.eventId)
    .where(sql`${table.position} IS NULL`),
  index('world_event_publications_legacy_order_idx').on(table.occurredAt, table.eventId),
  check('world_event_publications_positive', sql`${table.position} > 0`),
]);

/** The singleton row is locked only by publishers, never event writers.
 * Last position is not reused even when a published event is later erased.
 * Cutover keeps old opaque time cursor semantics without a forced replay. */
export const worldEventPublicationState = pgTable('world_event_publication_state', {
  id: integer('id').primaryKey(),
  epoch: uuid('epoch').notNull().defaultRandom(),
  lastPosition: bigint('last_position', { mode: 'bigint' }).notNull(),
  legacyCutoverPosition: bigint('legacy_cutover_position', { mode: 'bigint' }).notNull(),
}, table => [
  check('world_event_publication_state_singleton', sql`${table.id} = 1`),
  check('world_event_publication_state_range', sql`
    ${table.legacyCutoverPosition} >= 0 AND ${table.lastPosition} >= ${table.legacyCutoverPosition}`),
]);

export const syncCursor = pgTable('sync_cursor', {
  accountId: uuid('account_id')
    .primaryKey()
    .references(() => accounts.id, { onDelete: 'cascade' }),
  cursor: text('cursor').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});

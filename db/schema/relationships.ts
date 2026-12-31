import {
  boolean,
  index,
  jsonb,
  primaryKey,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { actors, socialGraphs } from './actors.js';
import { relationshipStateEnum } from './enums.js';

/* -------------------------------------------------------------------------- */
/*                              social relationships                          */
/* -------------------------------------------------------------------------- */

export const relationships = pgTable(
  'relationships',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    socialGraphId: uuid('social_graph_id')
      .notNull()
      .references(() => socialGraphs.id, { onDelete: 'cascade' }),
    actorAId: uuid('actor_a_id')
      .notNull()
      .references(() => actors.id, { onDelete: 'cascade' }),
    actorBId: uuid('actor_b_id')
      .notNull()
      .references(() => actors.id, { onDelete: 'cascade' }),
    state: relationshipStateEnum('state').notNull(),
    initiatedBy: uuid('initiated_by')
      .notNull()
      .references(() => actors.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    pairIdx: uniqueIndex('relationships_pair_idx').on(
      table.actorAId,
      table.actorBId,
    ),
  }),
);

export const relationshipPreferences = pgTable(
  'relationship_preferences',
  {
    relationshipId: uuid('relationship_id')
      .notNull()
      .references(() => relationships.id, { onDelete: 'cascade' }),
    ownerActorId: uuid('owner_actor_id')
      .notNull()
      .references(() => actors.id, { onDelete: 'cascade' }),
    allowDirectMessage: boolean('allow_direct_message').notNull().default(true),
    allowProactiveMessage: boolean('allow_proactive_message')
      .notNull()
      .default(true),
    mutedUntil: timestamp('muted_until', { withTimezone: true }),
    privateRemark: text('private_remark'),
    notificationLevel: text('notification_level').notNull().default('all'),
    shareDefaults: jsonb('share_defaults').notNull().default({}),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.relationshipId, table.ownerActorId] }),
  }),
);

/**
 * Independent block ownership. The relationship's public state remains
 * 'blocked' until all owners remove their own block. Never expose these
 * private control records in the bilateral relationship projection.
 */
export const relationshipBlocks = pgTable(
  'relationship_blocks',
  {
    relationshipId: uuid('relationship_id')
      .notNull()
      .references(() => relationships.id, { onDelete: 'cascade' }),
    ownerActorId: uuid('owner_actor_id')
      .notNull()
      .references(() => actors.id, { onDelete: 'cascade' }),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.relationshipId, table.ownerActorId] }),
  }),
);

export const relationshipNarratives = pgTable(
  'relationship_narratives',
  {
    relationshipId: uuid('relationship_id')
      .notNull()
      .references(() => relationships.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    currentDynamic: text('current_dynamic').notNull(),
    meaningfulHistory: jsonb('meaningful_history').notNull().default([]),
    trustAndUncertainty: text('trust_and_uncertainty').notNull().default(''),
    tensions: jsonb('tensions').notNull().default([]),
    boundaries: jsonb('boundaries').notNull().default([]),
    openThreads: jsonb('open_threads').notNull().default([]),
    relationshipDirection: text('relationship_direction').notNull().default(''),
    changedByEventIds: jsonb('changed_by_event_ids').notNull().default([]),
    generatedAt: timestamp('generated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    modelMetadata: jsonb('model_metadata').notNull().default({}),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.relationshipId, table.version] }),
  }),
);

export const friendRequests = pgTable(
  'friend_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    senderActorId: uuid('sender_actor_id')
      .notNull()
      .references(() => actors.id, { onDelete: 'cascade' }),
    recipientActorId: uuid('recipient_actor_id')
      .notNull()
      .references(() => actors.id, { onDelete: 'cascade' }),
    introductionEventId: uuid('introduction_event_id'),
    note: text('note'),
    status: text('status').notNull().default('pending'),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    pairIdx: index('friend_requests_pair_idx').on(
      table.senderActorId,
      table.recipientActorId,
    ),
    statusIdx: index('friend_requests_status_idx').on(table.status),
  }),
);


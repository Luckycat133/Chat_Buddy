import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  jsonb,
  primaryKey,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { actors, socialGraphs } from './actors.js';
import { relationships } from './relationships.js';
import {
  memoryConfidenceEnum,
  memoryGrantPermissionEnum,
  memoryTypeEnum,
  proactiveStatusEnum,
} from './enums.js';

/* -------------------------------------------------------------------------- */
/*                                    moments                                  */
/* -------------------------------------------------------------------------- */

export const moments = pgTable(
  'moments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    actorId: uuid('actor_id')
      .notNull()
      .references(() => actors.id, { onDelete: 'cascade' }),
    socialGraphId: uuid('social_graph_id')
      .notNull()
      .references(() => socialGraphs.id, { onDelete: 'cascade' }),
    content: text('content').notNull(),
    mediaAssets: jsonb('media_assets').notNull().default([]),
    audiencePolicy: jsonb('audience_policy').notNull(),
    sourceEventId: uuid('source_event_id'),
    importKey: text('import_key'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (table) => ({
    actorIdx: index('moments_actor_idx').on(table.actorId),
    graphIdx: index('moments_graph_idx').on(table.socialGraphId),
    importKeyIdx: uniqueIndex('moments_import_key_idx').on(table.importKey),
  }),
);

export const momentInteractions = pgTable(
  'moment_interactions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    momentId: uuid('moment_id')
      .notNull()
      .references(() => moments.id, { onDelete: 'cascade' }),
    actorId: uuid('actor_id')
      .notNull()
      .references(() => actors.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    content: text('content'),
    parentInteractionId: uuid('parent_interaction_id'),
    clientIdempotencyKey: text('client_idempotency_key'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    momentIdx: index('moment_interactions_moment_idx').on(table.momentId),
    clientKeyIdx: uniqueIndex('moment_interactions_client_key_idx').on(
      table.momentId,
      table.actorId,
      table.clientIdempotencyKey,
    ),
  }),
);

/* -------------------------------------------------------------------------- */
/*                              memory & relationships                        */
/* -------------------------------------------------------------------------- */

export const memoryItems = pgTable(
  'memory_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerActorId: uuid('owner_actor_id')
      .notNull()
      .references(() => actors.id, { onDelete: 'cascade' }),
    relationshipId: uuid('relationship_id').references(
      () => relationships.id,
      { onDelete: 'set null' },
    ),
    sourceEventId: uuid('source_event_id').notNull(),
    sourceActorId: uuid('source_actor_id').references(() => actors.id, {
      onDelete: 'set null',
    }),
    type: memoryTypeEnum('type').notNull(),
    objectiveFact: text('objective_fact').notNull(),
    subjectiveInterpretation: text('subjective_interpretation').notNull(),
    confidence: memoryConfidenceEnum('confidence').notNull(),
    visibilityPolicy: jsonb('visibility_policy').notNull().default({}),
    sharePolicy: jsonb('share_policy').notNull().default({}),
    relevanceTags: jsonb('relevance_tags').notNull().default([]),
    importKey: text('import_key'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    lastRecalledAt: timestamp('last_recalled_at', { withTimezone: true }),
    supersededById: uuid('superseded_by_id'),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (table) => ({
    ownerIdx: index('memory_items_owner_idx').on(table.ownerActorId),
    relationshipIdx: index('memory_items_relationship_idx').on(
      table.relationshipId,
    ),
    importKeyIdx: uniqueIndex('memory_items_import_key_idx').on(table.importKey),
  }),
);

export const memoryGrants = pgTable(
  'memory_grants',
  {
    memoryId: uuid('memory_id')
      .notNull()
      .references(() => memoryItems.id, { onDelete: 'cascade' }),
    granteeActorId: uuid('grantee_actor_id')
      .notNull()
      .references(() => actors.id, { onDelete: 'cascade' }),
    grantedByEventId: uuid('granted_by_event_id').notNull(),
    permission: memoryGrantPermissionEnum('permission').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.memoryId, table.granteeActorId] }),
  }),
);

/* -------------------------------------------------------------------------- */
/*                           proactive intents & tools                        */
/* -------------------------------------------------------------------------- */

export const proactiveIntents = pgTable(
  'proactive_intents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sourceActorId: uuid('source_actor_id')
      .notNull()
      .references(() => actors.id, { onDelete: 'cascade' }),
    targetActorId: uuid('target_actor_id')
      .notNull()
      .references(() => actors.id, { onDelete: 'cascade' }),
    sourceEventId: uuid('source_event_id').notNull(),
    reason: text('reason').notNull(),
    privateContext: jsonb('private_context').notNull().default({}),
    desiredEffect: text('desired_effect').notNull(),
    notBefore: timestamp('not_before', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    priority: integer('priority').notNull().default(50),
    status: proactiveStatusEnum('status').notNull().default('pending'),
    // The lease fences stale workers without holding a DB transaction
    // across external generation. Nulls preserve older intent records.
    claimToken: uuid('claim_token'),
    claimExpiresAt: timestamp('claim_expires_at', { withTimezone: true }),
    quietHoursPolicy: jsonb('quiet_hours_policy').notNull().default({}),
    dedupeKey: text('dedupe_key').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    dedupeIdx: uniqueIndex('proactive_intents_dedupe_idx').on(
      table.sourceActorId,
      table.targetActorId,
      table.dedupeKey,
    ),
    pairedClaim: check('proactive_intents_claim_pair', sql`(${table.claimToken} IS NULL) = (${table.claimExpiresAt} IS NULL)`),
    dueIdx: index('proactive_intents_due_idx').on(
      table.status,
      table.notBefore,
    ),
  }),
);


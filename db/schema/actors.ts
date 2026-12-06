import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { accounts } from './accounts.js';
import { actorStatusEnum, actorTypeEnum, personaRightsEnum } from './enums.js';

/* -------------------------------------------------------------------------- */
/*                                social graph                                */
/* -------------------------------------------------------------------------- */

export const socialGraphs = pgTable('social_graphs', {
  id: uuid('id').primaryKey().defaultRandom(),
  status: text('status').notNull().default('active'),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const personaTemplates = pgTable(
  'persona_templates',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    slug: text('slug').notNull(),
    schemaVersion: text('schema_version').notNull(),
    publicName: text('public_name').notNull(),
    localizedNames: jsonb('localized_names').notNull().default({}),
    nativeWorld: text('native_world').notNull().default(''),
    canonAnchor: text('canon_anchor').notNull(),
    identityPrompt: text('identity_prompt').notNull(),
    values: jsonb('values').notNull().default([]),
    flaws: jsonb('flaws').notNull().default([]),
    speakingStyle: text('speaking_style').notNull(),
    routines: jsonb('routines').notNull().default([]),
    interests: jsonb('interests').notNull().default([]),
    canonicalRelationships: jsonb('canonical_relationships')
      .notNull()
      .default([]),
    capabilities: jsonb('capabilities').notNull().default([]),
    antiDriftRules: jsonb('anti_drift_rules').notNull().default([]),
    examples: jsonb('examples').notNull().default([]),
    rightsStatus: personaRightsEnum('rights_status').notNull(),
    contentPolicyProfile: text('content_policy_profile').notNull(),
    immutableRevision: integer('immutable_revision').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    slugIdx: uniqueIndex('persona_templates_slug_idx').on(table.slug),
  }),
);

export const actors = pgTable(
  'actors',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    socialGraphId: uuid('social_graph_id')
      .notNull()
      .references(() => socialGraphs.id, { onDelete: 'cascade' }),
    /**
     * Set only for human actors. One account owns one human actor across
     * all of its graphs (per DOMAIN_ARCHITECTURE §4.1).
     */
    accountId: uuid('account_id').references(() => accounts.id, {
      onDelete: 'cascade',
    }),
    type: actorTypeEnum('type').notNull(),
    publicName: text('public_name').notNull(),
    avatarAssetId: uuid('avatar_asset_id'),
    templateId: uuid('template_id').references(() => personaTemplates.id, {
      onDelete: 'set null',
    }),
    status: actorStatusEnum('status').notNull().default('active'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    graphIdx: index('actors_graph_idx').on(table.socialGraphId),
    templateIdx: index('actors_template_idx').on(table.templateId),
    accountIdx: uniqueIndex('actors_account_unique_idx').on(table.accountId),
  }),
);

export const characterActors = pgTable('character_actors', {
  actorId: uuid('actor_id')
    .primaryKey()
    .references(() => actors.id, { onDelete: 'cascade' }),
  templateId: uuid('template_id')
    .notNull()
    .references(() => personaTemplates.id, { onDelete: 'restrict' }),
  templateRevision: integer('template_revision').notNull(),
  socialGraphId: uuid('social_graph_id')
    .notNull()
    .references(() => socialGraphs.id, { onDelete: 'cascade' }),
  publicState: jsonb('public_state').notNull().default({}),
  nativeWorldState: jsonb('native_world_state').notNull().default({}),
  availabilityState: jsonb('availability_state').notNull().default({}),
  lastSimulatedAt: timestamp('last_simulated_at', { withTimezone: true }),
  nextSimulationAfter: timestamp('next_simulation_after', {
    withTimezone: true,
  }),
});

export const actorIdentityLinks = pgTable(
  'actor_identity_links',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    canonicalActorId: uuid('canonical_actor_id')
      .notNull()
      .references(() => actors.id, { onDelete: 'cascade' }),
    linkedActorId: uuid('linked_actor_id')
      .notNull()
      .references(() => actors.id, { onDelete: 'cascade' }),
    templateId: uuid('template_id')
      .notNull()
      .references(() => personaTemplates.id, { onDelete: 'restrict' }),
    createdByEventId: uuid('created_by_event_id').notNull(),
    activeFrom: timestamp('active_from', { withTimezone: true })
      .notNull()
      .defaultNow(),
    status: text('status').notNull().default('active'),
    mergePolicyVersion: text('merge_policy_version').notNull(),
  },
  (table) => ({
    canonicalIdx: index('identity_links_canonical_idx').on(
      table.canonicalActorId,
    ),
    linkedIdx: index('identity_links_linked_idx').on(table.linkedActorId),
  }),
);


import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { accountStatusEnum } from './enums.js';

/* -------------------------------------------------------------------------- */
/*                                  accounts                                  */
/* -------------------------------------------------------------------------- */

export const accounts = pgTable(
  'accounts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    status: accountStatusEnum('status').notNull().default('active'),
    primaryEmail: text('primary_email'),
    appleSubject: text('apple_subject'),
    displayName: text('display_name').notNull(),
    locale: text('locale').notNull().default('zh-CN'),
    timezone: text('timezone').notNull().default('Asia/Shanghai'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (table) => ({
    appleSubjectIdx: uniqueIndex('accounts_apple_subject_idx').on(
      table.appleSubject,
    ),
    primaryEmailIdx: uniqueIndex('accounts_primary_email_idx').on(
      table.primaryEmail,
    ),
  }),
);

export const accountPortableBackups = pgTable('account_portable_backups', {
  accountId: uuid('account_id').primaryKey().references(() => accounts.id, { onDelete: 'cascade' }),
  sha256: text('sha256').notNull(),
  document: text('document').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, table => [check('portable_backup_payload_size', sql`octet_length(${table.document}) <= 4194304`)]);

export const accountPortableMergeQuotas = pgTable('account_portable_merge_quotas', {
  accountId: uuid('account_id').primaryKey().references(() => accounts.id, { onDelete: 'cascade' }),
  lifetimeRows: integer('lifetime_rows').notNull(),
  lifetimeBytes: integer('lifetime_bytes').notNull(),
  windowStartedAt: timestamp('window_started_at', { withTimezone: true }).notNull(),
  windowRows: integer('window_rows').notNull(),
  windowBytes: integer('window_bytes').notNull(),
  windowCommits: integer('window_commits').notNull(),
}, table => [
  check('portable_merge_quota_nonnegative', sql`
    ${table.lifetimeRows} >= 0 AND ${table.lifetimeBytes} >= 0 AND
    ${table.windowRows} >= 0 AND ${table.windowBytes} >= 0 AND ${table.windowCommits} >= 0`),
]);

export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    refreshTokenHash: text('refresh_token_hash').notNull(),
    accessTokenHash: text('access_token_hash'),
    userAgent: text('user_agent').notNull().default('Unknown'),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    accountIdx: index('sessions_account_idx').on(table.accountId),
    accessTokenIdx: index('sessions_access_token_idx').on(
      table.accessTokenHash,
    ),
  }),
);

export const devices = pgTable(
  'devices',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    platform: text('platform').notNull(),
    pushTokenEncrypted: text('push_token_encrypted'),
    appVersion: text('app_version').notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    notificationPermission: text('notification_permission').notNull(),
  },
  (table) => ({
    accountIdx: index('devices_account_idx').on(table.accountId),
  }),
);


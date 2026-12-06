/**
 * Drizzle ORM schema for the Chat Buddy cloud runtime.
 *
 * Per DOMAIN_ARCHITECTURE §4-§5 and WEB_IMPLEMENTATION §5, every table
 * owns its opaque ID, foreign keys, and uniqueness constraints.
 * Authorization is computed in repositories, not in the database.
 */
import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const accountStatusEnum = pgEnum('account_status', [
  'active',
  'suspended',
  'deleting',
  'deleted',
]);

export const actorTypeEnum = pgEnum('actor_type', ['human', 'character']);
export const actorStatusEnum = pgEnum('actor_status', [
  'active',
  'unavailable',
  'blocked',
  'retired',
]);

export const personaRightsEnum = pgEnum('persona_rights_status', [
  'original',
  'licensed',
  'user_imported',
  'internal_test_only',
]);

export const conversationTypeEnum = pgEnum('conversation_type', [
  'direct',
  'group',
  'hidden_ai_direct',
]);

export const conversationMemberStatusEnum = pgEnum(
  'conversation_member_status',
  ['invited', 'active', 'declined', 'left', 'removed', 'blocked'],
);

export const invitationStatusEnum = pgEnum('invitation_status', [
  'pending',
  'accepted',
  'declined',
  'cancelled',
  'expired',
]);

export const relationshipStateEnum = pgEnum('relationship_state', [
  'requested',
  'accepted',
  'declined',
  'deleted',
  'blocked',
]);

export const memoryTypeEnum = pgEnum('memory_type', [
  'private',
  'shared',
  'public',
  'reported',
  'native_world',
]);

export const memoryConfidenceEnum = pgEnum('memory_confidence', [
  'observed',
  'reported',
  'inferred',
  'uncertain',
  'deceptive_claim',
]);

export const memoryGrantPermissionEnum = pgEnum('memory_grant_permission', [
  'know',
  'summarize',
  'quote',
  'disclose',
]);

export const proactiveStatusEnum = pgEnum('proactive_status', [
  'pending',
  'claimed',
  'sent',
  'cancelled',
  'expired',
  'failed',
]);

export const toolExecutionStatusEnum = pgEnum('tool_execution_status', [
  'requested',
  'awaiting_confirmation',
  'confirmed',
  'succeeded',
  'failed',
  'cancelled',
]);

export const messageKindEnum = pgEnum('message_kind', [
  'text',
  'image',
  'system',
  'invitation',
  'action_result',
]);

export const messageStatusEnum = pgEnum('message_status', [
  'queued',
  'sending',
  'accepted',
  'failed',
  'conflicted',
]);

export const burstClosedReasonEnum = pgEnum('burst_closed_reason', [
  'inactivity',
  'explicit_mention',
  'sender_left',
  'max_wait_guard',
  'manual',
]);


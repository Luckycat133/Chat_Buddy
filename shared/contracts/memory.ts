import { z } from 'zod';
import {
  MemoryConfidence,
  MemoryGrantPermission,
  MemoryType,
} from './enums.js';

const isoDatetime = z.string().datetime();

export const MemoryItemSchema = z.object({
  id: z.guid(),
  ownerActorId: z.guid(),
  relationshipId: z.guid().nullable(),
  sourceEventId: z.guid(),
  sourceActorId: z.guid().nullable(),
  type: z.nativeEnum(MemoryType),
  objectiveFact: z.string().min(1).max(4000),
  subjectiveInterpretation: z.string().max(4000),
  confidence: z.nativeEnum(MemoryConfidence),
  visibilityPolicy: z.record(z.string(), z.unknown()),
  sharePolicy: z.record(z.string(), z.unknown()),
  relevanceTags: z.array(z.string().min(1).max(64)).max(32),
  createdAt: isoDatetime,
  lastRecalledAt: isoDatetime.nullable(),
  supersededById: z.guid().nullable(),
  deletedAt: isoDatetime.nullable(),
});
export type MemoryItem = z.infer<typeof MemoryItemSchema>;

export const MemoryGrantSchema = z.object({
  memoryId: z.guid(),
  granteeActorId: z.guid(),
  grantedByEventId: z.guid(),
  permission: z.nativeEnum(MemoryGrantPermission),
  expiresAt: isoDatetime.nullable(),
});
export type MemoryGrant = z.infer<typeof MemoryGrantSchema>;

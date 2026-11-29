import { z } from 'zod';

const isoDatetime = z.string().datetime();

export const MomentAudiencePolicySchema = z.object({
  /** Actor ids or template slugs allowed to view; empty means audience=public-within-graph. */
  allowedActorIds: z.array(z.guid()).max(64),
  /** Visibility class: 'public-within-graph' | 'familiar' | 'restricted'. */
  class: z.enum(['public_within_graph', 'familiar', 'restricted']),
});
export type MomentAudiencePolicy = z.infer<typeof MomentAudiencePolicySchema>;

export const MomentSchema = z.object({
  id: z.guid(),
  actorId: z.guid(),
  socialGraphId: z.guid(),
  content: z.string().min(1).max(8000),
  mediaAssets: z
    .array(
      z.object({
        assetId: z.guid(),
        altText: z.string().max(280).nullable(),
      }),
    )
    .max(8),
  audiencePolicy: MomentAudiencePolicySchema,
  sourceEventId: z.guid().nullable(),
  createdAt: isoDatetime,
  deletedAt: isoDatetime.nullable(),
});
export type Moment = z.infer<typeof MomentSchema>;

export const MomentInteractionSchema = z.object({
  id: z.guid(),
  momentId: z.guid(),
  actorId: z.guid(),
  type: z.enum(['view', 'reaction', 'comment', 'reply']),
  content: z.string().max(2000).nullable(),
  parentInteractionId: z.guid().nullable(),
  createdAt: isoDatetime,
});
export type MomentInteraction = z.infer<typeof MomentInteractionSchema>;

/**
 * Realtime gateway per WEB_IMPLEMENTATION §8 + DOMAIN_ARCHITECTURE §12.
 *
 * One authenticated WebSocket manager per session. The gateway is
 * intentionally minimal here: it authenticates, registers channels,
 * and fans out events emitted by other workers.
 *
 * Production wiring would persist channels per account, dedupe by
 * event id, and apply ordered replay after reconnect.
 */
import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import { and, eq, or } from 'drizzle-orm';
import type { Database } from '../../db/index.js';
import {
  actors,
  conversationMembers,
  conversations,
  moments,
  relationships,
} from '../../db/schema.js';

export const MAX_CHANNELS_PER_CLIENT = 128;
export const CHANNEL_RE =
  /^(actor|friend_request|group_invitation|conversation|moment):([0-9a-fA-F-]{36})$/;

function parseAndNormalizeChannel(
  raw: string,
): { channel: string; kind: string; targetId: string } | null {
  const match = CHANNEL_RE.exec(raw);
  if (!match) return null;
  const kind = match[1]!;
  const targetId = match[2]!.toLowerCase();
  return { channel: `${kind}:${targetId}`, kind, targetId };
}

interface RealtimeClient {
  socket: WebSocket;
  accountId: string;
  actorId: string;
  channels: Set<string>;
  pendingChannels: Set<string>;
  cleanup: () => void;
  closed: boolean;
}

const clients = new Set<RealtimeClient>();

export function registerRealtimeGateway(app: FastifyInstance): void {
  const appClients = new Set<RealtimeClient>();

  app.addHook('onClose', async () => {
    for (const c of appClients) {
      c.closed = true;
      c.pendingChannels.clear();
      clients.delete(c);
      try {
        c.socket.close(1001, 'server shutting down');
      } catch {
        // ignore close errors during shutdown
      }
    }
    appClients.clear();
  });

  app.get('/v1/realtime', { websocket: true }, (socket, request) => {
    const ctx = request.requestContext;
    if (!ctx.accountId || !ctx.actorId) {
      socket.close(4401, 'unauthorized');
      return;
    }
    const actorIdLower = ctx.actorId.toLowerCase();
    const selfChannel = `actor:${actorIdLower}`;
    const client: RealtimeClient = {
      socket,
      accountId: ctx.accountId,
      actorId: actorIdLower,
      channels: new Set([selfChannel]),
      pendingChannels: new Set(),
      cleanup: () => undefined,
      closed: false,
    };

    const cleanup = () => {
      if (client.closed) return;
      client.closed = true;
      client.pendingChannels.clear();
      clients.delete(client);
      appClients.delete(client);
    };
    client.cleanup = cleanup;

    clients.add(client);
    appClients.add(client);

    socket.on('close', cleanup);
    socket.on('error', cleanup);

    socket.on('message', (raw: Buffer | string) => {
      if (client.closed) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== 'object') return;

      const msg = parsed as { subscribe?: unknown; unsubscribe?: unknown };

      if (typeof msg.unsubscribe === 'string') {
        const normalized = parseAndNormalizeChannel(msg.unsubscribe);
        const target = normalized ? normalized.channel : msg.unsubscribe.toLowerCase();
        if (target !== selfChannel) {
          client.channels.delete(target);
          client.pendingChannels.delete(target);
        }
        return;
      }

      if (typeof msg.subscribe === 'string') {
        const normalized = parseAndNormalizeChannel(msg.subscribe);
        if (!normalized) return;
        const { channel, kind, targetId } = normalized;
        if (client.channels.has(channel) || client.pendingChannels.has(channel)) {
          return;
        }
        if (
          client.channels.size + client.pendingChannels.size >=
          MAX_CHANNELS_PER_CLIENT
        ) {
          return;
        }
        client.pendingChannels.add(channel);

        void authorizeChannel(app.db, client.actorId, kind, targetId)
          .then((allowed) => {
            if (!allowed || client.closed) return;
            if (!client.pendingChannels.has(channel)) return;
            if (client.channels.size >= MAX_CHANNELS_PER_CLIENT) return;
            client.channels.add(channel);
          })
          .catch(() => {
            // Fail closed on authorization errors.
          })
          .finally(() => {
            client.pendingChannels.delete(channel);
          });
      }
    });
  });
}

async function authorizeChannel(
  db: Database,
  actorId: string,
  kind: string,
  targetId: string,
): Promise<boolean> {
  if (
    kind === 'actor' ||
    kind === 'friend_request' ||
    kind === 'group_invitation'
  ) {
    return targetId === actorId;
  }

  if (kind === 'conversation') {
    const [row] = await db
      .select({
        type: conversations.type,
        status: conversations.status,
        memberStatus: conversationMembers.status,
      })
      .from(conversations)
      .innerJoin(
        conversationMembers,
        eq(conversationMembers.conversationId, conversations.id),
      )
      .where(
        and(
          eq(conversations.id, targetId),
          eq(conversationMembers.actorId, actorId),
        ),
      )
      .limit(1);

    if (!row) return false;
    if (row.status !== 'active') return false;
    if (row.type === 'hidden_ai_direct') return false;
    return row.memberStatus === 'active';
  }

  if (kind === 'moment') {
    const [[viewer], [moment]] = await Promise.all([
      db
        .select({ socialGraphId: actors.socialGraphId, status: actors.status })
        .from(actors)
        .where(eq(actors.id, actorId))
        .limit(1),
      db
        .select()
        .from(moments)
        .where(eq(moments.id, targetId))
        .limit(1),
    ]);

    if (!viewer || viewer.status === 'blocked' || viewer.status === 'retired') {
      return false;
    }
    if (!moment || moment.deletedAt) return false;
    if (viewer.socialGraphId !== moment.socialGraphId) return false;
    if (moment.actorId === actorId) return true;

    const [rel] = await db
      .select({ state: relationships.state })
      .from(relationships)
      .where(
        and(
          eq(relationships.socialGraphId, moment.socialGraphId),
          or(
            and(
              eq(relationships.actorAId, actorId),
              eq(relationships.actorBId, moment.actorId),
            ),
            and(
              eq(relationships.actorAId, moment.actorId),
              eq(relationships.actorBId, actorId),
            ),
          ),
        ),
      )
      .limit(1);

    if (rel?.state === 'blocked') return false;

    const policy = moment.audiencePolicy as {
      allowedActorIds?: unknown;
      class?: unknown;
    } | null;
    if (!policy || typeof policy !== 'object') return false;

    if (
      Array.isArray(policy.allowedActorIds) &&
      policy.allowedActorIds.some(
        (item) => typeof item === 'string' && item.toLowerCase() === actorId,
      )
    ) {
      return true;
    }
    if (policy.class === 'public_within_graph') return true;
    if (policy.class === 'familiar') return rel?.state === 'accepted';
    return false;
  }

  return false;
}

export function broadcastEvent(channel: string, payload: unknown): number {
  const normalized = parseAndNormalizeChannel(channel);
  const canonicalChannel = normalized ? normalized.channel : channel.toLowerCase();
  const frame = JSON.stringify({ channel: canonicalChannel, payload });
  let sent = 0;
  for (const c of Array.from(clients)) {
    if (c.channels.has(canonicalChannel) && c.socket.readyState === c.socket.OPEN) {
      try {
        c.socket.send(frame);
        sent += 1;
      } catch {
        c.cleanup();
      }
    }
  }
  return sent;
}

// Channel conventions per DOMAIN_ARCHITECTURE §12:
//   actor:<actor_id>           direct events for an actor
//   conversation:<id>          conversation-level events
//   moment:<id>                Moment interactions
//   friend_request:<actor_id>  friend-request state changes for an actor
//   group_invitation:<actor_id> group-invitation state changes for an actor
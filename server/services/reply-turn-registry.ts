import type { Database } from '../../db/index.js';

/** Existing ordinary-generation service is not started by the HTTP server.
 * This is process-local ownership, not a distributed or durable job queue.
 * The existing transactional message/event receipt remains the durable
 * duplicate-delivery authority. Never hold a DB transaction over a model call. */
const MAX_RECENT_RETIREMENTS = 2048;
const TURN_DEADLINE_MS = 180_000;

export class ReplyRevokedError extends Error {
  constructor() {
    super('Ordinary reply is no longer authorized');
    this.name = 'ReplyRevokedError';
  }
}

interface Turn {
  key: string;
  conversationId: string;
  characterActorId: string;
  direct: boolean;
  members: Set<string>;
  accounts: Set<string>;
  controller: AbortController;
}
interface Registry {
  active: Map<string, Turn>;
  retired: Map<string, true>;
}
const registries = new WeakMap<Database, Registry>();
function registry(db: Database): Registry {
  let value = registries.get(db);
  if (!value) {
    value = { active: new Map(), retired: new Map() };
    registries.set(db, value);
  }
  return value;
}
function retire(state: Registry, key: string) {
  state.retired.set(key, true);
  if (state.retired.size > MAX_RECENT_RETIREMENTS) {
    const first = state.retired.keys().next().value;
    if (first !== undefined) state.retired.delete(first);
  }
}

export function claimOrdinaryReply(
  db: Database,
  input: Omit<Turn, 'controller' | 'members' | 'accounts'> & { members: string[]; accounts: string[] },
) {
  const state = registry(db);
  if (state.active.has(input.key) || state.retired.has(input.key)) return null;
  const controller = new AbortController();
  const turn = { ...input, members: new Set(input.members), accounts: new Set(input.accounts), controller };
  state.active.set(turn.key, turn);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  return {
    signal: controller.signal,
    start() {
      if (timeout || controller.signal.aborted) return;
      timeout = setTimeout(() => controller.abort(new Error('Ordinary reply deadline exceeded')), TURN_DEADLINE_MS);
      timeout.unref();
    },
    // Only the owning invocation may close its slot. Cancelled/silent
    // decisions remain in a bounded in-process tombstone set; these are
    // neither durable attention decisions nor a new public event.
    finish(terminal: boolean) {
      if (timeout) clearTimeout(timeout);
      if (state.active.get(turn.key) !== turn) return;
      if (terminal || controller.signal.reason instanceof ReplyRevokedError) retire(state, turn.key);
      state.active.delete(turn.key);
    },
  };
}

function revokeMatching(db: Database, predicate: (turn: Turn) => boolean) {
  const state = registries.get(db);
  if (!state) return;
  for (const turn of state.active.values()) {
    if (!predicate(turn)) continue;
    retire(state, turn.key);
    turn.controller.abort(new ReplyRevokedError());
  }
}

// Called only after a contact mutation has committed.
export function revokeOrdinaryContactReplies(db: Database, a: string, b: string, directOnly = false) {
  revokeMatching(db, turn => (!directOnly || turn.direct) && turn.members.has(a) && turn.members.has(b));
}
export function revokeOrdinaryAccountReplies(db: Database, accountId: string) {
  revokeMatching(db, turn => turn.accounts.has(accountId));
}
export function revokeOrdinaryConversationReplies(db: Database, conversationId: string) {
  revokeMatching(db, turn => turn.conversationId === conversationId);
}

/** Stop waiting for an uncooperative external promise on cancellation.
 * The promise is still observed, but its late resolution owns no writes. */
export async function abortableReplyWork<T>(signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
  if (!signal) return work();
  signal.throwIfAborted();
  let onAbort!: () => void;
  try {
    const cancelled = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    const value = await Promise.race([work(), cancelled]);
    signal.throwIfAborted();
    return value;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export interface CursorState {
  eventId: string;
  occurredAt: string;
}

export function encodeCursor(eventId: string, occurredAt: string): string {
  const payload: CursorState = {
    eventId,
    occurredAt,
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function decodeCursor(raw: string | undefined): CursorState | null {
  if (!raw) return null;
  try {
    const decoded = Buffer.from(raw, 'base64url').toString('utf8');
    const parsed = JSON.parse(decoded) as CursorState;
    // Accept any UUID-shaped event id, including the nil-UUID sentinel
    // emitted for empty deltas. (The stricter v7-shaped check rejected the
    // server's own sentinel cursor, silently resetting the sync position.)
    if (
      typeof parsed.eventId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        parsed.eventId,
      )
    ) {
      return null;
    }
    if (typeof parsed.occurredAt !== 'string' || Number.isNaN(Date.parse(parsed.occurredAt))) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

// A client with no delivered event has no lower bound. Keep the old opaque
// {eventId, occurredAt} envelope, reserving the nil UUID + this fixed instant.
export const INITIAL_SYNC_CURSOR = encodeCursor(
  '00000000-0000-0000-0000-000000000000', '0001-01-01T00:00:00.000Z',
);

/**
 * Quiet-hours policy helpers per WEB_IMPLEMENTATION §15 ("apply quiet
 * hours") and DOMAIN_ARCHITECTURE §10 ("re-check ... quiet hours").
 *
 * Policy shape (stored in `proactive_intents.quiet_hours_policy` jsonb):
 *   { startMinute: 0..1440, endMinute: 0..1440, timeZone?: string }
 * Minutes are since local midnight in `timeZone` when provided (IANA
 * name, e.g. 'Asia/Shanghai' — the user's local timezone); absent or
 * invalid zones fall back to the historical UTC basis so a malformed
 * zone can never silently disable a configured quiet window. An empty
 * object or a window where start === end means "no quiet hours".
 *
 * Pure functions only — no DB, no clock reads — so the scheduler and the
 * API creation path share one deterministic implementation.
 */

export interface QuietHoursPolicy {
  startMinute: number;
  endMinute: number;
  /**
   * Optional IANA timezone for the user-local basis. Absent or invalid
   * values fall back to UTC (fail-closed: the window still applies).
   */
  timeZone?: string;
}

const MINUTE_MS = 60_000;
const MAX_QUIET_SCAN_MINUTES = 3 * 1440;

/** Cached Intl formatters; zone → formatter (validated at creation). */
const zoneFormatterCache = new Map<string, Intl.DateTimeFormat>();

/**
 * Returns a formatter for the IANA zone, or null when the zone is not
 * supported by the runtime ICU database.
 */
function zoneFormatter(timeZone: string): Intl.DateTimeFormat | null {
  const cached = zoneFormatterCache.get(timeZone);
  if (cached) return cached;
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    zoneFormatterCache.set(timeZone, formatter);
    return formatter;
  } catch {
    return null;
  }
}

/**
 * Validate an IANA timezone name. Returns the trimmed name, or null when
 * absent/empty/unsupported (callers then fall back to the UTC basis).
 */
export function parseTimeZone(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return zoneFormatter(trimmed) ? trimmed : null;
}

/**
 * Parse an unknown policy value. Returns null when absent/empty/invalid,
 * meaning "no quiet hours apply". A valid window with an unsupported
 * timeZone keeps the window on the UTC basis (the zone is dropped, the
 * protection is not).
 */
export function parseQuietHoursPolicy(raw: unknown): QuietHoursPolicy | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const start = rec.startMinute;
  const end = rec.endMinute;
  const isMinute = (v: unknown): v is number =>
    typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 1440;
  if (!isMinute(start) || !isMinute(end)) return null;
  if (start === end) return null; // degenerate window = disabled
  const timeZone = parseTimeZone(rec.timeZone) ?? undefined;
  return timeZone ? { startMinute: start, endMinute: end, timeZone } : { startMinute: start, endMinute: end };
}

function minutesOfDay(t: Date, timeZone?: string): number {
  if (!timeZone) return t.getUTCHours() * 60 + t.getUTCMinutes();
  const parts = zoneFormatter(timeZone)!.formatToParts(t);
  const read = (type: string) => Number(parts.find(part => part.type === type)?.value ?? 0);
  return read('hour') * 60 + read('minute');
}

/** True when `t` falls inside the quiet window (user-local basis). */
export function inQuietHours(t: Date, policy: QuietHoursPolicy): boolean {
  const m = minutesOfDay(t, policy.timeZone);
  if (policy.startMinute < policy.endMinute) {
    return m >= policy.startMinute && m < policy.endMinute;
  }
  // Wrapping window (e.g. 23:00 -> 07:00).
  return m >= policy.startMinute || m < policy.endMinute;
}

/**
 * The instant the quiet window containing `t` ends. Returns `t` itself
 * when `t` is not inside a quiet window.
 */
export function nextQuietEnd(t: Date, policy: QuietHoursPolicy): Date | null {
  if (!inQuietHours(t, policy)) return t;
  if (policy.startMinute === 0 && policy.endMinute === 1440) return null;
  // Search real instants, not a local midnight plus a fixed number of
  // milliseconds: DST dates have missing/repeated wall-clock minutes.
  // This finds the first actually allowed minute, not an early/late UTC
  // approximation. Three days also bounds unusual timezone transitions.
  let candidate = Math.floor(t.getTime() / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  for (let i = 0; i < MAX_QUIET_SCAN_MINUTES; i++, candidate += MINUTE_MS) {
    const next = new Date(candidate);
    if (!inQuietHours(next, policy)) return next;
  }
  return null;
}

/** A null result describes an all-day/unresolvable quiet policy, not a
 * fabricated schedulable instant. The caller must decline or expire it. */
export function shiftOutOfQuietHours(notBefore: Date, policy: QuietHoursPolicy | null): Date | null {
  return policy ? nextQuietEnd(notBefore, policy) : notBefore;
}

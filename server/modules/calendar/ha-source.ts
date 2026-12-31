/**
 * The family feed read from Home Assistant calendars instead of Google.
 *
 * Any calendar Home Assistant can see becomes a source: an Outlook calendar
 * brought in by the MS365 integration, a CalDAV/iCloud one, a Remote Calendar
 * ICS link. Set
 *
 *   BURROW_CAL_FAMILY_HA_ENTITIES=calendar.your_family,calendar.school
 *
 * with BURROW_HASS_URL and BURROW_HASS_TOKEN (the same pair the map uses), and
 * the family feed mirrors those calendars through HA's REST API
 * (GET /api/calendars/<entity>?start=&end=), which already expands repeating
 * events into instances. Read only: nothing here writes to Home Assistant.
 *
 * Google settings for the family feed, when present, win: this is the
 * fallback for a household without a Google calendar, not a second feed.
 */

import type { GoogleEvent } from './google.ts';

const ENTITY = /^calendar\.[a-z0-9_]+$/;
const REQUEST_TIMEOUT_MS = 20_000;

export type HaCalendarFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
const defaultFetch: HaCalendarFetch = globalThis.fetch.bind(globalThis);
let haFetch: HaCalendarFetch = defaultFetch;

/** Tests hand in fixtures here; nothing in the suite reaches the network. */
export function setHaCalendarFetch(next: HaCalendarFetch): void {
  haFetch = next;
}

export function resetHaCalendarFetch(): void {
  haFetch = defaultFetch;
}

function env(name: string): string | null {
  const value = process.env[name]?.trim();
  return value ? value : null;
}

/** Home Assistant's base URL and token, or null when either is missing. */
export function haCredentials(): { url: string; token: string } | null {
  const url = env('BURROW_HASS_URL');
  const token = env('BURROW_HASS_TOKEN');
  return url && token ? { url: url.replace(/\/+$/, ''), token } : null;
}

/** The HA calendar entities the family feed mirrors; empty unless HA itself is configured. */
export function haCalendarEntities(): string[] {
  const raw = env('BURROW_CAL_FAMILY_HA_ENTITIES');
  if (!raw || !haCredentials()) return [];
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const id = part.trim();
    if (ENTITY.test(id)) seen.add(id);
  }
  return [...seen];
}

/** One HA calendar event, as GET /api/calendars/<entity> answers. */
export type HaCalendarEvent = {
  summary?: unknown;
  location?: unknown;
  start?: unknown;
  end?: unknown;
  uid?: unknown;
  recurrence_id?: unknown;
};

/** HA sends `{ date }` / `{ dateTime }`; tolerate a bare string as well. */
function when(value: unknown): { date?: string; dateTime?: string } {
  if (typeof value === 'string') return /^\d{4}-\d{2}-\d{2}$/.test(value) ? { date: value } : { dateTime: value };
  if (value && typeof value === 'object') {
    const v = value as { date?: unknown; dateTime?: unknown };
    if (typeof v.date === 'string') return { date: v.date };
    if (typeof v.dateTime === 'string') return { dateTime: v.dateTime };
  }
  return {};
}

/**
 * The event in Google's shape, so `toRow` (sync.ts) makes the row exactly as
 * it makes a Google one. The id names the calendar, the event and the
 * instance, so two instances of one repeating event are two rows.
 */
export function haAsGoogle(entity: string, event: HaCalendarEvent, syncedAt: string): GoogleEvent | null {
  const start = when(event.start);
  const end = when(event.end);
  if (!start.date && !start.dateTime) return null;
  if (start.dateTime && Number.isNaN(Date.parse(start.dateTime))) return null;
  const uid = typeof event.uid === 'string' && event.uid ? event.uid : null;
  const instance = typeof event.recurrence_id === 'string' && event.recurrence_id ? event.recurrence_id : (start.dateTime ?? start.date)!;
  const title = typeof event.summary === 'string' ? event.summary : '';
  const id = `ha:${entity}:${uid ?? title}:${instance}`;
  return {
    id,
    status: 'confirmed',
    summary: title,
    ...(typeof event.location === 'string' ? { location: event.location } : {}),
    start,
    end,
    updated: syncedAt,
  } as GoogleEvent;
}

export class HaCalendarError extends Error {
  constructor(
    readonly kind: 'auth' | 'retry',
    message: string,
  ) {
    super(message);
    this.name = 'HaCalendarError';
  }
}

/**
 * Every event on every configured entity between `timeMin` and `timeMax`.
 * All or nothing: one calendar failing fails the read, so a sync never
 * replaces the window with half the family's events.
 */
export async function listHaEvents(
  entities: readonly string[],
  window: { timeMin: string; timeMax: string },
): Promise<{ entity: string; event: HaCalendarEvent }[]> {
  const creds = haCredentials();
  if (!creds) throw new HaCalendarError('auth', 'Home Assistant is not configured (BURROW_HASS_URL and BURROW_HASS_TOKEN)');
  const out: { entity: string; event: HaCalendarEvent }[] = [];
  for (const entity of entities) {
    const url = new URL(`${creds.url}/api/calendars/${encodeURIComponent(entity)}`);
    url.searchParams.set('start', window.timeMin);
    url.searchParams.set('end', window.timeMax);
    let res: Response;
    try {
      res = await haFetch(url.toString(), {
        headers: { authorization: `Bearer ${creds.token}`, accept: 'application/json' },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new HaCalendarError('retry', `Home Assistant did not answer for ${entity}`);
    }
    if (res.status === 401 || res.status === 403) {
      throw new HaCalendarError('auth', `Home Assistant refused the token for ${entity} (HTTP ${res.status})`);
    }
    if (!res.ok) throw new HaCalendarError('retry', `Home Assistant answered HTTP ${res.status} for ${entity}`);
    const body = (await res.json().catch(() => null)) as unknown;
    if (!Array.isArray(body)) throw new HaCalendarError('retry', `Home Assistant sent no event list for ${entity}`);
    for (const event of body) if (event && typeof event === 'object') out.push({ entity, event: event as HaCalendarEvent });
  }
  return out;
}

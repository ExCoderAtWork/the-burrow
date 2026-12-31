import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, type DB } from '../server/db.ts';
import { allMigrations } from '../server/modules/index.ts';
import { feedConfig, feedRow, liveFeeds, seedFeeds } from '../server/modules/calendar/feeds.ts';
import { haCalendarEntities, resetHaCalendarFetch, setHaCalendarFetch } from '../server/modules/calendar/ha-source.ts';
import { dormantReason, dueFeeds, haRow, syncFeed, tick } from '../server/modules/calendar/sync.ts';
import { eventsBetween } from '../server/modules/calendar/view.ts';
import { hasGoogleCalendarCredentials, isStandaloneCalendar } from '../server/modules/calendar/write/add.ts';
import { isCalendarDemo } from '../server/demo/index.ts';
import { seedUsers } from '../server/seed.ts';

// The family feed read from Home Assistant calendars (an Outlook calendar the
// MS365 integration brings into HA, or any other HA calendar), instead of Google.

const NOW = Date.parse('2026-12-30T18:00:00Z'); // Wednesday, noon CST
const ENV = [
  'BURROW_CAL_FAMILY_HA_ENTITIES',
  'BURROW_HASS_URL',
  'BURROW_HASS_TOKEN',
  'BURROW_CAL_CLIENT_ID',
  'BURROW_CAL_CLIENT_SECRET',
  'BURROW_CAL_FAMILY_REFRESH_TOKEN',
  'BURROW_CAL_FAMILY_CALENDAR_ID',
  'BURROW_CAL_WORK_REFRESH_TOKEN',
  'BURROW_CAL_WALL_REFRESH_TOKEN',
  'BURROW_DEMO_MODE',
  'BURROW_TZ',
] as const;
const saved: Partial<Record<(typeof ENV)[number], string>> = {};

type Asked = { url: string; auth: string | null };
let asked: Asked[];
let tmp: string;
let db: DB;

/** HA's GET /api/calendars/<entity>?start=&end= answer, per entity. */
function answer(byEntity: Record<string, unknown[] | number>): void {
  setHaCalendarFetch(async (input, init) => {
    const url = String(input);
    asked.push({ url, auth: new Headers(init?.headers).get('authorization') });
    const entity = decodeURIComponent(new URL(url).pathname.split('/').pop()!);
    const body = byEntity[entity];
    if (typeof body === 'number') return new Response('{"message":"no"}', { status: body });
    return Response.json(body ?? []);
  });
}

function configure(): void {
  process.env.BURROW_HASS_URL = 'http://ha.test:8123/';
  process.env.BURROW_HASS_TOKEN = 'ha-token';
  process.env.BURROW_CAL_FAMILY_HA_ENTITIES = 'calendar.your_family, calendar.school';
}

beforeEach(() => {
  for (const name of ENV) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
  process.env.BURROW_TZ = 'America/Chicago';
  asked = [];
  tmp = mkdtempSync(join(tmpdir(), 'burrow-ha-cal-'));
  db = openDb(join(tmp, 'b.sqlite'), allMigrations());
  seedUsers(db);
  seedFeeds(db, NOW);
});

afterEach(() => {
  resetHaCalendarFetch();
  db.close();
  rmSync(tmp, { recursive: true, force: true });
  for (const name of ENV) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

describe('configuration', () => {
  test('entities are read from a comma list and need the HA URL and token', () => {
    process.env.BURROW_CAL_FAMILY_HA_ENTITIES = 'calendar.your_family, calendar.school,,bogus, calendar.your_family';
    expect(haCalendarEntities()).toEqual([]);
    process.env.BURROW_HASS_URL = 'http://ha.test:8123';
    process.env.BURROW_HASS_TOKEN = 'ha-token';
    expect(haCalendarEntities()).toEqual(['calendar.your_family', 'calendar.school']);
  });

  test('an HA family feed is configured and live without any Google client', () => {
    configure();
    const family = feedConfig('family');
    expect(family.configured).toBe(true);
    expect(family.source).toBe('ha');
    expect(liveFeeds().map((f) => f.id)).toEqual(['family']);
    expect(dormantReason()).toBeNull();
  });

  test('Google settings for the family feed win over HA ones', () => {
    configure();
    process.env.BURROW_CAL_FAMILY_REFRESH_TOKEN = 'r';
    process.env.BURROW_CAL_FAMILY_CALENDAR_ID = 'c';
    expect(feedConfig('family').source).toBe('google');
  });

  test('without HA entities nothing changes', () => {
    expect(feedConfig('family').configured).toBe(false);
    expect(feedConfig('family').source).toBe('google');
    expect(liveFeeds()).toEqual([]);
  });
});

describe('an HA event as a row', () => {
  test('a timed event keeps its instant', () => {
    const row = haRow('calendar.school', {
      summary: 'Parent-teacher night',
      location: 'South MS',
      start: { dateTime: '2027-01-07T18:30:00-06:00' },
      end: { dateTime: '2027-01-07T20:00:00-06:00' },
      uid: 'abc',
      recurrence_id: null,
    }, '2026-12-30T18:00:00.000Z');
    expect(row).toMatchObject({
      feed_id: 'family',
      title: 'Parent-teacher night',
      location: 'South MS',
      all_day: 0,
      start_at: Date.parse('2027-01-08T00:30:00Z'),
      end_at: Date.parse('2027-01-08T02:00:00Z'),
      start_date: null,
      end_date: null,
    });
    expect(row!.id.startsWith('family:ha:')).toBe(true);
  });

  test('an all-day event keeps its dates with the end exclusive', () => {
    const row = haRow('calendar.birthdays', {
      summary: "Jack Bauer's Birthday",
      start: { date: '2027-08-28' },
      end: { date: '2027-08-29' },
      uid: 'bday-jack',
    }, 'x');
    expect(row).toMatchObject({ all_day: 1, start_date: '2027-08-28', end_date: '2027-08-29', start_at: null, end_at: null });
  });

  test('HA strings for start and end are read too (some integrations send them bare)', () => {
    expect(haRow('calendar.a', { summary: 'Bare', start: '2027-01-02', end: '2027-01-03' }, 'x')).toMatchObject({ all_day: 1, start_date: '2027-01-02' });
    expect(haRow('calendar.a', { summary: 'Bare', start: '2027-01-02T10:00:00+00:00', end: '2027-01-02T11:00:00+00:00' }, 'x')).toMatchObject({ all_day: 0 });
  });

  test('two instances of one repeating event are two rows', () => {
    const a = haRow('calendar.a', { summary: 'Wrestling', uid: 'w', recurrence_id: '20270105', start: { dateTime: '2027-01-05T17:00:00-06:00' }, end: { dateTime: '2027-01-05T19:00:00-06:00' } }, 'x');
    const b = haRow('calendar.a', { summary: 'Wrestling', uid: 'w', recurrence_id: '20270112', start: { dateTime: '2027-01-12T17:00:00-06:00' }, end: { dateTime: '2027-01-12T19:00:00-06:00' } }, 'x');
    expect(a!.id).not.toBe(b!.id);
  });

  test('no title reads as (No title); a malformed time is no row', () => {
    expect(haRow('calendar.a', { summary: '  ', start: { date: '2027-01-02' }, end: { date: '2027-01-03' } }, 'x')!.title).toBe('(No title)');
    expect(haRow('calendar.a', { summary: 'x', start: { dateTime: 'soon' }, end: { dateTime: 'later' } }, 'x')).toBeNull();
    expect(haRow('calendar.a', { summary: 'x' }, 'x')).toBeNull();
  });
});

describe('a sync from Home Assistant', () => {
  test('reads every entity over the window with the token and fills the family feed', async () => {
    configure();
    answer({
      'calendar.your_family': [
        { summary: 'Dinner at Grandma', start: { dateTime: '2026-12-31T17:00:00-06:00' }, end: { dateTime: '2026-12-31T19:00:00-06:00' }, uid: 'g' },
      ],
      'calendar.school': [{ summary: 'School resumes', start: { date: '2027-01-05' }, end: { date: '2027-01-06' }, uid: 's' }],
    });
    const outcome = await syncFeed(db, 'family', NOW);
    expect(outcome).toEqual({ feed: 'family', result: 'synced', events: 2 });

    expect(asked).toHaveLength(2);
    for (const a of asked) {
      expect(a.auth).toBe('Bearer ha-token');
      const url = new URL(a.url);
      expect(url.origin).toBe('http://ha.test:8123');
      expect(url.pathname.startsWith('/api/calendars/calendar.')).toBe(true);
      expect(url.searchParams.get('start')).toBeTruthy();
      expect(url.searchParams.get('end')).toBeTruthy();
    }
    expect(feedRow(db, 'family')?.state).toBe('connected');
    expect(eventsBetween(db, '2026-12-31', '2027-01-05').map((e) => e.title).sort()).toEqual(['Dinner at Grandma', 'School resumes']);
  });

  test('one entity failing keeps every event there was and retries later', async () => {
    configure();
    answer({ 'calendar.your_family': [{ summary: 'Kept', start: { date: '2026-12-31' }, end: { date: '2027-01-01' }, uid: 'k' }], 'calendar.school': [] });
    await syncFeed(db, 'family', NOW);
    answer({ 'calendar.your_family': [], 'calendar.school': 500 });
    const outcome = await syncFeed(db, 'family', NOW + 600_000);
    expect(outcome.result).toBe('retrying');
    expect(eventsBetween(db, '2026-12-31', '2026-12-31').map((e) => e.title)).toEqual(['Kept']);
  });

  test('a refused token disconnects the feed', async () => {
    configure();
    answer({ 'calendar.your_family': 401, 'calendar.school': [] });
    const outcome = await syncFeed(db, 'family', NOW);
    expect(outcome.result).toBe('disconnected');
    expect(feedRow(db, 'family')?.last_error).toContain('Home Assistant');
    expect(feedRow(db, 'family')?.last_error).not.toContain('ha-token');
  });
});

describe('the startup path', () => {
  // Regression: seedFeeds marked a configured feed with no OAuth client
  // 'disconnected', and an HA feed never has one, so it was never synced.
  test('seeding with an HA feed leaves it due, and a tick syncs it', async () => {
    configure();
    seedFeeds(db, NOW);
    expect(feedRow(db, 'family')?.state).toBe('not_connected');
    expect(feedRow(db, 'family')?.last_error).toBeNull();
    expect(dueFeeds(db, NOW)).toEqual(['family']);
    answer({ 'calendar.your_family': [{ summary: 'Ticked in', start: { date: '2026-12-31' }, end: { date: '2027-01-01' }, uid: 't' }], 'calendar.school': [] });
    const outcomes = await tick(db, NOW);
    expect(outcomes.find((o) => o.feed === 'family')).toEqual({ feed: 'family', result: 'synced', events: 1 });
  });
});

describe('standalone wall adds and demo mode with an HA feed', () => {
  test('a connected HA feed is not Google, so wall adds stay local', async () => {
    configure();
    answer({ 'calendar.your_family': [], 'calendar.school': [] });
    await syncFeed(db, 'family', NOW);
    expect(feedRow(db, 'family')?.state).toBe('connected');
    expect(hasGoogleCalendarCredentials(db)).toBe(false);
    process.env.BURROW_DEMO_MODE = 'on';
    expect(isStandaloneCalendar(db)).toBe(true);
  });

  test('an HA feed ends the demo calendar', () => {
    process.env.BURROW_DEMO_MODE = 'on';
    expect(isCalendarDemo(db)).toBe(true);
    configure();
    expect(isCalendarDemo(db)).toBe(false);
  });

  test('a connected work feed is still Google', () => {
    configure();
    db.query("UPDATE calendar_feeds SET state = 'connected' WHERE id = 'work'").run();
    expect(hasGoogleCalendarCredentials(db)).toBe(true);
  });
});

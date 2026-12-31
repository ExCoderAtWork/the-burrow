import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, type DB } from '../server/db.ts';
import { allMigrations } from '../server/modules/index.ts';
import { listFor, taskById } from '../server/modules/tasks/model.ts';
import {
  DONE_GRACE_MS,
  donetickLinks,
  resetDonetickFetch,
  resetDonetickSent,
  setDonetickFetch,
  syncDonetick,
} from '../server/modules/tasks/donetick.ts';
import { seed } from '../server/seed.ts';
import { verifyFamilyJson } from '../tools/verify-custom.ts';

// Donetick is the master of the linked areas: its next due date is when the
// area is on a kid's list, and finishing it on the wall completes it there.

const KITCHEN = 'task_seed_zone_0';
const PORCH = 'task_seed_zone_1';
const CONFIG = {
  houseName: 'The Test House',
  dailyTitle: 'The Daily Test',
  coinName: 'Test Bucks',
  starterBalances: false,
  members: [
    { name: 'Pat', username: 'pat', role: 'parent', glyph: '🧭', called: 'Dad' },
    { name: 'Ann', username: 'ann', role: 'child', glyph: '🦊', pin: '4821', earnsKoin: true },
  ],
  zones: [
    ['Kitchen', ['Ann'], { rule: { freq: 'weekly', interval: 1, weekdays: [4] }, parts: 0, donetick: 33 }],
    ['Porch', ['Ann'], { parts: 0 }],
  ],
  habits: [],
  shop: [],
};

const ENV = ['BURROW_DONETICK_URL', 'BURROW_DONETICK_TOKEN', 'BURROW_FAMILY_CONFIG', 'BURROW_DEMO_MODE', 'BURROW_TZ'] as const;
const saved: Partial<Record<(typeof ENV)[number], string>> = {};

type Call = { method: string; path: string; key: string | null };
let calls: Call[];
/** Donetick's chores as the fake server holds them; a complete moves the next due a week on. */
let chores: { id: number; name: string; nextDueDate: string | null; isActive: boolean }[];
let completeStatus: number;
let tmp: string;
let db: DB;
let ann: string;

function fakeDonetick(): void {
  setDonetickFetch(async (input, init) => {
    const url = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ method, path: url.pathname, key: new Headers(init?.headers).get('secretkey') });
    if (method === 'GET' && url.pathname === '/eapi/v1/chore') return Response.json(chores);
    const done = /^\/eapi\/v1\/chore\/(\d+)\/complete$/.exec(url.pathname);
    if (method === 'POST' && done) {
      if (completeStatus !== 200) return new Response('nope', { status: completeStatus });
      const chore = chores.find((c) => c.id === Number(done[1]))!;
      chore.nextDueDate = new Date(Date.parse(chore.nextDueDate!) + 7 * 86_400_000).toISOString();
      return Response.json(chore);
    }
    return new Response('not found', { status: 404 });
  });
}

/** A kid's tick, as the mark route writes it: against the task's newest version. */
function tick(task: string, user: string, day: string, done = true): void {
  const seq = db.query<{ seq: number }, [string]>('SELECT seq FROM tasks_versions WHERE task_id = ? ORDER BY day DESC, seq DESC LIMIT 1').get(task)!.seq;
  db.query(
    `INSERT INTO tasks_events(task_id,version_seq,user_id,day,part,kind,step_id,done,note,by_person,actor,at)
     VALUES (?,?,?,?,'anytime','mark',NULL,?,NULL,?,?,?)`,
  ).run(task, seq, user, day, done ? 1 : 0, user, `user:${user}`, new Date().toISOString());
}

const listed = (day: string) => listFor(db, ann, day).filter((i) => i.id === KITCHEN).map((i) => ({ day: i.day, done: i.done }));

beforeEach(() => {
  for (const name of ENV) saved[name] = process.env[name];
  tmp = mkdtempSync(join(tmpdir(), 'burrow-donetick-'));
  const path = join(tmp, 'family.local.json');
  writeFileSync(path, JSON.stringify(CONFIG));
  process.env.BURROW_FAMILY_CONFIG = path;
  process.env.BURROW_DEMO_MODE = 'on';
  process.env.BURROW_TZ = 'America/Chicago';
  process.env.BURROW_DONETICK_URL = 'https://chores.test/';
  process.env.BURROW_DONETICK_TOKEN = 'dt-key';
  // Wednesday 2026-12-30, 9:00 AM CST.
  setSystemTime(new Date('2026-12-30T15:00:00Z'));
  db = openDb(join(tmp, 'b.sqlite'), allMigrations());
  seed(db);
  ann = db.query<{ id: string }, []>("SELECT id FROM users WHERE slug = 'ann'").get()!.id;
  calls = [];
  completeStatus = 200;
  // Due Thursday 7:30 PM CST.
  chores = [{ id: 33, name: 'Clean Kitchen', nextDueDate: '2027-01-01T01:30:00Z', isActive: true }];
  fakeDonetick();
});

afterEach(() => {
  setSystemTime();
  resetDonetickFetch();
  resetDonetickSent();
  db.close();
  rmSync(tmp, { recursive: true, force: true });
  for (const name of ENV) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

describe('links', () => {
  test('a zone option names its Donetick chore; others are not linked', () => {
    expect(donetickLinks()).toEqual([{ taskId: KITCHEN, choreId: 33, room: 'Kitchen' }]);
  });

  test('verify-custom accepts a whole-number chore id and refuses anything else', () => {
    expect(verifyFamilyJson(process.env.BURROW_FAMILY_CONFIG, tmp)).toEqual([]);
    const bad = { ...CONFIG, zones: [['Kitchen', ['Ann'], { donetick: 'kitchen' }]] };
    const path = join(tmp, 'bad.json');
    writeFileSync(path, JSON.stringify(bad));
    expect(verifyFamilyJson(path, tmp).map((i) => i.message).join('\n')).toContain('donetick must be a Donetick chore id');
  });

  test('without the URL and key nothing is asked', async () => {
    delete process.env.BURROW_DONETICK_TOKEN;
    expect(await syncDonetick(db)).toEqual({ result: 'dormant' });
    expect(calls).toEqual([]);
  });
});

describe('Donetick sets when the area is due', () => {
  test('the area takes Donetick\'s due day, in the house timezone, with the key in the secretkey header', async () => {
    const outcome = await syncDonetick(db);
    expect(outcome).toMatchObject({ result: 'synced', moved: 1, completed: 0 });
    expect(calls).toEqual([{ method: 'GET', path: '/eapi/v1/chore', key: 'dt-key' }]);
    const task = taskById(db, KITCHEN);
    expect(task.rule).toEqual({ freq: 'once', date: '2026-12-31' });
    expect(task.anchor).toBe('2026-12-31');
    expect(listed('2026-12-30')).toEqual([]);
    expect(listed('2026-12-31')).toEqual([{ day: '2026-12-31', done: false }]);
  });

  test('an overdue chore stays on her list until it is done', async () => {
    chores[0]!.nextDueDate = '2026-12-25T01:30:00Z';
    await syncDonetick(db);
    expect(listed('2026-12-30')).toEqual([{ day: '2026-12-30', done: false }]);
  });

  test('a second sync with nothing new changes nothing', async () => {
    await syncDonetick(db);
    const versions = () => db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM tasks_versions WHERE task_id = '${KITCHEN}'`).get()!.n;
    const before = versions();
    expect(await syncDonetick(db)).toMatchObject({ moved: 0, completed: 0 });
    expect(versions()).toBe(before);
  });

  test('completed in Donetick, with nothing ticked here, it leaves today\'s list at once', async () => {
    chores[0]!.nextDueDate = '2026-12-30T01:30:00Z'; // due yesterday evening
    await syncDonetick(db);
    expect(listed('2026-12-30')).toHaveLength(1);
    chores[0]!.nextDueDate = '2027-01-06T01:30:00Z'; // someone did it in Donetick
    await syncDonetick(db);
    expect(listed('2026-12-30')).toEqual([]);
    expect(listed('2027-01-05')).toEqual([{ day: '2027-01-05', done: false }]);
  });

  test('an unknown or inactive chore leaves the area alone', async () => {
    chores = [{ id: 99, name: 'Other', nextDueDate: '2027-01-01T01:30:00Z', isActive: true }];
    expect(await syncDonetick(db)).toMatchObject({ result: 'synced', moved: 0, missing: [33] });
    expect(taskById(db, KITCHEN).rule).toEqual({ freq: 'weekly', interval: 1, weekdays: [4] });
    chores = [{ id: 33, name: 'Clean Kitchen', nextDueDate: '2027-01-01T01:30:00Z', isActive: false }];
    expect(await syncDonetick(db)).toMatchObject({ moved: 0, missing: [33] });
  });

  test('the unlinked area keeps its own schedule', async () => {
    const before = taskById(db, PORCH).rule;
    await syncDonetick(db);
    expect(taskById(db, PORCH).rule).toEqual(before);
  });

  test('Donetick not answering is a retry, and changes nothing', async () => {
    setDonetickFetch(async () => new Response('down', { status: 502 }));
    expect(await syncDonetick(db)).toMatchObject({ result: 'retrying' });
    expect(taskById(db, KITCHEN).rule).toEqual({ freq: 'weekly', interval: 1, weekdays: [4] });
  });
});

describe('finishing it on the wall completes it in Donetick', () => {
  beforeEach(async () => {
    chores[0]!.nextDueDate = '2026-12-30T01:30:00Z'; // due, so on today's list
    await syncDonetick(db);
    calls = [];
  });

  test('after the grace period one complete is sent, and today still shows it done', async () => {
    tick(KITCHEN, ann, '2026-12-30');
    setSystemTime(new Date(Date.now() + DONE_GRACE_MS + 1_000));
    const outcome = await syncDonetick(db);
    expect(outcome).toMatchObject({ result: 'synced', completed: 1, moved: 1 });
    expect(calls.filter((c) => c.method === 'POST')).toEqual([{ method: 'POST', path: '/eapi/v1/chore/33/complete', key: 'dt-key' }]);
    // Done today, as she left it; due again on Donetick's next day.
    expect(listed('2026-12-30')).toEqual([{ day: '2026-12-30', done: true }]);
    expect(listed('2026-12-31')).toEqual([]);
    expect(listed('2027-01-05')).toEqual([{ day: '2027-01-05', done: false }]);
    // And never sent twice.
    calls = [];
    await syncDonetick(db);
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
  });

  test('inside the grace period nothing is sent, so an undo costs nothing', async () => {
    tick(KITCHEN, ann, '2026-12-30');
    setSystemTime(new Date(Date.now() + 10_000));
    expect(await syncDonetick(db)).toMatchObject({ completed: 0 });
    tick(KITCHEN, ann, '2026-12-30', false);
    setSystemTime(new Date(Date.now() + DONE_GRACE_MS + 1_000));
    expect(await syncDonetick(db)).toMatchObject({ completed: 0 });
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
  });

  test('a refused complete is tried again on the next sync', async () => {
    tick(KITCHEN, ann, '2026-12-30');
    setSystemTime(new Date(Date.now() + DONE_GRACE_MS + 1_000));
    completeStatus = 500;
    expect(await syncDonetick(db)).toMatchObject({ completed: 0, failed: [33] });
    completeStatus = 200;
    expect(await syncDonetick(db)).toMatchObject({ completed: 1 });
  });

  test('if Donetick already moved on, the wall\'s tick sends nothing', async () => {
    tick(KITCHEN, ann, '2026-12-30');
    chores[0]!.nextDueDate = '2027-01-06T01:30:00Z';
    setSystemTime(new Date(Date.now() + DONE_GRACE_MS + 1_000));
    expect(await syncDonetick(db)).toMatchObject({ completed: 0, moved: 1 });
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
    expect(listed('2026-12-30')).toEqual([{ day: '2026-12-30', done: true }]);
  });
});

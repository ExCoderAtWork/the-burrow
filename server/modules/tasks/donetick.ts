/**
 * Donetick as the master of the linked areas (a zone with `donetick: <chore id>`
 * in data/family.local.json).
 *
 * Every minute, with BURROW_DONETICK_URL and BURROW_DONETICK_TOKEN set:
 *
 *  1. Wall to Donetick. When a kid has finished a linked area's current
 *     occurrence, and her last tick on it is older than DONE_GRACE_MS (so an
 *     undo costs nothing), the chore is completed in Donetick
 *     (POST /eapi/v1/chore/:id/complete). Only while Donetick is still waiting
 *     on that occurrence: if it has moved on, nothing is sent. That check, plus
 *     a per-process note of what was sent, is what keeps a complete from ever
 *     going twice, so no table is needed.
 *
 *  2. Donetick to wall. The area's rule becomes a one-off on Donetick's next
 *     due day (house timezone). A one-off stays on her list from that day until
 *     it is done, which is how an overdue Donetick chore behaves. If a kid
 *     finished it today, the new day takes effect tomorrow, so today still
 *     shows her tick; otherwise it takes effect today (someone did it in
 *     Donetick, so it leaves her list at once).
 *
 * The Burrow keeps who does the area and what it pays; Donetick keeps when.
 * Nothing is written to Donetick but completes; nothing is read but the
 * chore list. The key travels only in Donetick's `secretkey` header.
 */

import type { DB } from '../../db.ts';
import { readFamilyConfig } from '../../seed.ts';
import { dayOf, shiftDay } from '../calendar/time.ts';
import { eventsFor, folded, saveTask, taskById, taskParts, todayKey, type Task } from './model.ts';

/** How long a tick must stand before it is sent to Donetick. */
export const DONE_GRACE_MS = 60_000;
export const SYNC_EVERY_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;

export type DonetickFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
const defaultFetch: DonetickFetch = globalThis.fetch.bind(globalThis);
let donetickFetch: DonetickFetch = defaultFetch;

/** Tests hand in a fake Donetick here; nothing in the suite reaches the network. */
export function setDonetickFetch(next: DonetickFetch): void {
  donetickFetch = next;
}

export function resetDonetickFetch(): void {
  donetickFetch = defaultFetch;
}

export type DonetickLink = { taskId: string; choreId: number; room: string };

/** The linked areas, from the family config's zone options. */
export function donetickLinks(): DonetickLink[] {
  return readFamilyConfig().zones.flatMap(([room, , options], i) =>
    options && Number.isInteger(options.donetick) && options.donetick! > 0
      ? [{ taskId: `task_seed_zone_${i}`, choreId: options.donetick!, room }]
      : [],
  );
}

function credentials(): { url: string; key: string } | null {
  const url = process.env.BURROW_DONETICK_URL?.trim();
  const key = process.env.BURROW_DONETICK_TOKEN?.trim();
  return url && key ? { url: url.replace(/\/+$/, ''), key } : null;
}

type Chore = { id: number; name?: string; nextDueDate: string | null; isActive?: boolean };

export type DonetickOutcome =
  | { result: 'dormant' }
  | { result: 'retrying'; error: string }
  | { result: 'synced'; moved: number; completed: number; missing: number[]; failed: number[] };

class DonetickError extends Error {}

async function call(path: string, method: 'GET' | 'POST'): Promise<Response> {
  const creds = credentials()!;
  try {
    return await donetickFetch(`${creds.url}${path}`, {
      method,
      headers: { secretkey: creds.key, accept: 'application/json' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new DonetickError(`Donetick did not answer ${method} ${path}`);
  }
}

async function chores(): Promise<Map<number, Chore>> {
  const res = await call('/eapi/v1/chore', 'GET');
  if (!res.ok) throw new DonetickError(`Donetick answered HTTP ${res.status} for the chore list`);
  const body = (await res.json().catch(() => null)) as unknown;
  if (!Array.isArray(body)) throw new DonetickError('Donetick sent no chore list');
  const out = new Map<number, Chore>();
  for (const c of body as Chore[]) if (c && Number.isInteger(c.id)) out.set(c.id, c);
  return out;
}

/** Donetick's next due instant as a house day, or null for none. */
function dueDay(chore: Chore): string | null {
  if (!chore.nextDueDate) return null;
  const at = Date.parse(chore.nextDueDate);
  return Number.isNaN(at) ? null : dayOf(at);
}

/** Done, for one kid on one day: every part of the area ticked. */
function doneOn(db: DB, task: Task, user: string, day: string): boolean {
  return taskParts(task).every((part) => folded(task, eventsFor(db, task, user, day, part)).done);
}

/** The newest tick on the area for this kid and day, as epoch ms. */
function lastTickAt(db: DB, task: Task, user: string, day: string): number {
  const row = db
    .query<{ at: string }, [string, string, string]>('SELECT at FROM tasks_events WHERE task_id = ? AND user_id = ? AND day = ? ORDER BY seq DESC LIMIT 1')
    .get(task.id, user, day);
  return row ? Date.parse(row.at) : 0;
}

/** Has any assigned kid finished the current occurrence, with her last tick older than the grace? */
function finished(db: DB, task: Task, today: string, at: number): boolean {
  if (task.rule.freq !== 'once') return false;
  for (let day = task.anchor; day <= today; day = shiftDay(day, 1)) {
    for (const user of task.who) {
      if (doneOn(db, task, user, day) && at - lastTickAt(db, task, user, day) >= DONE_GRACE_MS) return true;
    }
  }
  return false;
}

const doneToday = (db: DB, task: Task, today: string) => task.who.some((user) => doneOn(db, task, user, today));

/** What this process has sent, `${taskId}:${anchor}`, so a slow Donetick is never sent a second complete. */
const sent = new Set<string>();

/** Tests only: forget what was sent. */
export function resetDonetickSent(): void {
  sent.clear();
}

/** One pass. Exported so a test can drive it; the server runs it every SYNC_EVERY_MS. */
export async function syncDonetick(db: DB): Promise<DonetickOutcome> {
  const links = donetickLinks();
  if (!credentials() || links.length === 0) return { result: 'dormant' };
  const at = Date.now();
  const today = todayKey();
  let moved = 0;
  let completed = 0;
  const missing: number[] = [];
  const failed: number[] = [];
  try {
    let list = await chores();
    for (const link of links) {
      let task: Task;
      try {
        task = taskById(db, link.taskId);
      } catch {
        continue; // the area was removed in the Burrow
      }
      if (task.archived_at) continue;
      const chore = list.get(link.choreId);
      if (!chore || chore.isActive === false) {
        missing.push(link.choreId);
        continue;
      }

      // 1. Wall to Donetick, only while Donetick still waits on this occurrence.
      const key = `${task.id}:${task.anchor}`;
      if (dueDay(chore) === task.anchor && !sent.has(key) && finished(db, task, today, at)) {
        const res = await call(`/eapi/v1/chore/${link.choreId}/complete`, 'POST');
        if (res.ok) {
          sent.add(key);
          completed++;
          list = await chores();
        } else {
          failed.push(link.choreId);
        }
      }

      // 2. Donetick to wall.
      const due = dueDay(list.get(link.choreId) ?? chore);
      if (!due) continue;
      if (task.rule.freq === 'once' && task.rule.date === due && task.anchor === due) continue;
      const next: Task = { ...task, rule: { freq: 'once', date: due }, anchor: due };
      saveTask(db, next, doneToday(db, task, today) ? shiftDay(today, 1) : today);
      moved++;
    }
  } catch (error) {
    if (error instanceof DonetickError) return { result: 'retrying', error: error.message };
    throw error;
  }
  return { result: 'synced', moved, completed, missing, failed };
}

/** The background lane: one line at start, then a pass a minute. Unref'd, so it never holds the process open. */
export function startDonetick(db: DB): void {
  const links = donetickLinks();
  if (!credentials() || links.length === 0) {
    if (links.length > 0) console.log('Donetick is dormant: BURROW_DONETICK_URL and BURROW_DONETICK_TOKEN are not both set');
    return;
  }
  let last = '';
  const run = () => {
    void syncDonetick(db)
      .then((o) => {
        const line =
          o.result === 'synced'
            ? `synced — ${o.completed} completed, ${o.moved} moved${o.missing.length ? `, missing chores ${o.missing.join(',')}` : ''}${o.failed.length ? `, complete failed for ${o.failed.join(',')}` : ''}`
            : o.result === 'retrying'
              ? `retrying — ${o.error}`
              : o.result;
        // Quiet when nothing happens: a line only when the news changes.
        const news = o.result === 'synced' && o.completed + o.moved + o.failed.length === 0 ? `quiet${o.missing.join(',')}` : line;
        if (news !== last) console.log(`Donetick · ${line}`);
        last = news;
      })
      .catch(() => console.error('Donetick sync failed unexpectedly'));
  };
  run();
  const handle = setInterval(run, SYNC_EVERY_MS);
  (handle as unknown as { unref?: () => void }).unref?.();
  console.log(`Donetick is the master of ${links.length} areas, checked every ${SYNC_EVERY_MS / 1000}s`);
}

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../server/db.ts';
import { allMigrations } from '../server/modules/index.ts';
import { readFamilyConfig, seed } from '../server/seed.ts';
import { verifyFamilyJson } from '../tools/verify-custom.ts';

// Family config options for a real household: a member kept off the daily
// habits (`chores: false`), zones with their own schedule (`zones[i][2]`), and
// no invented starter earnings (`starterBalances: false`).

const BASE = {
  houseName: 'The Test House',
  dailyTitle: 'The Daily Test',
  coinName: 'Test Bucks',
  members: [
    { name: 'Pat', username: 'pat', role: 'parent', glyph: '🧭', birthday: '1980-01-01', pronoun: 'him', called: 'Dad' },
    { name: 'Ann', username: 'ann', role: 'child', glyph: '🦊', birthday: '2012-02-02', pronoun: 'her', pin: '4821', earnsKoin: true },
    { name: 'Ben', username: 'ben', role: 'child', glyph: '🦡', birthday: '2014-03-03', pronoun: 'him', pin: '7350', earnsKoin: true },
    { name: 'Tot', username: 'tot', role: 'child', glyph: '🐣', birthday: '2022-04-04', pronoun: 'her', deck: false, earnsKoin: false, chores: false },
  ],
  zones: [
    ['Kitchen', ['Ann'], { rule: { freq: 'weekly', interval: 1, weekdays: [4] }, parts: 0 }],
    ['Bathroom', ['Ben'], { rule: { freq: 'weekly', interval: 2, weekdays: [0] }, anchor: '2027-01-03', parts: 0 }],
    ['Porch', ['Ben']],
  ],
  habits: [['Make your bed', 1, 2]],
  shop: [['Movie night pick', 15]],
};

type TaskRow = { id: string; who: string; rule: string; anchor: string; parts: number; worth: number | null };

let tmp: string;
const saved: Record<string, string | undefined> = {};

function withConfig(config: object): string {
  const path = join(tmp, 'family.local.json');
  writeFileSync(path, JSON.stringify(config));
  process.env.BURROW_FAMILY_CONFIG = path;
  return path;
}

function seeded(): ReturnType<typeof openDb> {
  const db = openDb(join(tmp, 'burrow.sqlite'), allMigrations());
  seed(db);
  return db;
}

function userId(db: ReturnType<typeof openDb>, slug: string): string {
  return db.query<{ id: string }, [string]>('SELECT id FROM users WHERE slug = ?').get(slug)!.id;
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'burrow-family-options-'));
  for (const key of ['BURROW_FAMILY_CONFIG', 'BURROW_DEMO_MODE']) saved[key] = process.env[key];
  // Worth, PINs and the coin shop are seeded only in demo mode.
  process.env.BURROW_DEMO_MODE = 'on';
});

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(tmp, { recursive: true, force: true });
});

describe('family config options', () => {
  test('readFamilyConfig keeps chores:false and defaults starterBalances to true', () => {
    const config = readFamilyConfig(withConfig(BASE));
    expect(config.members.find((m) => m.name === 'Tot')?.chores).toBe(false);
    expect(config.members.find((m) => m.name === 'Ann')).not.toHaveProperty('chores');
    expect(config.starterBalances).toBe(true);
    expect(readFamilyConfig(withConfig({ ...BASE, starterBalances: false })).starterBalances).toBe(false);
  });

  test('a chores:false member gets no seeded daily habit; the others do', () => {
    withConfig(BASE);
    const db = seeded();
    try {
      const bed = db.query<TaskRow, []>("SELECT * FROM tasks_tasks WHERE id = 'task_seed_bed'").get()!;
      const who = JSON.parse(bed.who) as string[];
      expect(who).toContain(userId(db, 'ann'));
      expect(who).toContain(userId(db, 'ben'));
      expect(who).not.toContain(userId(db, 'tot'));
    } finally {
      db.close();
    }
  });

  test('zone options set the schedule, phase and parts; a plain zone keeps the daily default', () => {
    withConfig(BASE);
    const db = seeded();
    try {
      const rows = db.query<TaskRow, []>("SELECT * FROM tasks_tasks WHERE id LIKE 'task_seed_zone_%' ORDER BY id").all();
      expect(rows.map((r) => r.id)).toEqual(['task_seed_zone_0', 'task_seed_zone_1', 'task_seed_zone_2']);
      const [kitchen, bathroom, porch] = rows as [TaskRow, TaskRow, TaskRow];

      expect(JSON.parse(kitchen.rule)).toEqual({ freq: 'weekly', interval: 1, weekdays: [4] });
      expect(kitchen.parts).toBe(0);
      expect(JSON.parse(kitchen.who)).toEqual([userId(db, 'ann')]);

      expect(JSON.parse(bathroom.rule)).toEqual({ freq: 'weekly', interval: 2, weekdays: [0] });
      expect(bathroom.anchor).toBe('2027-01-03');

      expect(JSON.parse(porch.rule)).toEqual({ freq: 'daily', interval: 1 });
      expect(porch.parts).toBe(5);
      expect(porch.anchor).not.toBe('2027-01-03');
    } finally {
      db.close();
    }
  });

  test('starterBalances:false seeds PINs, earners and the shop but no invented earnings', () => {
    withConfig({ ...BASE, starterBalances: false });
    const db = seeded();
    try {
      const count = (sql: string) => db.query<{ n: number }, []>(sql).get()!.n;
      expect(count('SELECT COUNT(*) AS n FROM tasks_koin')).toBe(0);
      expect(count("SELECT COUNT(*) AS n FROM tasks_events WHERE kind = 'mark'")).toBe(0);
      expect(count('SELECT COUNT(*) AS n FROM tasks_pins')).toBe(2);
      expect(count('SELECT COUNT(*) AS n FROM tasks_koin_people WHERE earns = 1')).toBe(2);
      expect(count('SELECT COUNT(*) AS n FROM tasks_koin_items')).toBe(1);
    } finally {
      db.close();
    }
  });

  test('without starterBalances the demo still seeds its starter earnings', () => {
    withConfig(BASE);
    const db = seeded();
    try {
      const earned = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM tasks_koin WHERE kind = 'earn'").get()!.n;
      expect(earned).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });
});

describe('verify-custom family options', () => {
  test('accepts the options', () => {
    expect(verifyFamilyJson(withConfig({ ...BASE, starterBalances: false }), tmp)).toEqual([]);
  });

  test('rejects malformed options with a readable message', () => {
    const bad = {
      ...BASE,
      starterBalances: 'no',
      members: BASE.members.map((m) => (m.name === 'Tot' ? { ...m, chores: 'nope' } : m)),
      zones: [
        ['Kitchen', ['Nobody']],
        ['Bath', ['Ann'], { rule: { freq: 'weekly', interval: 1, weekdays: [7] } }],
        ['Hall', ['Ann'], { anchor: '01/03/2027', parts: 9 }],
        'Garage',
      ],
    };
    const messages = verifyFamilyJson(withConfig(bad), tmp).map((i) => i.message).join('\n');
    expect(messages).toContain('"chores" must be true or false');
    expect(messages).toContain('"starterBalances" must be true or false');
    expect(messages).toContain('owner "Nobody" is not a member\'s name');
    expect(messages).toContain('weekdays from 0 (Sunday) to 6 (Saturday)');
    expect(messages).toContain('anchor must be a YYYY-MM-DD date');
    expect(messages).toContain('parts must be a whole number from 0 to 7');
    expect(messages).toContain('zones[3]: must be [room, [owner names]]');
  });
});

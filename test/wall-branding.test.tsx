import { afterEach, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { DEFAULT_BRANDING, branding, coinName, coinWord, setBranding } from '../client/src/branding.ts';
import { Masthead } from '../client/src/wall/front/Masthead.tsx';
import { koinSaid } from '../client/src/wall/koin/koin-wall.ts';
import { KoinBadgeView } from '../client/src/wall/koin/KoinBadge.tsx';
import { KoinShopView } from '../client/src/wall/koin/KoinShop.tsx';
import { koinWords, payWords } from '../client/src/screens/wall-settings/koin/koin-client.ts';
import type { WallShop } from '../client/src/wall/koin/koin-wall.ts';

// The family's own names reach every place the wall and the portal say them:
// the house name, the daily paper's title and the coin's name.

const BAUER = { houseName: 'The Portal', dailyTitle: 'The Daily Bauer', coinName: 'B Bucks' };
const BARE = { root: [], task: [], shop: [], wx: [], mark: [] } as never;
const noop = () => {};

afterEach(() => setBranding(DEFAULT_BRANDING));

describe('the branding store', () => {
  test('starts on the demo words and takes a read', () => {
    expect(branding()).toEqual(DEFAULT_BRANDING);
    expect(coinWord()).toBe('Koin');
    expect(coinName()).toBe('Burrow Koin');
    setBranding(BAUER);
    expect(branding()).toEqual(BAUER);
    expect(coinWord()).toBe('B Bucks');
    expect(coinName()).toBe('B Bucks');
  });

  test('a blank or missing field keeps the demo word for that field only', () => {
    setBranding({ houseName: '  The Portal  ', dailyTitle: '   ' });
    expect(branding()).toEqual({ houseName: 'The Portal', dailyTitle: 'The Daily Burrow', coinName: 'Burrow Koin' });
  });

  test('a read that brings no names keeps the ones the house already gave', () => {
    // The wall's shell also asks GET /api/session; signed out, that answer has
    // no branding, and it must not put the demo names back over the panel's.
    setBranding(BAUER);
    setBranding(undefined);
    setBranding(null);
    expect(branding()).toEqual(BAUER);
  });
});

describe('the coin is called by its name', () => {
  test('sentences say the family coin', () => {
    setBranding(BAUER);
    expect(koinSaid('Ian', 12)).toBe('Ian has 12 B Bucks');
    expect(koinSaid('Ian', -3)).toBe('Ian owes 3 B Bucks');
    expect(koinWords(12)).toBe('12 B Bucks');
    expect(payWords({ pays: 3, needs_setting: false })).toBe('Pays 3 B Bucks');
  });

  test('the demo keeps Burrow Koin and Koin', () => {
    expect(koinSaid('Maya', 12)).toBe('Maya has 12 Burrow Koin');
    expect(koinWords(12)).toBe('12 Koin');
  });

  test('the arriving badge and the shop wear the family coin', () => {
    setBranding(BAUER);
    const badge = render(createElement(KoinBadgeView, { koin: { balance: 20, waiting: 0, newest: { seq: 9, kind: 'earn', amount: 5 } }, name: 'Ian', arriving: { seq: 9, amount: 5 }, kit: BARE }));
    expect(badge).toContain('+5<small>B Bucks</small>');
    expect(badge).not.toMatch(/Koin/);

    const shop: WallShop = { user_id: 'u-ian', balance: 23, most_waiting: 3, waiting: [], answered: [], items: [] };
    const html = render(createElement(KoinShopView, { shop, page: 0, line: '', sheet: null, asking: null, canAsk: true, onAsk: noop, onPage: noop, onSheet: noop, kit: BARE }));
    expect(html).toContain('B Bucks to spend');
    expect(html).toContain('your B Bucks come back to you');
    expect(html).not.toMatch(/Koin/);
  });
});

describe('the daily paper wears its own title', () => {
  test('a family title is set as words, not the demo masthead picture', () => {
    setBranding(BAUER);
    const html = render(createElement(Masthead, {}));
    expect(html).toBe('<h1 class="wall-front-title">The Daily Bauer</h1>');
  });

  test('the demo keeps its masthead picture', () => {
    const html = render(createElement(Masthead, {}));
    expect(html).toContain('<img class="wall-front-masthead"');
    expect(html).toContain('alt="The Daily Burrow"');
  });
});

// Every name the family sees comes from branding.ts. A literal in a string or
// in JSX text would bring the demo name back on a configured house.
describe('no demo name is said outright', () => {
  const ROOT = join(import.meta.dir, '..', 'client', 'src');
  // kit.ts describes the artwork itself (the coin picture, the masthead picture), not the house.
  const EXEMPT = new Set(['branding.ts', join('wall', 'kit', 'kit.ts')]);
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const full = join(dir, name);
      return statSync(full).isDirectory() ? walk(full) : /\.(ts|tsx)$/.test(name) ? [full] : [];
    });
  // A quote, a backtick or a closing tag, then words up to the name: the name is inside text the page shows.
  const SAID = /['"`>}]([^'"`<>{]*\s)?(Koin|The Burrow|The Daily Burrow|the Burrow)\b/;
  const COMMENT = /^\s*(\/\/|\*|\/\*)/;

  test('client/src says no demo name outside branding.ts', () => {
    const hits: string[] = [];
    for (const file of walk(ROOT)) {
      const rel = file.slice(ROOT.length + 1);
      if (EXEMPT.has(rel)) continue;
      readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
        const code = line.replace(/\/\/.*$/, '').replace(/\/\*.*?\*\//g, '').replace(/\{\s*\/\*.*?\*\/\s*\}/g, '');
        if (!COMMENT.test(line) && SAID.test(code)) hits.push(`${rel}:${i + 1}: ${line.trim().slice(0, 120)}`);
      });
    }
    expect(hits).toEqual([]);
  });
});

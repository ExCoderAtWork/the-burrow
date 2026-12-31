/**
 * The house's own names (data/family.json houseName, dailyTitle, coinName, or
 * the BURROW_HOUSE_NAME / BURROW_DAILY_TITLE / BURROW_COIN_NAME overrides).
 *
 * The server sends them as `branding` on both GET /api/session (the portal)
 * and GET /api/panel (the wall). Each surface hands what it read to
 * `setBranding`; components read it with `useBranding()`, and plain string
 * helpers (the coin sentences in koin-wall.ts, koin-client.ts) read it with
 * `branding()`. One small store rather than a prop threaded through every
 * coin label: the names are house-wide, change only when the server
 * restarts, and are needed far from where the panel is read.
 *
 * Until a read arrives, and for any field left empty, the demo's own words
 * stand, so an unconfigured Burrow looks exactly as it always has.
 */

import { useSyncExternalStore } from 'react';
import type { HouseBranding } from './api.ts';

export const DEFAULT_BRANDING: HouseBranding = Object.freeze({
  houseName: 'The Burrow',
  dailyTitle: 'The Daily Burrow',
  coinName: 'Burrow Koin',
});

let current: HouseBranding = DEFAULT_BRANDING;
const listeners = new Set<() => void>();

const clean = (value: unknown, fallback: string): string =>
  typeof value === 'string' && value.trim() ? value.trim() : fallback;

/**
 * Take the names a read brought. Blank fields keep the demo words. A read
 * that brought no names at all (a signed-out GET /api/session, which the
 * wall's shell also makes) changes nothing.
 */
export function setBranding(next: Partial<HouseBranding> | null | undefined): void {
  if (!next) return;
  const merged: HouseBranding = {
    houseName: clean(next?.houseName, DEFAULT_BRANDING.houseName),
    dailyTitle: clean(next?.dailyTitle, DEFAULT_BRANDING.dailyTitle),
    coinName: clean(next?.coinName, DEFAULT_BRANDING.coinName),
  };
  if (
    merged.houseName === current.houseName &&
    merged.dailyTitle === current.dailyTitle &&
    merged.coinName === current.coinName
  ) return;
  current = merged;
  for (const listener of listeners) listener();
}

/** The names now, for plain functions outside React. */
export function branding(): HouseBranding {
  return current;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The names now, re-rendering when a read changes them. */
export function useBranding(): HouseBranding {
  return useSyncExternalStore(subscribe, branding, branding);
}

/** True when the house kept the demo's own names for this field. */
export const isDefault = (field: keyof HouseBranding, b: HouseBranding = current): boolean =>
  b[field] === DEFAULT_BRANDING[field];

/**
 * The coin's full name, as a sentence says it: "Burrow Koin", "B Bucks".
 */
export function coinName(b: HouseBranding = current): string {
  return b.coinName;
}

/**
 * The coin's short word, for tight places ("+5 Koin", "Koin to spend").
 * The demo shortens "Burrow Koin" to "Koin"; a family's own coin keeps its
 * whole name, since there is no safe way to guess a shorter one.
 */
export function coinWord(b: HouseBranding = current): string {
  return isDefault('coinName', b) ? 'Koin' : b.coinName;
}

/**
 * The house as it reads inside a sentence: the demo's "the Burrow" ("Back to
 * the Burrow"), or the family's own name as they wrote it ("Back to The Portal").
 */
export function houseInSentence(b: HouseBranding = current): string {
  return isDefault('houseName', b) ? 'the Burrow' : b.houseName;
}

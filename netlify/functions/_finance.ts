/**
 * Shared server-side helpers for GSCC Finance V1 (`finance` Netlify Blobs store).
 *
 * Uses updateJSON() from _blobs.ts for ETag-checked concurrent writes and
 * readJSON() from _profile-stats.ts for strong-consistency reads with local fallback.
 */
import { getStore } from '@netlify/blobs';
import type {
  CoreRosterAssignment,
  Fixture,
  FixtureAvailability,
  Player,
  Season,
} from '../../src/types/player';
import type { UmpiringDuty } from '../../src/types/umpiring';
import type {
  FinanceIndexDoc,
  SeasonFinanceDoc,
} from '../../src/types/finance';
import {
  FINANCE_INDEX_KEY,
  FINANCE_STORE,
  createEmptySeasonFinanceDoc,
  financeSeasonKey,
} from '../../src/utils/finance';
import { dutiesKey, DUTY_STORE } from '../../src/utils/umpiring';
import { updateJSON } from './_blobs';
import { readJSON, todayString } from './_profile-stats';

export const jsonResponse = (statusCode: number, data: unknown) => ({
  statusCode,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(data),
});

const RESERVED_OBJECT_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
]);

/** Guard dynamic record keys (duesId, team names) against Object.prototype collisions. */
export function isSafeRecordKey(key: unknown): key is string {
  return typeof key === 'string' && key.trim().length > 0 && !RESERVED_OBJECT_KEYS.has(key.trim());
}

/** Own-property lookup that never matches Object.prototype methods like `toString`. */
export function getOwnEntry<T>(
  record: Record<string, T> | undefined | null,
  key: string
): T | undefined {
  if (!record || !isSafeRecordKey(key)) return undefined;
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

/** Safely parse a JSON object request body, returning null if malformed or non-object. */
export function parseJsonBody(rawBody: string | null | undefined): Record<string, any> | null {
  try {
    const parsed = JSON.parse(rawBody || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, any>;
  } catch {
    return null;
  }
}

/**
 * Resolve season id/name from seasons-list first, falling back to finance index or persisted
 * finance doc so cross-season straggler sync still succeeds if a season was deleted from seasons-list.
 */
export async function resolveSeasonMeta(
  seasonId: string,
  seasons: Season[]
): Promise<{ id: string; name: string } | null> {
  const fromList = seasons.find((s) => s.id === seasonId);
  if (fromList) return { id: fromList.id, name: fromList.name };
  const index = await loadFinanceIndex();
  const fromIdx = getOwnEntry(index.seasons, seasonId);
  if (fromIdx) return { id: fromIdx.seasonId, name: fromIdx.seasonName };
  const doc = await loadSeasonFinanceDoc(seasonId, { strong: true });
  if (doc) return { id: doc.seasonId, name: doc.seasonName };
  return null;
}

export function financeStore() {
  return getStore({
    name: FINANCE_STORE,
    siteID: process.env.SITE_ID || '',
    token: process.env.NETLIFY_AUTH_TOKEN || '',
  });
}

export async function loadSeasonsList(): Promise<{ seasons: Season[]; activeSeason: Season | null }> {
  const [seasons, activeCached] = await Promise.all([
    readJSON<Season[]>('seasons', 'seasons-list'),
    readJSON<Season>('seasons', 'active-season'),
  ]);
  const list = seasons || [];
  const activeSeason =
    (activeCached?.id ? list.find((s) => s.id === activeCached.id) || activeCached : null) ||
    list.find((s) => s.isActive) ||
    list[0] ||
    null;
  return { seasons: list, activeSeason };
}

export async function loadFinanceIndex(): Promise<FinanceIndexDoc> {
  const existing = await readJSON<FinanceIndexDoc>(FINANCE_STORE, FINANCE_INDEX_KEY, { strong: true });
  return (
    existing || {
      version: 1,
      seasons: {},
      updatedAt: new Date().toISOString(),
    }
  );
}

export async function syncFinanceIndexEntry(doc: SeasonFinanceDoc): Promise<void> {
  const store = financeStore();
  await updateJSON<FinanceIndexDoc>(store, FINANCE_INDEX_KEY, (current) => {
    const base: FinanceIndexDoc = current || {
      version: 1,
      seasons: {},
      updatedAt: new Date().toISOString(),
    };
    return {
      version: 1,
      seasons: {
        ...base.seasons,
        [doc.seasonId]: {
          seasonId: doc.seasonId,
          seasonName: doc.seasonName,
          status: doc.status,
          previousSeasonId: doc.previousSeasonId,
          updatedAt: doc.updatedAt,
        },
      },
      updatedAt: new Date().toISOString(),
    };
  });
}

export async function loadSeasonFinanceDoc(
  seasonId: string,
  opts: { strong?: boolean } = {}
): Promise<SeasonFinanceDoc | null> {
  return await readJSON<SeasonFinanceDoc>(FINANCE_STORE, financeSeasonKey(seasonId), opts);
}

export async function loadAllSeasonFinanceDocs(
  seasons: Season[],
  index: FinanceIndexDoc,
  opts: { strong?: boolean } = {}
): Promise<Record<string, SeasonFinanceDoc>> {
  const seasonIds = [...new Set([...seasons.map((s) => s.id), ...Object.keys(index.seasons || {})])];
  const docs = await Promise.all(seasonIds.map((id) => loadSeasonFinanceDoc(id, opts)));
  const map: Record<string, SeasonFinanceDoc> = {};
  seasonIds.forEach((id, i) => {
    if (docs[i]) map[id] = docs[i]!;
  });
  return map;
}

/**
 * Atomic read-modify-write for a season's finance document.
 * Creates an empty doc seeded with `seasonName` if none exists yet.
 */
export async function updateSeasonFinanceDoc(
  seasonId: string,
  seasonName: string,
  updater: (doc: SeasonFinanceDoc) => Promise<SeasonFinanceDoc | null> | SeasonFinanceDoc | null,
  defaultPrevSeasonId: string | null = null
): Promise<SeasonFinanceDoc | null> {
  const store = financeStore();
  const saved = await updateJSON<SeasonFinanceDoc>(store, financeSeasonKey(seasonId), async (current) => {
    const base =
      current ||
      createEmptySeasonFinanceDoc(seasonId, seasonName, {
        previousSeasonId: defaultPrevSeasonId,
      });
    const next = await updater(base);
    if (!next) return null;
    return {
      ...next,
      seasonName: next.seasonName || seasonName,
      updatedAt: new Date().toISOString(),
    };
  });

  if (saved) {
    await syncFinanceIndexEntry(saved);
  }
  return saved;
}

/** Find the chronological previous season from seasons-list (used as sensible default for brand-new finance docs). */
export function inferPreviousSeasonId(seasons: Season[], seasonId: string): string | null {
  const sorted = [...seasons].sort((a, b) => (a.startDate || '').localeCompare(b.startDate || ''));
  const idx = sorted.findIndex((s) => s.id === seasonId);
  return idx > 0 ? sorted[idx - 1].id : null;
}

/**
 * Count games played (`wasSelected === true`) per playerId for a season,
 * reading past non-abandoned/non-forfeit fixtures + `fixture-availability`.
 */
export async function loadSeasonClubContext(seasonId: string): Promise<{
  players: Player[];
  coreRoster: CoreRosterAssignment[];
  fixtures: Fixture[];
  duties: UmpiringDuty[];
  gamesPlayedByPlayer: Record<string, number>;
}> {
  const [playersRaw, coreRaw, fixturesRaw, dutiesRaw] = await Promise.all([
    readJSON<Player[]>('players', 'players-all'),
    readJSON<CoreRosterAssignment[]>('core-roster', `core-roster-${seasonId}`),
    readJSON<Fixture[]>('fixtures', `fixtures-${seasonId}`),
    readJSON<UmpiringDuty[]>(DUTY_STORE, dutiesKey(seasonId)),
  ]);

  const players = playersRaw || [];
  const coreRoster = coreRaw || [];
  const fixtures = fixturesRaw || [];
  const duties = dutiesRaw || [];

  const today = todayString();
  const playedFixtures = fixtures.filter(
    (f) => f.date && f.date <= today && f.result !== 'abandoned' && f.result !== 'forfeit'
  );

  const availList = await Promise.all(
    playedFixtures.map((f) =>
      readJSON<FixtureAvailability>('fixture-availability', `availability-${f.id}`)
    )
  );

  const gamesPlayedByPlayer: Record<string, number> = {};
  for (const avail of availList) {
    if (!avail?.playerAvailability) continue;
    for (const rec of avail.playerAvailability) {
      if (rec.wasSelected && rec.playerId) {
        gamesPlayedByPlayer[rec.playerId] = (gamesPlayedByPlayer[rec.playerId] || 0) + 1;
      }
    }
  }

  return { players, coreRoster, fixtures, duties, gamesPlayedByPlayer };
}

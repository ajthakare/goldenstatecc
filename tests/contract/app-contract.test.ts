/**
 * Contract test: the replies the native app (jinxxlabs/gscc-app) reads.
 *
 * The app keeps its own copy of these shapes (types/api.ts, lib/admin*.ts) and
 * can't see website changes. This test seeds a small club in a fake Blobs store,
 * drives it through the real functions (practices created, votes cast,
 * statistics and the feed recalculated), then checks every reply the app reads
 * against the fields the app uses. A rename, a removed field or a changed type
 * fails here, before the app breaks for members.
 *
 * If a change here is intended: update the app first (or make it tolerate both),
 * then update the contract below. Each contract names the app file that reads it.
 */

import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import type { Handler, HandlerResponse } from '@netlify/functions';
import { arr, arr0, bool, check, lit, nul, num, obj, opt, rec, str, type Shape } from './shape';

// ---- Fake Blobs, shared by every store (one map per store name) ----
const blobs = new Map<string, { value: string; version: number }>();
const k = (store: string, key: string) => `${store}/${key}`;
const read = (store: string, key: string) => {
  const e = blobs.get(k(store, key));
  return e ? JSON.parse(e.value) : null;
};
const put = (store: string, key: string, data: unknown) => {
  const prev = blobs.get(k(store, key));
  blobs.set(k(store, key), { value: JSON.stringify(data), version: (prev?.version ?? 0) + 1 });
};

vi.mock('@netlify/blobs', () => ({
  getStore: (opts: { name: string } | string) => {
    const name = typeof opts === 'string' ? opts : opts.name;
    return {
      get: async (key: string, o: { type?: string } = {}) => {
        const e = blobs.get(k(name, key));
        if (!e) return null;
        return o.type === 'json' ? JSON.parse(e.value) : e.value;
      },
      getWithMetadata: async (key: string) => {
        const e = blobs.get(k(name, key));
        return e ? { data: JSON.parse(e.value), etag: `v${e.version}`, metadata: {} } : null;
      },
      set: async (key: string, value: string, o: { onlyIfMatch?: string; onlyIfNew?: boolean } = {}) => {
        const e = blobs.get(k(name, key));
        if (o.onlyIfMatch && o.onlyIfMatch !== `v${e?.version}`) return { modified: false };
        if (o.onlyIfNew && e) return { modified: false };
        blobs.set(k(name, key), { value: String(value), version: (e?.version ?? 0) + 1 });
        return { modified: true };
      },
      setJSON: async (key: string, data: unknown) => {
        put(name, key, data);
        return { modified: true };
      },
      delete: async (key: string) => void blobs.delete(k(name, key)),
      list: async (o: { prefix?: string } = {}) => ({
        blobs: [...blobs.keys()]
          .filter((key) => key.startsWith(`${name}/${o.prefix ?? ''}`))
          .map((key) => ({ key: key.slice(name.length + 1), etag: '' })),
        directories: [],
      }),
    };
  },
}));
vi.mock('../../src/utils/auditLog', () => ({ addAuditLog: async () => {} }));

import { createSession, hashPassword } from '../../src/middleware/auth';

// Wed 9 Dec 2026, 10 AM Pacific: before the Wednesday 6 PM vote deadline for Saturday's game
const NOW = new Date('2026-12-09T18:00:00Z');
const SEASON = 'w26';
const PASSWORD = 'contract-test-password';

const fn = async (name: string): Promise<any> => import(`../../netlify/functions/${name}.ts`);

const member = () => `Bearer ${createSession('p1', 'asha@example.com', 'member')}`;
const admin = () => `Bearer ${createSession('p9', 'admin@example.com', 'super_admin')}`;

/** Call a v1 (event) function and parse its JSON reply */
async function call(name: string, opts: { method?: string; auth?: string; query?: Record<string, string>; body?: unknown } = {}) {
  const mod = await fn(name);
  const headers: Record<string, string> = { host: 'goldenstatecc.org' };
  if (opts.auth) headers.authorization = opts.auth;
  if (mod.handler) {
    const res = (await (mod.handler as Handler)(
      {
        httpMethod: opts.method ?? 'GET',
        headers,
        queryStringParameters: opts.query ?? {},
        body: opts.body === undefined ? null : JSON.stringify(opts.body),
        path: `/.netlify/functions/${name}`,
        rawUrl: `https://goldenstatecc.org/.netlify/functions/${name}`,
      } as any,
      {} as any,
      () => {}
    )) as HandlerResponse;
    return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
  }
  // v2 (Request) function
  const url = new URL(`https://goldenstatecc.org/.netlify/functions/${name}`);
  for (const [key, v] of Object.entries(opts.query ?? {})) url.searchParams.set(key, v);
  const res: Response = await mod.default(
    new Request(url, {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    }),
    {} as any
  );
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const replies = new Map<string, unknown>();
async function get(name: string, opts: Parameters<typeof call>[1] = {}) {
  const res = await call(name, opts);
  if (res.status !== 200) throw new Error(`${name} returned ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body;
}

// ---- The sample club ----
beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  blobs.clear();
  const passwordHash = await hashPassword(PASSWORD);
  const stamp = { createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z', createdBy: 'seed', updatedBy: 'seed' };

  const person = (id: string, firstName: string, lastName: string, extra: Record<string, unknown> = {}) => ({
    id, firstName, lastName, isActive: true, email: `${firstName.toLowerCase()}@example.com`, passwordHash,
    registrationStatus: 'approved', role_auth: 'member', phone: '+1 4085550100',
    emergencyContactName: 'Contact', emergencyContactNumber: '+1 4085550101', role: 'Batsman',
    battingStyle: 'Right-hand bat', bowlingStyle: 'Right-arm medium', cricclubsId: '123', memberSince: '2025-01-01',
    privacy: { showPhone: true, showCompany: true }, jobCompany: 'ABC', jobTitle: 'Engineer', ...stamp, ...extra,
  });
  put('players', 'players-all', [
    person('p1', 'Asha', 'Rao'),
    person('p2', 'Dev', 'Shah', { role: 'Bowler', umpireStatus: 'Certified Umpire' }),
    person('p3', 'Ravi', 'Iyer'),
    person('p9', 'Admin', 'User', { role_auth: 'super_admin' }),
  ]);

  const season = {
    id: SEASON, name: 'Winter 2026-27', startDate: '2026-11-01', endDate: '2027-03-31', isActive: true,
    teams: [{ teamName: 'Tigers', division: 'T20-D1' }, { teamName: 'Bears', division: 'PB-D2' }], ...stamp,
  };
  put('seasons', 'seasons-list', [season]);
  put('seasons', 'active-season', season);

  const fixture = (id: string, date: string, extra: Record<string, unknown> = {}) => ({
    id, seasonId: SEASON, gameNumber: `Game ${id}`, date, time: '12:45 PM', team: 'Tigers', opponent: 'Rivals',
    venue: 'East Avenue', groundAddress: '1 Ground St', umpiringTeam: 'Bulls', division: 'T20-D1', isHomeTeam: true,
    ...stamp, ...extra,
  });
  put('fixtures', `fixtures-${SEASON}`, [
    fixture('past', '2026-12-05', { result: 'win', playerOfMatch: 'p1', youtubeVideoUrl: 'https://youtu.be/abc', scoringAppUrl: 'https://cricclubs.com/x', paidUmpireFee: true, umpireFeePaidBy: 'p1', umpireFeeAmount: 100 }),
    fixture('next', '2026-12-12'),
    fixture('bears', '2026-12-13', { team: 'Bears', isHomeTeam: false, division: 'PB-D2' }),
  ]);

  const roster = (playerId: string, playerName: string, teamName: string, extra: Record<string, unknown> = {}) => ({
    id: `r-${playerId}-${teamName}`, playerId, playerName, teamName, seasonId: SEASON, seasonName: season.name,
    isCore: true, ...stamp, ...extra,
  });
  const rosterAll = [
    roster('p1', 'Asha Rao', 'Tigers', { isCaptain: true }),
    roster('p2', 'Dev Shah', 'Tigers', { isViceCaptain: true }),
    roster('p3', 'Ravi Iyer', 'Bears'),
  ];
  // The season list and the per-team copies, as the roster save writes them
  put('core-roster', `core-roster-${SEASON}`, rosterAll);
  for (const team of ['Tigers', 'Bears']) {
    put('core-roster', `core-roster-${SEASON}-${team}`, rosterAll.filter((r) => r.teamName === team));
  }

  put('umpiring-duties', `duties-${SEASON}`, [
    {
      id: 'd1', seasonId: SEASON, gameNumber: 'Game 97', week: 'WEEK7', date: '2026-12-12', time: '12:45 PM',
      division: 'WB-D2', homeTeam: 'SF Thunders', visitorTeam: 'Pittsburg Pirates', venue: 'Seabreeze Park',
      groundAddress: '32600 Carmel Way', umpiringTeam: 'Bulls', umpire1: { playerId: 'p2' }, ...stamp,
    },
  ]);
  put('stream-overlay', 'match-ids', { tigers: { matchId: '1234', updatedAt: NOW.toISOString() } });
  put('push-subscriptions', 'subscriptions', [{ playerId: 'p1', endpoint: 'https://push.example/1', keys: {} }]);

  // Through the real functions: availability, the past game's selection, practices and votes
  expect((await call('availability-create', { method: 'POST', auth: admin(), body: { fixtureId: 'past', seasonId: SEASON } })).status).toBe(201);
  expect((await call('availability-update', {
    method: 'POST', auth: admin(),
    body: { fixtureId: 'past', updates: [{ playerId: 'p1', wasAvailable: true, wasSelected: true, duties: ['Warm Up'] }, { playerId: 'p2', wasAvailable: true, wasSelected: false }] },
  })).status).toBe(200);
  expect((await call('member-availability-update', { method: 'POST', auth: member(), body: { fixtureId: 'next', available: true } })).status).toBe(200);
  expect((await call('availability-create', { method: 'POST', auth: admin(), body: { fixtureId: 'next', seasonId: SEASON } })).status).toBe(200);

  const created = await call('practice-create', {
    method: 'POST', auth: admin(),
    body: { type: 'field', date: '2026-12-11', time: '17:00', location: 'Ochoa', seasonId: SEASON },
  });
  expect(created.status, JSON.stringify(created.body)).toBeLessThan(300);
  const practiceId = created.body?.data?.id ?? created.body?.practice?.id ?? created.body?.id;
  expect(practiceId).toBeTruthy();
  replies.set('practiceId', practiceId);
  expect((await call('practice-availability-update', { method: 'POST', auth: member(), body: { practiceId, response: 'yes', extraPlayers: 1 } })).status).toBe(200);

  // Recalculations the app's screens read from
  // No seasonId: the full run that also writes career stats (player-stats-*)
  expect((await call('statistics-calculate', { method: 'POST', auth: admin(), body: {} })).status).toBe(200);
  expect((await call('profile-stats-calculate', { method: 'POST', auth: admin(), body: {} })).status).toBe(200);
  const { rebuildStoredFeed } = await import('../../netlify/functions/_club-feed');
  await rebuildStoredFeed();
}, 60_000);

afterAll(() => vi.useRealTimers());

// ---- Shapes the app reads (copied from the app; keep these to what the app uses) ----

const badge = obj({ id: str, label: str, detail: str, icon: str, tone: str });
const feedItem = obj({
  id: str, kind: lit('result', 'video', 'milestone', 'debut', 'badge', 'upcoming', 'umpiring', 'social'),
  date: str, title: str, detail: opt(str), team: opt(str), playerId: opt(str), playerName: opt(str),
  photoUrl: opt(str), thumbnailUrl: opt(str), link: opt(obj({ href: str, label: str })), scorecardUrl: opt(str),
  tone: lit('win', 'loss', 'neutral', 'gold', 'blue', 'green'),
  potm: opt(obj({ playerName: str, playerId: opt(str), photoUrl: opt(str), note: opt(str) })),
});
const matchResult = lit('win', 'loss', 'tie', 'abandoned', 'forfeit');
const seasonStats = obj({
  seasonId: str, seasonName: str, isActive: bool, teams: arr0(str), alsoPlayedFor: opt(arr0(str)),
  captainOf: arr0(str), viceCaptainOf: arr0(str), matchesPlayed: num, teamFixtures: num, availabilityRate: num,
  practicesHeld: num, practicesCommitted: num, duties: num, potm: num, gamesUmpired: opt(num),
  practiceByType: opt(rec(obj({ held: num, committed: num }))),
});
const publicProfile = obj({
  id: str, firstName: str, lastName: str, role: opt(str), battingStyle: opt(str), bowlingStyle: opt(str),
  cricclubsUrl: opt(str), cricclubsId: opt(str), umpireStatus: opt(str), photoUrl: opt(str), memberSince: opt(str),
  currentTeams: arr0(str), phone: opt(str), jobCompany: opt(str), jobTitle: opt(str), badges: arr0(badge),
  stats: nul(obj({ matchesPlayed: num, potm: num, duties: num, gamesUmpired: opt(num), seasons: arr(seasonStats) })),
  statsCalculatedAt: opt(str),
});
const rateStats = obj({ totalFixtures: num, timesAvailable: num, gamesPlayed: num, availabilityRate: num, selectionRate: num });
const activity = obj({ timesAvailable: num, timesSelected: num, availabilityRate: num, selectionRate: num });
const practiceAvailability = obj({
  playerId: str, playerName: str, response: nul(lit('yes', 'bowling-only', 'not-available')),
  extraPlayers: opt(num), submittedAt: opt(str), lastUpdated: str,
});
const adminPractice = obj({
  id: str, type: lit('net', 'field'), title: str, date: str, time: str, location: str, seasonId: str,
  team: opt(str), description: opt(str), status: lit('active', 'cancelled', 'completed'), locked: bool,
  slotGroup: opt(str), slotNumber: opt(num), linkedPracticeIds: opt(arr0(str)), capacity: opt(num),
  playerAvailability: arr0(practiceAvailability),
  stats: obj({
    totalPlayers: num, respondedCount: num, yesCount: num, bowlingOnlyCount: num, notAvailableCount: num,
    noResponseCount: num, responseRate: num, battingCount: opt(num),
  }),
});
const timeRange = obj({ start: str, end: str });
const notificationTemplate = obj({ title: str, body: str, url: str });

interface Contract {
  fn: string;
  app: string;
  shape: Shape;
  opts?: () => Parameters<typeof call>[1];
  /** Pick the part of the reply the app reads */
  pick?: (body: any) => unknown;
}

const contracts: Contract[] = [
  // ---- Sign-in (lib/auth.tsx) ----
  {
    fn: 'auth-login', app: 'lib/auth.tsx',
    opts: () => ({ method: 'POST', body: { email: 'asha@example.com', password: PASSWORD, client: 'app' } }),
    shape: obj({ token: str, user: obj({ id: str, email: str, role: str }) }),
  },
  {
    fn: 'auth-refresh', app: 'lib/auth.tsx', opts: () => ({ method: 'POST', auth: member() }),
    shape: obj({ token: str, user: obj({ id: str, email: str, role: str }) }),
  },

  // ---- Player tabs (types/api.ts) ----
  {
    fn: 'club-feed-stored', app: 'types/api.ts ClubFeed (Feed tab)', opts: () => ({ auth: member() }),
    shape: obj({ upcoming: arr(feedItem), items: arr(feedItem) }),
  },
  {
    fn: 'club-feed-get', app: 'lib/players.ts (player Recent activity)', opts: () => ({ auth: member(), query: { playerId: 'p1' } }),
    shape: obj({ items: arr(feedItem) }),
  },
  {
    fn: 'fixtures-public', app: 'types/api.ts PublicSchedule (Fixtures tab)', opts: () => ({ auth: member() }),
    shape: obj({
      activeSeason: nul(obj({ id: str, name: str, startDate: str, endDate: str, teams: arr(obj({ teamName: str, division: str })) })),
      fixtures: arr(obj({
        id: str, seasonId: str, seasonName: str, gameNumber: str, date: str, time: str, team: str, opponent: str,
        isHomeTeam: bool, venue: str, groundAddress: opt(str), umpiringTeam: opt(str), division: str,
        result: opt(matchResult), playerOfMatch: opt(str), playerOfMatchName: opt(str),
        youtubeVideoUrl: opt(str), scoringAppUrl: opt(str),
      })),
      duties: arr(obj({
        id: str, gameNumber: str, week: opt(str), date: str, time: str, division: str, homeTeam: str,
        visitorTeam: str, venue: str, groundAddress: opt(str), umpiringTeam: str, umpires: opt(arr0(str)), seasonName: str,
      })),
    }),
  },
  {
    fn: 'member-fixtures-list', app: 'types/api.ts MemberFixture (My Fixtures)', opts: () => ({ auth: member() }),
    pick: (b) => b.fixtures ?? b,
    shape: arr(obj({
      id: str, gameNumber: str, date: str, time: str, team: str, opponent: str, venue: str, division: str,
      groundAddress: opt(str), isHomeTeam: bool, seasonName: str, availabilityOpen: bool,
      myAvailability: nul(bool), submittedAt: nul(str), canVote: bool, derbyTeam: nul(str),
      availabilityCounts: obj({ available: num, unavailable: num, noResponse: num }),
    })),
  },
  {
    fn: 'fixture-available-players-get', app: 'types/api.ts FixtureAvailablePlayers', opts: () => ({ auth: member(), query: { fixtureId: 'next' } }),
    shape: obj({ fixtureId: str, availablePlayers: arr(obj({ id: opt(str), name: str, status: lit('available') })), totalAvailable: num }),
  },
  {
    fn: 'practice-list', app: 'types/api.ts Practice (Practice tab)', opts: () => ({ auth: member() }),
    pick: (b) => b.practices ?? b,
    shape: arr(obj({
      id: str, type: lit('net', 'field'), title: str, date: str, time: str, location: str, team: opt(str),
      description: opt(str), locked: bool, myResponse: nul(lit('yes', 'bowling-only', 'not-available')),
      myExtraPlayers: num, submittedAt: nul(str), lastUpdated: nul(str),
      availabilityCounts: obj({
        yes: num, bowlingOnly: opt(num), notAvailable: num, noResponse: num, total: num, totalExtras: num, totalExpected: num,
      }),
      slotNumber: nul(num), slotGroup: nul(str), capacity: nul(num), battingCount: num,
      eveningNotAvailable: nul(num), inOtherSlot: nul(num),
    })),
  },
  {
    fn: 'practice-available-players-get', app: 'types/api.ts PracticePlayers',
    opts: () => ({ auth: member(), query: { practiceId: replies.get('practiceId') as string } }),
    shape: obj({
      practiceId: str, practiceType: lit('net', 'field'),
      yesPlayers: arr(obj({ id: opt(str), name: str, extraPlayers: num })),
      bowlingOnlyPlayers: arr0(obj({ id: opt(str), name: str, extraPlayers: num })),
      totalYes: num, totalBowlingOnly: num,
    }),
  },
  {
    fn: 'players-directory', app: 'types/api.ts DirectoryCard (Players tab)', opts: () => ({ auth: member() }),
    pick: (b) => b.players ?? b,
    shape: arr(obj({
      id: str, firstName: str, lastName: str, role: opt(str), photoUrl: opt(str), photoSmallUrl: opt(str),
      umpireStatus: opt(str), matchesPlayed: num, potm: num, badges: arr0(badge),
    })),
  },
  {
    fn: 'player-profile-get', app: 'types/api.ts PublicPlayerProfile', opts: () => ({ auth: member(), query: { id: 'p1' } }),
    pick: (b) => b.profile ?? b,
    shape: publicProfile,
  },
  {
    fn: 'profile-get', app: 'types/api.ts OwnProfile (Profile tab)', opts: () => ({ auth: member() }),
    shape: obj({
      player: obj({
        id: str, firstName: str, lastName: str, email: opt(str), phone: opt(str), usacId: opt(str), role: opt(str),
        battingStyle: opt(str), bowlingStyle: opt(str), cricclubsUrl: opt(str), cricclubsId: opt(str),
        emergencyContactName: opt(str), emergencyContactNumber: opt(str), jobCompany: opt(str), jobTitle: opt(str),
        photoUpdatedAt: opt(str), privacy: opt(obj({ showPhone: opt(bool), showCompany: opt(bool) })),
      }),
      publicProfile,
    }),
  },

  // ---- Admin mode (lib/admin.ts, lib/admin/*.ts) ----
  {
    fn: 'seasons-list', app: 'lib/admin.ts AdminSeason', opts: () => ({ auth: admin() }),
    shape: arr(obj({ id: str, name: str, startDate: str, endDate: str, isActive: bool, teams: arr(obj({ teamName: str, division: str })) })),
  },
  {
    fn: 'fixtures-list', app: 'lib/admin.ts AdminFixture', opts: () => ({ auth: admin(), query: { seasonId: SEASON } }),
    shape: arr(obj({
      id: str, seasonId: str, gameNumber: str, date: str, time: str, team: str, opponent: str, venue: str,
      division: str, isHomeTeam: bool, result: opt(matchResult), playerOfMatch: opt(str), paidUmpireFee: opt(bool),
      umpireFeePaidBy: opt(str), umpireFeeAmount: opt(num), youtubeVideoUrl: opt(str), scoringAppUrl: opt(str),
      groundAddress: opt(str), availabilityOpen: opt(bool),
    })),
  },
  {
    fn: 'availability-list', app: 'lib/admin.ts AvailabilitySummary', opts: () => ({ auth: admin(), query: { seasonId: SEASON } }),
    shape: arr(obj({ fixtureId: str, totalPlayers: num, availableCount: num, selectedCount: num, availabilityRate: num })),
  },
  {
    fn: 'availability-get', app: 'lib/admin.ts AvailabilityRecord', opts: () => ({ auth: admin(), query: { fixtureId: 'past' } }),
    shape: obj({
      id: str, fixtureId: str, seasonId: str,
      playerAvailability: arr(obj({
        playerId: str, playerName: str, wasAvailable: bool, wasSelected: bool, duties: opt(arr0(str)),
        submittedBy: opt(lit('member', 'admin')),
      })),
    }),
  },
  {
    fn: 'availability-create', app: 'lib/admin.ts useAvailabilityRecord (get-or-create)',
    opts: () => ({ method: 'POST', auth: admin(), body: { fixtureId: 'next', seasonId: SEASON } }),
    shape: obj({ data: obj({ id: str, fixtureId: str, seasonId: str, playerAvailability: arr0(obj({ playerId: str, playerName: str, wasAvailable: bool, wasSelected: bool })) }) }),
  },
  {
    fn: 'core-roster-list', app: 'lib/admin.ts RosterEntry',
    opts: () => ({ auth: admin(), query: { seasonId: SEASON, teamName: 'Tigers' } }),
    shape: arr(obj({ playerId: str, teamName: str, isCore: opt(bool), isCaptain: opt(bool), isViceCaptain: opt(bool) })),
  },
  {
    fn: 'availability-duty-history', app: 'lib/admin.ts DutyHistory',
    opts: () => ({ auth: admin(), query: { seasonId: SEASON, fixtureId: 'next' } }),
    shape: obj({ players: rec(obj({ counts: rec(num), last: rec(str) })) }),
  },
  {
    fn: 'push-subscriber-count', app: 'lib/admin.ts SubscriberCount', opts: () => ({ auth: admin() }),
    shape: obj({ count: num, app: opt(num), web: opt(num), byPlayer: opt(rec(obj({ web: num, app: num }))) }),
  },
  {
    fn: 'players-list', app: 'lib/admin/players.ts AdminPlayer', opts: () => ({ auth: admin(), query: { status: 'active' } }),
    shape: arr(obj({
      id: str, firstName: str, lastName: str, email: opt(str), phone: opt(str), usacId: opt(str), cricclubsId: opt(str),
      isActive: bool, emergencyContactName: opt(str), emergencyContactNumber: opt(str),
    })),
  },
  {
    // No status filter: every player, inactive included (umpire fee "Paid By" search)
    fn: 'players-list', app: 'app/admin/fixture/[id].tsx useAllPlayers (lib/admin/players.ts)', opts: () => ({ auth: admin() }),
    shape: arr(obj({ id: str, firstName: str, lastName: str, usacId: opt(str), isActive: bool, registrationStatus: opt(str) })),
  },
  {
    fn: 'practice-admin-list', app: 'lib/admin/practice.ts AdminPractice', opts: () => ({ auth: admin() }),
    pick: (b) => b.practices ?? b.data ?? b,
    shape: arr(adminPractice),
  },
  {
    fn: 'practice-get', app: 'lib/admin/practice.ts AdminPractice',
    opts: () => ({ auth: admin(), query: { practiceId: replies.get('practiceId') as string } }),
    pick: (b) => b.data ?? b.practice ?? b,
    shape: adminPractice,
  },
  {
    fn: 'practice-settings', app: 'lib/admin/practice.ts PracticeSettings', opts: () => ({ auth: admin() }),
    shape: obj({
      data: obj({
        wednesdayNets: lit('single', 'split'), singleSession: timeRange, slots: arr(timeRange), slotCapacity: num,
        fridayField: bool, updatedAt: opt(str), updatedBy: opt(str),
      }),
      saved: bool,
    }),
  },
  {
    fn: 'overlay-match-get', app: 'lib/admin/stream.ts OverlayMatches', opts: () => ({ auth: admin() }),
    pick: (b) => b.teams,
    shape: rec(obj({ matchId: nul(str), updatedAt: nul(str) })),
  },
  {
    fn: 'notification-groups-list', app: 'lib/admin/notify.ts NotificationGroupsData', opts: () => ({ auth: admin() }),
    shape: obj({
      roleGroups: arr(obj({
        id: str, kind: lit('role'), category: lit('leadership', 'team', 'role'), rule: obj({ type: str }),
        name: str, description: str, playerIds: arr0(str), defaultMessage: opt(notificationTemplate),
      })),
      customGroups: arr0(obj({ id: str, kind: lit('custom'), name: str, playerIds: arr0(str) })),
      groups: arr(obj({ id: str, kind: lit('role', 'custom'), name: str, playerIds: arr0(str) })),
      quickFills: arr(obj({ id: str, label: str, category: lit('leadership', 'team', 'role'), playerIds: arr0(str) })),
      activeSeasonName: nul(str),
    }),
  },
  {
    fn: 'statistics-all', app: 'lib/admin/statistics.ts AllStats', opts: () => ({ auth: admin(), query: { seasonId: SEASON } }),
    shape: obj({
      seasonId: str, seasonName: str, calculatedAt: opt(str),
      basicStats: obj({
        playerStats: arr(obj({ playerId: str, playerName: str, teams: arr0(str), clubStats: rateStats })),
        summary: opt(obj({ totalFixtures: opt(num) })),
      }),
      plainStats: opt(obj({
        playerStats: arr0(obj({
          playerId: str, playerName: str, teams: opt(arr0(str)), activityStats: opt(activity),
          teamActivityStats: opt(rec(activity)),
        })),
      })),
      advancedStatus: opt(str),
    }),
  },
  {
    fn: 'statistics-team-get', app: 'lib/admin/statistics.ts TeamStats',
    opts: () => ({ auth: admin(), query: { seasonId: SEASON, teamName: 'Tigers' } }),
    shape: obj({ totalFixtures: opt(num), playerStats: arr(obj({ playerId: str, playerName: str, stats: rateStats })) }),
  },
  {
    fn: 'statistics-career-bulk', app: 'lib/admin/statistics.ts CareerBulk', opts: () => ({ auth: admin(), query: { includeInactive: 'false' } }),
    shape: obj({
      playerStats: arr(obj({
        playerId: str, playerName: str, teams: arr0(str),
        careerStats: obj({
          totalFixtures: num, totalGamesPlayed: num, careerAvailabilityRate: num, careerSelectionRate: num,
          activity: opt(activity),
        }),
      })),
    }),
  },
];

describe('replies the native app reads', () => {
  for (const c of contracts) {
    it(`${c.fn} matches ${c.app}`, async () => {
      const body = await get(c.fn, c.opts?.() ?? {});
      const errors = check(c.pick ? c.pick(body) : body, c.shape);
      expect(errors, `${c.fn} no longer matches what the app reads (${c.app}):\n  ${errors.join('\n  ')}`).toEqual([]);
    });
  }
});

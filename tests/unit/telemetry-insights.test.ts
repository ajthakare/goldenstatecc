/**
 * Unit Tests: /admin/insights (src/telemetry/server/insights.ts, insights-get),
 * the analytics retention (pruneAnalytics) and the merge-safe rollup.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { TelemetryEvent } from '../../src/telemetry/envelope';
import {
  pruneAnalytics, rollupDay, summarize, parseNdjson, RAW_KEEP_DAYS, DETAIL_KEEP_DAYS, type RollupStore,
} from '../../src/telemetry/server/rollup';
import { buildInsights } from '../../src/telemetry/server/insights';
import { clubDay } from '../../src/telemetry/server/config';

class FakeStore implements RollupStore {
  data = new Map<string, string>();
  async list({ prefix }: { prefix: string }) {
    return { blobs: [...this.data.keys()].filter((k) => k.startsWith(prefix)).sort().map((key) => ({ key })) };
  }
  async get(key: string) { return this.data.has(key) ? this.data.get(key)! : null; }
  async set(key: string, value: string) { this.data.set(key, value); }
  async delete(key: string) { this.data.delete(key); }
  async getWithMetadata() { return null; }
}

const ev = (over: Partial<TelemetryEvent>): TelemetryEvent => ({
  v: 1, id: Math.random().toString(36).slice(2), ts: '2026-12-20T18:00:00.000Z', receivedAt: '2026-12-20T18:00:00.000Z',
  stream: 'audit', event: 'players.player.updated', outcome: 'ok', actor: { id: 'p1', role: 'admin' },
  client: { channel: 'web', form: 'desktop', os: 'mac' }, ...over,
});
const view = (over: Partial<TelemetryEvent>) => ev({ stream: 'analytics', event: 'page.viewed', outcome: undefined, page: '/feed', ...over });
const put = (store: FakeStore, day: string, name: string, events: TelemetryEvent[]) =>
  store.data.set(`raw/${day}/${name}.ndjson`, events.map((e) => JSON.stringify(e)).join('\n') + '\n');

describe('daily totals for insights', () => {
  it('counts views per device and time on page', () => {
    const s = summarize('2026-12-20', 'analytics', [
      view({ client: { channel: 'ios', form: 'mobile', os: 'ios', appVersion: '1.0.0' } }),
      view({ page: '/fixtures' }),
      ev({ stream: 'analytics', event: 'page.left', outcome: undefined, page: '/feed', props: { visibleMs: 4000 } }),
      ev({ stream: 'analytics', event: 'page.left', outcome: undefined, page: '/feed', props: { visibleMs: 2000 } }),
    ]);
    expect(s.viewsByChannel).toEqual({ ios: 1, web: 1 });
    expect(s.msByPage).toEqual({ '/feed': 6000 });
  });

  it('counts problems per function', () => {
    const s = summarize('2026-12-20', 'audit', [
      ev({ outcome: 'denied', fn: 'seasons-update' }), ev({ outcome: 'error', event: 'api.request.failed' }), ev({}),
    ]);
    expect(s.problemsByFn).toEqual({ 'seasons-update': 1, 'api.request.failed': 1 });
  });
});

describe('buildInsights', () => {
  const members = [{ id: 'p1', name: 'Asha Rao' }, { id: 'p2', name: 'Ben Ode' }, { id: 'p3', name: 'Cy Never' }];
  const day1 = summarize('2026-12-19', 'analytics', [
    view({ id: 'a', ts: '2026-12-19T18:00:00Z', actor: { id: 'p1', role: 'member' } }),
    view({ id: 'b', ts: '2026-12-19T18:01:00Z', actor: null, anonId: 'v1', page: '/players/[id]', client: { channel: 'android', form: 'mobile', os: 'android' } }),
    ev({ stream: 'analytics', event: 'ui.clicked', outcome: undefined, props: { control: 'fixtures.view.grid' } }),
  ]);
  const audit = [
    ev({ ts: '2026-12-20T18:00:00Z', event: 'availability.vote.submitted', actor: { id: 'p2', role: 'member' } }),
    ev({ ts: '2026-12-20T19:00:00Z', event: 'availability.vote.submitted', actor: { id: 'p2', role: 'member' } }),
    ev({ ts: '2026-12-20T19:30:00Z', event: 'practice.response.submitted', actor: { id: 'p1', role: 'member' } }),
    ev({ ts: '2026-12-20T20:00:00Z', event: 'auth.login.succeeded', actor: { id: 'p1', role: 'member' } }),
    ev({ ts: '2026-12-20T21:00:00Z', event: 'seasons.season.updated', outcome: 'denied', fn: 'seasons-update', actor: { id: 'p2', role: 'member' } }),
  ];
  const r = buildInsights({
    days: ['2026-12-19', '2026-12-20'], analytics: [day1], audit, lastSeen: { p3: '2026-10-01T00:00:00Z' }, members,
    analyticsSince: '2026-12-19', auditSince: '2026-02-05', now: new Date('2026-12-21T00:00:00Z'),
  });

  it('adds up views, people, changes and problems', () => {
    expect(r.totals).toMatchObject({ views: 2, people: 2, membersActive: 2, members: 3, visitorDays: 1, changes: 3, profileViews: 1, problems: 1, problemRate: 20 });
    expect(r.series).toEqual([
      { day: '2026-12-19', views: 2, people: 1, visitors: 1, changes: 0, problems: 0 },
      { day: '2026-12-20', views: 0, people: 2, visitors: 0, changes: 3, problems: 1 },
    ]);
    expect(r.channels).toEqual([{ channel: 'android', views: 1 }, { channel: 'web', views: 1 }]);
    expect(r.problems).toEqual([{ fn: 'seasons-update', count: 1, last: '2026-12-20T21:00:00Z' }]);
  });

  it('lists every tracked button, unused ones too', () => {
    expect(r.features[0]).toEqual({ control: 'fixtures.view.grid', clicks: 1 });
    expect(r.features.filter((f) => f.clicks === 0).length).toBe(r.features.length - 1);
  });

  it('works out who answered, as a share of members', () => {
    expect(r.responses).toEqual([
      { event: 'availability.vote.submitted', label: 'Game availability votes', count: 2, people: 1, rate: 33 },
      { event: 'practice.response.submitted', label: 'Practice replies', count: 1, people: 1, rate: 33 },
    ]);
  });

  it('shows each member last seen, newest first, and how recent', () => {
    expect(r.members.map((m) => [m.id, m.lastSeen, m.views, m.changes])).toEqual([
      ['p2', '2026-12-20T21:00:00Z', 0, 2],
      ['p1', '2026-12-20T20:00:00Z', 1, 1],
      ['p3', '2026-10-01T00:00:00Z', 0, 0],
    ]);
    expect(r.recency).toEqual({ week: 2, month: 0, older: 1, never: 0 });
  });
});

describe('analytics retention', () => {
  const now = new Date('2027-06-30T12:00:00Z');
  const ago = (n: number) => clubDay(new Date(now.getTime() - n * 86_400_000));

  it('deletes old raw blobs only once the day has its daily file, and old visit details after about 13 months', async () => {
    const store = new FakeStore();
    const old = ago(RAW_KEEP_DAYS + 2), oldNoDaily = ago(RAW_KEEP_DAYS + 3), recent = ago(RAW_KEEP_DAYS - 5), ancient = ago(DETAIL_KEEP_DAYS + 1);
    for (const day of [old, oldNoDaily, recent]) put(store, day, '1', [view({})]);
    store.data.set(`daily/${old}.ndjson`, '{}\n');
    store.data.set(`daily/${recent}.ndjson`, '{}\n');
    store.data.set(`daily/${ancient}.ndjson`, '{}\n');
    store.data.set(`daily/${ancient}.summary.json`, '{}');

    expect(await pruneAnalytics(store, now)).toEqual({ raw: 1, detail: 1 });
    expect(store.data.has(`raw/${old}/1.ndjson`)).toBe(false);
    expect(store.data.has(`raw/${oldNoDaily}/1.ndjson`)).toBe(true);
    expect(store.data.has(`raw/${recent}/1.ndjson`)).toBe(true);
    expect(store.data.has(`daily/${ancient}.ndjson`)).toBe(false);
    // Totals stay
    expect(store.data.has(`daily/${ancient}.summary.json`)).toBe(true);
  });

  it('stops at the delete limit', async () => {
    const store = new FakeStore();
    const day = ago(RAW_KEEP_DAYS + 1);
    for (let i = 0; i < 5; i++) put(store, day, String(i), [view({})]);
    store.data.set(`daily/${day}.ndjson`, '{}\n');
    expect(await pruneAnalytics(store, now, 3)).toEqual({ raw: 3, detail: 0 });
  });

  it('running a day again after its raw blobs are gone keeps its events', async () => {
    const store = new FakeStore();
    put(store, '2026-12-20', '1', [view({ id: 'kept' })]);
    await rollupDay(store, 'analytics', '2026-12-20');
    store.data.delete('raw/2026-12-20/1.ndjson');
    put(store, '2026-12-20', 'late', [view({ id: 'late', ts: '2026-12-20T19:00:00.000Z' })]);
    const s = await rollupDay(store, 'analytics', '2026-12-20');
    expect(s.events).toBe(2);
    expect(parseNdjson(store.data.get('daily/2026-12-20.ndjson')).map((e) => e.id).sort()).toEqual(['kept', 'late']);
  });
});

// ── insights-get ────────────────────────────────────────────────────────────
const stores = vi.hoisted(() => new Map<string, any>());
vi.mock('@netlify/blobs', () => ({ getStore: ({ name }: { name: string }) => stores.get(name) }));

describe('insights-get', async () => {
  const { createSession } = await import('../../src/middleware/auth');
  const { handler, lastDays } = await import('../../netlify/functions/insights-get');
  const { _resetAdminAuthCache } = await import('../../netlify/functions/_admin-auth');

  beforeEach(() => {
    _resetAdminAuthCache();
    const players = [
      { id: 'sa', firstName: 'Sam', lastName: 'Super', role_auth: 'super_admin', registrationStatus: 'approved', isActive: true, passwordHash: 'x', email: 'sa@example.com', phone: '+1 4085551234' },
      { id: 'ad', firstName: 'Ada', lastName: 'Admin', role_auth: 'admin', registrationStatus: 'approved', isActive: true, passwordHash: 'x' },
      { id: 'gone', firstName: 'Old', lastName: 'Player', role_auth: 'member', isActive: false, passwordHash: 'x' },
    ];
    const playersStore = { get: async () => players, getWithMetadata: async () => ({ data: players, etag: 'e' }), list: async () => ({ blobs: [] }) };
    stores.set('players', playersStore);
    stores.set('player-profiles', playersStore);
    const analytics = new FakeStore();
    const today = clubDay(new Date());
    put(analytics, today, '1', [view({ ts: new Date().toISOString(), actor: { id: 'ad', role: 'admin' } })]);
    stores.set('analytics', analytics);
    stores.set('audit-trail', new FakeStore());
  });

  const call = (userId: string, role: 'super_admin' | 'admin', query: Record<string, string> = {}) =>
    handler({
      httpMethod: 'GET',
      headers: { cookie: `bengals_admin_session=${createSession(userId, `${userId}@example.com`, role)}`, host: 'goldenstatecc.org' },
      queryStringParameters: query,
    } as any, {} as any) as Promise<any>;

  it('is for super admins only', async () => {
    expect((await handler({ httpMethod: 'GET', headers: {} } as any, {} as any) as any).statusCode).toBe(401);
    expect((await call('ad', 'admin')).statusCode).toBe(403);
    expect((await call('ad', 'super_admin')).statusCode).toBe(403);
  });

  it("reads today's raw visits and lists active members by name only", async () => {
    const res = await call('sa', 'super_admin', { days: '7' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.totals.views).toBe(1);
    expect(body.members.map((m: { name: string }) => m.name).sort()).toEqual(['Ada Admin', 'Sam Super']);
    expect(res.body).not.toContain('sa@example.com');
    expect(res.body).not.toContain('4085551234');
  });

  it('refuses bad periods', async () => {
    expect((await call('sa', 'super_admin', { days: '0' })).statusCode).toBe(400);
    expect((await call('sa', 'super_admin', { days: '400' })).statusCode).toBe(400);
    expect(lastDays(3, new Date('2026-12-20T20:00:00Z'))).toEqual(['2026-12-18', '2026-12-19', '2026-12-20']);
  });
});

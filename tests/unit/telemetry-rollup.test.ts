/**
 * Unit Tests: nightly telemetry rollup (src/telemetry/server/rollup.ts,
 * schedule-telemetry-rollup) and the /admin/activity function (activity-list).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { TelemetryEvent } from '../../src/telemetry/envelope';
import {
  daysToRollUp, mergeMonth, parseNdjson, readDay, rollupDay, summarize, type RollupStore,
} from '../../src/telemetry/server/rollup';

class FakeStore implements RollupStore {
  data = new Map<string, string>();
  gets = 0;
  async list({ prefix }: { prefix: string }) {
    return { blobs: [...this.data.keys()].filter((k) => k.startsWith(prefix)).sort().map((key) => ({ key })) };
  }
  async get(key: string) { this.gets++; return this.data.has(key) ? this.data.get(key)! : null; }
  async set(key: string, value: string) { this.data.set(key, value); }
  async getWithMetadata() { return null; }
}

const ev = (over: Partial<TelemetryEvent>): TelemetryEvent => ({
  v: 1, id: Math.random().toString(36).slice(2), ts: '2026-12-20T18:00:00.000Z', receivedAt: '2026-12-20T18:00:00.000Z',
  stream: 'audit', event: 'players.player.updated', outcome: 'ok', actor: { id: 'p1', role: 'admin' },
  client: { channel: 'web', form: 'desktop', os: 'mac' }, ...over,
});
const put = (store: FakeStore, day: string, name: string, events: TelemetryEvent[]) =>
  store.data.set(`raw/${day}/${name}.ndjson`, events.map((e) => JSON.stringify(e)).join('\n') + '\n');

describe('rollup', () => {
  it('builds a daily file oldest first, drops duplicate ids and broken lines', async () => {
    const store = new FakeStore();
    const a = ev({ id: 'a', ts: '2026-12-20T20:00:00.000Z' });
    const b = ev({ id: 'b', ts: '2026-12-20T17:00:00.000Z', event: 'auth.login.failed', outcome: 'denied', actor: null });
    put(store, '2026-12-20', '1', [a, b]);
    put(store, '2026-12-20', '2', [a]);
    store.data.set('raw/2026-12-20/3.ndjson', 'not json\n');
    put(store, '2026-12-21', '1', [ev({ id: 'other-day' })]);

    const summary = await rollupDay(store, 'audit', '2026-12-20');
    expect(parseNdjson(store.data.get('daily/2026-12-20.ndjson')).map((e) => e.id)).toEqual(['b', 'a']);
    expect(summary).toMatchObject({
      day: '2026-12-20', events: 2, members: 1,
      byEvent: { 'players.player.updated': 1, 'auth.login.failed': 1 },
      byOutcome: { ok: 1, denied: 1 }, byActor: { p1: 1 }, lastSeen: { p1: '2026-12-20T20:00:00.000Z' },
    });
    expect(JSON.parse(store.data.get('daily/2026-12-20.summary.json')!).events).toBe(2);
    expect(JSON.parse(store.data.get('monthly/2026-12.json')!)).toMatchObject({ month: '2026-12', days: ['2026-12-20'], events: 2 });
    // Raw blobs are never removed
    expect(store.data.has('raw/2026-12-20/1.ndjson')).toBe(true);
  });

  it('counts page views, clicks, members and visitors for analytics', () => {
    const s = summarize('2026-12-20', 'analytics', [
      ev({ stream: 'analytics', event: 'page.viewed', page: '/feed', outcome: undefined }),
      ev({ stream: 'analytics', event: 'page.viewed', page: '/feed', actor: null, anonId: 'v1', outcome: undefined }),
      ev({ stream: 'analytics', event: 'page.viewed', page: '/fixtures', actor: null, anonId: 'v2', outcome: undefined }),
      ev({ stream: 'analytics', event: 'ui.clicked', props: { control: 'fixtures.view.grid' }, outcome: undefined }),
    ]);
    expect(s).toMatchObject({ pageViews: { '/feed': 2, '/fixtures': 1 }, clicks: { 'fixtures.view.grid': 1 }, members: 1, visitors: 2, byOutcome: {} });
  });

  it('adds days up into the month and is the same when run again', async () => {
    const store = new FakeStore();
    put(store, '2026-12-20', '1', [ev({ actor: { id: 'p1', role: 'admin' } })]);
    put(store, '2026-12-21', '1', [ev({ ts: '2026-12-21T18:00:00.000Z', actor: { id: 'p2', role: 'member' } }), ev({ ts: '2026-12-21T19:00:00.000Z' })]);
    await rollupDay(store, 'audit', '2026-12-20');
    await rollupDay(store, 'audit', '2026-12-21');
    const first = store.data.get('monthly/2026-12.json');
    await rollupDay(store, 'audit', '2026-12-21');
    const month = JSON.parse(store.data.get('monthly/2026-12.json')!);
    expect(month).toMatchObject({ events: 3, members: 2, byActor: { p1: 2, p2: 1 }, days: ['2026-12-20', '2026-12-21'] });
    expect({ ...month, builtAt: 0 }).toEqual({ ...JSON.parse(first!), builtAt: 0 });
  });

  it('merges lastSeen to the latest time', () => {
    const m = mergeMonth('2026-12', 'audit', [
      summarize('2026-12-01', 'audit', [ev({ ts: '2026-12-01T10:00:00.000Z' })]),
      summarize('2026-12-02', 'audit', [ev({ ts: '2026-12-02T10:00:00.000Z' })]),
    ]);
    expect(m.lastSeen).toEqual({ p1: '2026-12-02T10:00:00.000Z' });
  });

  it('rolls up yesterday, plus missed days with raw events, never today', async () => {
    const store = new FakeStore();
    const now = new Date('2026-12-22T10:00:00Z'); // 2 AM Pacific, 22 Dec
    put(store, '2026-12-22', '1', [ev({})]); // today
    put(store, '2026-12-19', '1', [ev({})]); // missed
    put(store, '2026-12-18', '1', [ev({})]);
    store.data.set('daily/2026-12-18.summary.json', '{}'); // already done
    expect(await daysToRollUp(store, now)).toEqual(['2026-12-19', '2026-12-21']);
  });

  it('reads the daily file when there is one, the raw blobs otherwise', async () => {
    const store = new FakeStore();
    put(store, '2026-12-20', '1', [ev({ id: 'raw-only' })]);
    expect((await readDay(store, '2026-12-20')).map((e) => e.id)).toEqual(['raw-only']);
    await rollupDay(store, 'audit', '2026-12-20');
    store.gets = 0;
    expect((await readDay(store, '2026-12-20')).map((e) => e.id)).toEqual(['raw-only']);
    expect(store.gets).toBe(1);
  });

  it('the scheduled job does both stores, and one failing store does not stop the other', async () => {
    const { runRollup } = await import('../../netlify/functions/schedule-telemetry-rollup');
    const audit = new FakeStore();
    put(audit, '2026-12-21', '1', [ev({})]);
    const broken = new FakeStore();
    broken.list = async () => { throw new Error('blobs down'); };
    const done = await runRollup((name) => (name === 'audit-trail' ? audit : broken), new Date('2026-12-22T10:00:00Z'));
    expect(done).toEqual(['audit 2026-12-21: 1 events, 1 members']);
    expect(audit.data.has('daily/2026-12-21.summary.json')).toBe(true);
  });
});

// ── activity-list ───────────────────────────────────────────────────────────
const stores = vi.hoisted(() => new Map<string, any>());
vi.mock('@netlify/blobs', () => ({ getStore: ({ name }: { name: string }) => stores.get(name) }));

describe('activity-list', async () => {
  const { createSession } = await import('../../src/middleware/auth');
  const { handler, dayRange, MAX_DAYS } = await import('../../netlify/functions/activity-list');
  const { _resetAdminAuthCache } = await import('../../netlify/functions/_admin-auth');

  let audit: FakeStore;
  beforeEach(() => {
    _resetAdminAuthCache();
    audit = new FakeStore();
    const players = [
      { id: 'sa', firstName: 'Sam', lastName: 'Super', role_auth: 'super_admin', registrationStatus: 'approved', email: 'sa@example.com', phone: '+1 4085551234' },
      { id: 'ad', firstName: 'Ada', lastName: 'Admin', role_auth: 'admin', registrationStatus: 'approved' },
      { id: 'p1', firstName: 'Asha', lastName: 'Rao', role_auth: 'member', registrationStatus: 'approved' },
    ];
    const playersStore = {
      get: async () => players,
      getWithMetadata: async () => ({ data: players, etag: 'e' }),
      list: async () => ({ blobs: [] }),
    };
    stores.set('players', playersStore);
    stores.set('player-profiles', playersStore);
    stores.set('audit-trail', audit);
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
    // A token that still says super_admin for someone now an admin is refused too
    expect((await call('ad', 'super_admin')).statusCode).toBe(403);
  });

  it('returns the days asked for, newest first, with names but no contact details', async () => {
    put(audit, '2026-11-20', '1', [ev({ id: 'x', ts: '2026-11-20T17:00:00.000Z', actor: { id: 'p1', role: 'member' } })]);
    put(audit, '2026-11-21', '1', [ev({ id: 'y', ts: '2026-11-21T17:00:00.000Z', actor: { id: 'sa', role: 'super_admin' }, target: { type: 'player', id: 'p1' } })]);
    put(audit, '2026-11-25', '1', [ev({ id: 'outside' })]);
    const res = await call('sa', 'super_admin', { from: '2026-11-20', to: '2026-11-21' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.events.map((e: TelemetryEvent) => e.id)).toEqual(['y', 'x']);
    expect(body.players).toEqual({ p1: 'Asha Rao', sa: 'Sam Super' });
    expect(res.body).not.toContain('4085551234');
    expect(res.body).not.toContain('sa@example.com');
  });

  it('refuses bad or too long ranges', async () => {
    expect((await call('sa', 'super_admin', { from: '2026-12-21', to: '2026-12-20' })).statusCode).toBe(400);
    expect((await call('sa', 'super_admin', { from: 'yesterday', to: '2026-12-20' })).statusCode).toBe(400);
    expect(dayRange('2026-01-01', '2026-03-01')).toBe(`At most ${MAX_DAYS} days at a time`);
    expect(dayRange('2026-02-27', '2026-03-02')).toEqual(['2026-02-27', '2026-02-28', '2026-03-01', '2026-03-02']);
  });
});

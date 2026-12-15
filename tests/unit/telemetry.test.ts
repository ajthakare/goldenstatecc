/**
 * Unit Tests: telemetry (src/telemetry) — the tracking plan, client detection,
 * and the ingest endpoint's rule that nothing from the client is trusted as is.
 */

import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { readdirSync, readFileSync, statSync, existsSync } from 'fs';
import { join } from 'path';
import { createSession } from '../../src/middleware/auth';
import { CLIENT_EVENTS, ROUTE_TARGETS, TRACKED_CONTROLS } from '../../src/telemetry/catalog';
import { clientInfo, isBot, isSameSite, parseClientHeader } from '../../src/telemetry/server/client-info';
import { clubDay, keepBatch, telemetryEnabled } from '../../src/telemetry/server/config';
import { buildEvents, parseBatch, MAX_EVENTS_PER_BATCH } from '../../src/telemetry/server/ingest';
import { rawKey, toNdjson, type TelemetrySink } from '../../src/telemetry/server/sink';
import type { ClientBatch, Stream, TelemetryEvent } from '../../src/telemetry/envelope';
import { ingest } from '../../netlify/functions/telemetry-ingest';

const ROOT = join(__dirname, '../..');
const NOW = new Date('2026-12-14T20:00:00Z');
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1';
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

function files(dir: string, ext: RegExp): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path, ext) : ext.test(name) ? [path] : [];
  });
}

const batch = (events: ClientBatch['events'], extra: Partial<ClientBatch> = {}): ClientBatch => ({
  v: 1,
  sentAt: NOW.getTime(),
  sessionId: 'sess123456',
  anonId: 'anon123456',
  channel: 'web',
  events,
  ...extra,
});
const ctx = (session: { userId: string; role: string } | null = null) => ({
  session,
  client: clientInfo({ 'user-agent': IPHONE }, 'web'),
  now: NOW,
  newId: () => 'evt-fixed-id',
});

describe('tracking plan', () => {
  it('every data-track in the site is a listed control, and every listed control is used', () => {
    const used = new Set<string>();
    for (const file of files(join(ROOT, 'src'), /\.(astro|ts)$/).filter((f) => !f.includes('/src/telemetry/'))) {
      for (const m of readFileSync(file, 'utf8').matchAll(/data-track="([^"]+)"/g)) used.add(m[1]);
    }
    for (const control of used) expect(TRACKED_CONTROLS, control).toContain(control);
    for (const control of TRACKED_CONTROLS) expect([...used], control).toContain(control);
  });

  it('names events domain.object(.verb) in lower case, and controls page.control(.action)', () => {
    for (const name of Object.keys(CLIENT_EVENTS)) expect(name).toMatch(/^[a-z]+(\.[a-z-]+){1,2}$/);
    for (const c of TRACKED_CONTROLS) expect(c).toMatch(/^[a-z-]+(\.[a-z-]+){1,3}$/);
  });

  it('ROUTE_TARGETS only name pages that exist', () => {
    for (const route of Object.keys(ROUTE_TARGETS)) {
      expect(existsSync(join(ROOT, 'src/pages', `${route}.astro`)), route).toBe(true);
    }
  });

  it('both layouts start the tracker and pass the route pattern', () => {
    for (const layout of ['Layout.astro', 'AdminLayout.astro']) {
      const src = readFileSync(join(ROOT, 'src/layouts', layout), 'utf8');
      expect(src, layout).toContain('startTelemetry()');
      expect(src, layout).toContain('data-route={Astro.routePattern}');
    }
  });
});

describe('client detection', () => {
  it('reads the native app header', () => {
    expect(parseClientHeader('ios/1.4.2')).toEqual({ channel: 'ios', appVersion: '1.4.2' });
    expect(parseClientHeader('Android')).toEqual({ channel: 'android' });
    expect(parseClientHeader('windows/1')).toBeNull();
    expect(clientInfo({ 'X-GSCC-Client': 'android/2.0.0', 'user-agent': 'okhttp/4.12.0' })).toEqual({
      channel: 'android', form: 'mobile', os: 'android', appVersion: '2.0.0',
    });
  });

  it('trusts the browser only for browser channels', () => {
    expect(clientInfo({ 'user-agent': IPHONE }, 'pwa-player')).toEqual({ channel: 'pwa-player', form: 'mobile', os: 'ios' });
    expect(clientInfo({ 'user-agent': MAC }, 'ios').channel).toBe('web');
    expect(clientInfo({ 'user-agent': MAC }).form).toBe('desktop');
  });

  it('treats a Bearer request without the header as the native app', () => {
    expect(clientInfo({ authorization: 'Bearer x', 'user-agent': IPHONE }).channel).toBe('ios');
  });

  it('knows a request from a page on this site, on any of its hosts', () => {
    expect(isSameSite('https://goldenstatecc.org', 'https://goldenstatecc.org/.netlify/functions/telemetry-ingest')).toBe(true);
    expect(isSameSite('https://admin.goldenstatecc.org/admin/players', 'https://admin.goldenstatecc.org/.netlify/functions/x')).toBe(true);
    expect(isSameSite('https://evil.example', 'https://goldenstatecc.org/.netlify/functions/x')).toBe(false);
    expect(isSameSite(undefined, 'https://goldenstatecc.org/')).toBe(false);
    expect(isSameSite('null', 'https://goldenstatecc.org/')).toBe(false);
  });

  it('spots bots and link previews', () => {
    expect(isBot('Googlebot/2.1 (+http://www.google.com/bot.html)')).toBe(true);
    expect(isBot('WhatsApp/2.23.20.0')).toBe(true);
    expect(isBot('Mozilla/5.0 HeadlessChrome/120')).toBe(true);
    expect(isBot(undefined)).toBe(true);
    expect(isBot(IPHONE)).toBe(false);
  });
});

describe('config', () => {
  it('is off when switched off, and off under netlify dev unless asked for', () => {
    expect(telemetryEnabled({})).toBe(true);
    expect(telemetryEnabled({ TELEMETRY_ENABLED: 'false' })).toBe(false);
    expect(telemetryEnabled({ NETLIFY_DEV: 'true' })).toBe(false);
    expect(telemetryEnabled({ NETLIFY_DEV: 'true', TELEMETRY_DEV: 'true' })).toBe(true);
  });

  it('samples analytics but never audit', () => {
    const env = { TELEMETRY_SAMPLE: '0' };
    expect(keepBatch('analytics', () => 0.1, env)).toBe(false);
    expect(keepBatch('audit', () => 0.1, env)).toBe(true);
    expect(keepBatch('analytics', () => 0.99, {})).toBe(true);
  });

  it('files events under the Pacific day', () => {
    expect(clubDay(new Date('2026-12-15T05:00:00Z'))).toBe('2026-12-14');
    expect(rawKey(new Date('2026-12-15T05:00:00Z'), () => 0)).toBe('raw/2026-12-14/20261215T050000000Z-000000.ndjson');
  });
});

describe('ingest', () => {
  it('keeps listed events and properties, drops the rest', () => {
    const { events, dropped } = buildEvents(
      batch([
        { event: 'page.viewed', ts: NOW.getTime(), page: '/feed', props: { ref: 'instagram.com', email: 'x@y.z' } },
        { event: 'ui.clicked', ts: NOW.getTime(), page: '/fixtures', props: { control: 'fixtures.view.grid' } },
        { event: 'ui.clicked', ts: NOW.getTime(), props: { control: 'not.listed' } },
        { event: 'page.left', ts: NOW.getTime(), props: {} },
        { event: 'made.up', ts: NOW.getTime() },
      ]),
      ctx()
    );
    expect(dropped).toBe(3);
    expect(events.map((e) => e.event)).toEqual(['page.viewed', 'ui.clicked']);
    expect(events[0].props).toEqual({ ref: 'instagram.com' });
    expect(events[1].props).toEqual({ control: 'fixtures.view.grid' });
  });

  it('takes who it is from the session, and drops the visitor id for members', () => {
    const [member] = buildEvents(batch([{ event: 'page.viewed', ts: NOW.getTime() }]), ctx({ userId: 'p1', role: 'member' })).events;
    expect(member.actor).toEqual({ id: 'p1', role: 'member' });
    expect(member.anonId).toBeUndefined();
    const [visitor] = buildEvents(batch([{ event: 'page.viewed', ts: NOW.getTime() }]), ctx()).events;
    expect(visitor.actor).toBeNull();
    expect(visitor.anonId).toBe('anon123456');
  });

  it('keeps the id only for pages in ROUTE_TARGETS', () => {
    const { events } = buildEvents(
      batch([
        { event: 'page.viewed', ts: NOW.getTime(), page: '/players/[id]', params: { id: 'player-uuid-1' } },
        { event: 'page.viewed', ts: NOW.getTime(), page: '/overlay/[team]', params: { team: 'tigers' } },
        { event: 'page.viewed', ts: NOW.getTime(), page: '/feed?token=secret' },
      ]),
      ctx()
    );
    expect(events[0].target).toEqual({ type: 'player', id: 'player-uuid-1' });
    expect(events[1].target).toBeUndefined();
    expect(events[2].page).toBeUndefined();
  });

  it('corrects for the device clock and keeps times within the last day', () => {
    const ahead = 10 * 60 * 1000; // device clock 10 minutes fast
    const { events } = buildEvents(
      batch(
        [
          { event: 'page.viewed', ts: NOW.getTime() + ahead - 60_000 },
          { event: 'page.viewed', ts: 0 },
        ],
        { sentAt: NOW.getTime() + ahead }
      ),
      ctx()
    );
    expect(events[0].ts).toBe(new Date(NOW.getTime() - 60_000).toISOString());
    expect(events[1].ts).toBe(new Date(NOW.getTime() - 24 * 60 * 60 * 1000).toISOString());
  });

  it('refuses empty, oversized and malformed batches', () => {
    expect(parseBatch('')).toBeNull();
    expect(parseBatch('not json')).toBeNull();
    expect(parseBatch(JSON.stringify({ events: [] }))).toBeNull();
    const many = Array.from({ length: MAX_EVENTS_PER_BATCH + 1 }, () => ({ event: 'page.viewed', ts: 1 }));
    expect(parseBatch(JSON.stringify({ events: many }))).toBeNull();
    expect(parseBatch('x'.repeat(40_000))).toBeNull();
    // Under the cap in characters, over it in bytes
    const emoji = JSON.stringify({ events: [{ event: 'page.viewed', ts: 1, props: { ref: '😀'.repeat(5000) } }] });
    expect(emoji.length).toBeLessThan(16 * 1024);
    expect(parseBatch(emoji)).toBeNull();
  });

  it('writes NDJSON, one event per line', () => {
    const { events } = buildEvents(batch([{ event: 'page.viewed', ts: 1 }, { event: 'page.viewed', ts: 2 }]), ctx());
    expect(toNdjson(events).trim().split('\n').map((l) => JSON.parse(l).event)).toEqual(['page.viewed', 'page.viewed']);
  });
});

describe('telemetry-ingest endpoint', () => {
  const saved = { ...process.env };
  beforeEach(() => { delete process.env.TELEMETRY_ENABLED; });
  afterEach(() => { process.env = { ...saved }; });

  const sink = () => {
    const writes: { stream: Stream; events: TelemetryEvent[] }[] = [];
    const s: TelemetrySink = { write: async (stream, events) => { writes.push({ stream, events }); } };
    return { s, writes };
  };
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    new Request('https://goldenstatecc.org/.netlify/functions/telemetry-ingest', {
      method: 'POST',
      headers: { 'user-agent': IPHONE, origin: 'https://goldenstatecc.org', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });

  it('stores a signed-in member\'s page view with the session as the actor', async () => {
    delete process.env.NETLIFY_DEV;
    const { s, writes } = sink();
    const cookie = `bengals_admin_session=${createSession('p42', 'p42@example.com', 'member')}`;
    const res = await ingest(post(batch([{ event: 'page.viewed', ts: NOW.getTime(), page: '/feed' }]), { cookie }), s, NOW);
    expect(res.status).toBe(204);
    expect(writes).toHaveLength(1);
    expect(writes[0].stream).toBe('analytics');
    expect(writes[0].events[0]).toMatchObject({ event: 'page.viewed', page: '/feed', actor: { id: 'p42', role: 'member' } });
  });

  it('ignores bots, refuses GET and bad bodies, and records nothing when switched off', async () => {
    delete process.env.NETLIFY_DEV;
    const { s, writes } = sink();
    const good = batch([{ event: 'page.viewed', ts: NOW.getTime() }]);
    expect((await ingest(post(good, { 'user-agent': 'Googlebot/2.1' }), s, NOW)).status).toBe(204);
    expect((await ingest(new Request('https://x.test/', { method: 'GET' }), s, NOW)).status).toBe(405);
    expect((await ingest(post('nope'), s, NOW)).status).toBe(400);
    process.env.TELEMETRY_ENABLED = 'false';
    expect((await ingest(post(good), s, NOW)).status).toBe(204);
    expect(writes).toHaveLength(0);
  });

  it('only stores browser batches sent from a page on this site', async () => {
    delete process.env.NETLIFY_DEV;
    const { s, writes } = sink();
    const good = batch([{ event: 'page.viewed', ts: NOW.getTime() }]);
    expect((await ingest(post(good, { origin: 'https://evil.example' }), s, NOW)).status).toBe(204);
    const noOrigin = new Request('https://goldenstatecc.org/.netlify/functions/telemetry-ingest', {
      method: 'POST', headers: { 'user-agent': IPHONE }, body: JSON.stringify(good),
    });
    expect((await ingest(noOrigin, s, NOW)).status).toBe(204);
    expect(writes).toHaveLength(0);
    // A Referer on this site is enough when Origin is missing
    const withReferer = new Request('https://goldenstatecc.org/.netlify/functions/telemetry-ingest', {
      method: 'POST', headers: { 'user-agent': IPHONE, referer: 'https://goldenstatecc.org/feed' }, body: JSON.stringify(good),
    });
    await ingest(withReferer, s, NOW);
    expect(writes).toHaveLength(1);
  });

  it('lets the native app through without an Origin, but only with a well-formed client header', async () => {
    delete process.env.NETLIFY_DEV;
    const { s, writes } = sink();
    const good = batch([{ event: 'page.viewed', ts: NOW.getTime() }]);
    const app = (client: string, ua = 'okhttp/4.12.0') => new Request('https://goldenstatecc.org/.netlify/functions/telemetry-ingest', {
      method: 'POST', headers: { 'user-agent': ua, 'x-gscc-client': client }, body: JSON.stringify(good),
    });
    await ingest(app('android/2.0.0'), s, NOW);
    expect(writes).toHaveLength(1);
    expect(writes[0].events[0].client).toMatchObject({ channel: 'android', appVersion: '2.0.0' });
    // A made-up header no longer skips the bot and origin checks
    await ingest(app('anything', 'python-requests/2.31'), s, NOW);
    expect(writes).toHaveLength(1);
  });

  it('still answers 204 when storage fails', async () => {
    delete process.env.NETLIFY_DEV;
    const failing: TelemetrySink = { write: async () => { throw new Error('blobs down'); } };
    const res = await ingest(post(batch([{ event: 'page.viewed', ts: NOW.getTime() }])), failing, NOW);
    expect(res.status).toBe(204);
  });
});

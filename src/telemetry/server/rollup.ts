/**
 * Nightly rollup: raw event blobs → one daily file + daily totals → monthly totals.
 *
 * Layout in each telemetry store (`analytics`, `audit-trail`):
 *   raw/<day>/<time>-<random>.ndjson   written by the sink, never changed (source of truth)
 *   daily/<day>.ndjson                 every event of the day, oldest first, duplicates dropped
 *   daily/<day>.summary.json           totals for the day (DailySummary)
 *   monthly/<YYYY-MM>.json             the month's daily totals added up
 *
 * Everything outside raw/ is rebuilt from raw/ (plus the day's existing daily
 * file, since old raw blobs get removed), so running a day again just overwrites it.
 *
 * Retention (pruneAnalytics, run by the nightly job): analytics raw blobs (one per
 * page visit) go once the day is RAW_KEEP_DAYS old and has its daily file; the
 * daily file, with every visit, goes after DETAIL_KEEP_DAYS (about 13 months).
 * Daily and monthly totals stay. The audit trail is the club's record: all kept.
 */
import type { Stream, TelemetryEvent } from '../envelope';
import { clubDay } from './config';

/** The part of a Blobs store the rollup uses (a fake in tests) */
export interface RollupStore {
  list(options: { prefix: string }): Promise<{ blobs: { key: string }[] }>;
  get(key: string, options: { type: 'text' }): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
  delete?(key: string): Promise<unknown>;
}

export const RAW_KEEP_DAYS = 35;
export const DETAIL_KEEP_DAYS = 400;
/** Deletes per night at most, so the job stays short; the rest go the next nights */
export const PRUNE_MAX_DELETES = 1000;

export type Counts = Record<string, number>;

export interface DailySummary {
  day: string;
  stream: Stream;
  events: number;
  byEvent: Counts;
  byChannel: Counts;
  byOs: Counts;
  /** Audit: ok / error / denied / invalid */
  byOutcome: Counts;
  /** Events per signed-in player id */
  byActor: Counts;
  /** Last event time per signed-in player id */
  lastSeen: Record<string, string>;
  /** Analytics: page.viewed per route pattern */
  pageViews: Counts;
  /** Analytics: page.viewed per channel (website, web apps, iPhone / Android app) */
  viewsByChannel: Counts;
  /** Analytics: page.viewed per signed-in player id */
  viewsByActor: Counts;
  /** Analytics: time on page (page.left visibleMs) added up per route pattern */
  msByPage: Counts;
  /** Analytics: ui.clicked per control */
  clicks: Counts;
  /** Audit: events that didn't work (outcome not ok), per function (fn, or the event name) */
  problemsByFn: Counts;
  /** Different signed-in players, and different visitor ids (visitor ids change daily) */
  members: number;
  visitors: number;
  builtAt: string;
}

export interface MonthlySummary extends Omit<DailySummary, 'day' | 'members' | 'visitors'> {
  month: string;
  days: string[];
  /** Different signed-in players over the month */
  members: number;
  /** Visitor ids added up per day (one visitor on two days counts twice) */
  visitorDays: number;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const READ_CONCURRENCY = 25;

export const dailyKey = (day: string) => `daily/${day}.ndjson`;
export const summaryKey = (day: string) => `daily/${day}.summary.json`;
export const monthlyKey = (month: string) => `monthly/${month}.json`;

export function parseNdjson(text: string | null | undefined): TelemetryEvent[] {
  if (!text) return [];
  const events: TelemetryEvent[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      if (event && typeof event.event === 'string' && typeof event.ts === 'string') events.push(event);
    } catch {
      // A broken line never stops the rest of the day
    }
  }
  return events;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i]);
      }
    })
  );
  return results;
}

/** All raw events filed under a day, oldest first, each id once */
export async function readRawDay(store: RollupStore, day: string): Promise<TelemetryEvent[]> {
  const { blobs } = await store.list({ prefix: `raw/${day}/` });
  const texts = await mapLimit(blobs, READ_CONCURRENCY, (b) => store.get(b.key, { type: 'text' }));
  return sortAndDedupe(texts.flatMap(parseNdjson));
}

export function sortAndDedupe(events: TelemetryEvent[]): TelemetryEvent[] {
  const seen = new Set<string>();
  const unique = events.filter((e) => {
    if (!e.id) return true;
    if (seen.has(e.id)) return false;
    seen.add(e.id);
    return true;
  });
  return unique.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
}

const bump = (counts: Counts, key: string | undefined, by = 1) => {
  if (!key) return;
  counts[key] = (counts[key] || 0) + by;
};

export function summarize(day: string, stream: Stream, events: TelemetryEvent[], now = new Date()): DailySummary {
  const s: DailySummary = {
    day, stream, events: events.length,
    byEvent: {}, byChannel: {}, byOs: {}, byOutcome: {}, byActor: {}, lastSeen: {}, pageViews: {}, viewsByChannel: {}, viewsByActor: {}, msByPage: {}, clicks: {}, problemsByFn: {},
    members: 0, visitors: 0, builtAt: now.toISOString(),
  };
  const visitors = new Set<string>();
  for (const e of events) {
    bump(s.byEvent, e.event);
    bump(s.byChannel, e.client?.channel);
    bump(s.byOs, e.client?.os);
    bump(s.byOutcome, e.outcome);
    if (e.actor?.id) {
      bump(s.byActor, e.actor.id);
      if (!s.lastSeen[e.actor.id] || s.lastSeen[e.actor.id] < e.ts) s.lastSeen[e.actor.id] = e.ts;
    } else if (e.anonId) {
      visitors.add(e.anonId);
    }
    if (e.event === 'page.viewed') {
      bump(s.pageViews, e.page);
      if (e.page) bump(s.viewsByChannel, e.client?.channel);
      if (e.page && e.actor?.id) bump(s.viewsByActor, e.actor.id);
    }
    if (e.event === 'page.left' && typeof e.props?.visibleMs === 'number') bump(s.msByPage, e.page, Math.max(0, e.props.visibleMs));
    if (e.event === 'ui.clicked' && typeof e.props?.control === 'string') bump(s.clicks, e.props.control);
    if (e.outcome && e.outcome !== 'ok') bump(s.problemsByFn, e.fn || e.event);
  }
  s.members = Object.keys(s.byActor).length;
  s.visitors = visitors.size;
  return s;
}

export function mergeMonth(month: string, stream: Stream, days: DailySummary[], now = new Date()): MonthlySummary {
  const m: MonthlySummary = {
    month, stream, days: days.map((d) => d.day).sort(), events: 0,
    byEvent: {}, byChannel: {}, byOs: {}, byOutcome: {}, byActor: {}, lastSeen: {}, pageViews: {}, viewsByChannel: {}, viewsByActor: {}, msByPage: {}, clicks: {}, problemsByFn: {},
    members: 0, visitorDays: 0, builtAt: now.toISOString(),
  };
  const counted = ['byEvent', 'byChannel', 'byOs', 'byOutcome', 'byActor', 'pageViews', 'viewsByChannel', 'viewsByActor', 'msByPage', 'clicks', 'problemsByFn'] as const;
  for (const d of days) {
    m.events += d.events;
    m.visitorDays += d.visitors;
    for (const field of counted) for (const [k, v] of Object.entries(d[field] || {})) bump(m[field], k, v);
    for (const [id, ts] of Object.entries(d.lastSeen || {})) if (!m.lastSeen[id] || m.lastSeen[id] < ts) m.lastSeen[id] = ts;
  }
  m.members = Object.keys(m.byActor).length;
  return m;
}

/** Rebuild one day's daily file and totals, then its month. Returns the day's totals. */
export async function rollupDay(store: RollupStore, stream: Stream, day: string, now = new Date()): Promise<DailySummary> {
  if (!DAY.test(day)) throw new Error(`Not a day: ${day}`);
  // Merge the existing daily file: raw blobs older than RAW_KEEP_DAYS are gone
  const existing = parseNdjson(await store.get(dailyKey(day), { type: 'text' }));
  const events = sortAndDedupe([...existing, ...(await readRawDay(store, day))]);
  const summary = summarize(day, stream, events, now);
  await store.set(dailyKey(day), events.map((e) => JSON.stringify(e)).join('\n') + (events.length ? '\n' : ''));
  await store.set(summaryKey(day), JSON.stringify(summary));
  await rollupMonth(store, stream, day.slice(0, 7), now);
  return summary;
}

export async function rollupMonth(store: RollupStore, stream: Stream, month: string, now = new Date()): Promise<MonthlySummary> {
  const { blobs } = await store.list({ prefix: `daily/${month}-` });
  const keys = blobs.map((b) => b.key).filter((k) => k.endsWith('.summary.json'));
  const days = (await mapLimit(keys, READ_CONCURRENCY, (k) => store.get(k, { type: 'text' })))
    .map((t) => { try { return t ? (JSON.parse(t) as DailySummary) : null; } catch { return null; } })
    .filter((d): d is DailySummary => !!d);
  const monthly = mergeMonth(month, stream, days, now);
  await store.set(monthlyKey(month), JSON.stringify(monthly));
  return monthly;
}

/** The club days before today to roll up: yesterday always, and any of the last `lookback` days with raw events but no totals */
export async function daysToRollUp(store: RollupStore, now = new Date(), lookback = 7): Promise<string[]> {
  const today = clubDay(now);
  const days: string[] = [];
  for (let i = 1; i <= lookback; i++) {
    const day = clubDay(new Date(now.getTime() - i * 86_400_000));
    if (day !== today && !days.includes(day)) days.push(day);
  }
  const [{ blobs: raw }, { blobs: built }] = await Promise.all([
    store.list({ prefix: 'raw/' }),
    store.list({ prefix: 'daily/' }),
  ]);
  const withRaw = new Set(raw.map((b) => b.key.split('/')[1]));
  const withSummary = new Set(built.filter((b) => b.key.endsWith('.summary.json')).map((b) => b.key.slice(6, 16)));
  return days.filter((day, i) => i === 0 || (withRaw.has(day) && !withSummary.has(day))).reverse();
}

/**
 * Events for one day, for reading: the daily file once it exists, else the raw
 * blobs (today, or a day not rolled up yet). Raw blobs are filed under the day
 * they arrive and the rollup runs after that day ends, so a daily file is complete.
 */
export async function readDay(store: RollupStore, day: string): Promise<TelemetryEvent[]> {
  const daily = await store.get(dailyKey(day), { type: 'text' });
  return daily !== null ? parseNdjson(daily) : readRawDay(store, day);
}

/**
 * Retention for the analytics store (see the header). Looks at a 30-day window past
 * each limit, so a missed night is caught up. Returns what it deleted.
 */
export async function pruneAnalytics(store: RollupStore, now = new Date(), maxDeletes = PRUNE_MAX_DELETES) {
  const done = { raw: 0, detail: 0 };
  if (!store.delete) return done;
  const dayAgo = (n: number) => clubDay(new Date(now.getTime() - n * 86_400_000));
  const window = (from: number) => Array.from({ length: 30 }, (_, i) => dayAgo(from + i));

  for (const day of window(RAW_KEEP_DAYS)) {
    if (done.raw >= maxDeletes) break;
    if ((await store.get(dailyKey(day), { type: 'text' })) === null) continue; // never before its daily file exists
    const { blobs } = await store.list({ prefix: `raw/${day}/` });
    const keys = blobs.map((b) => b.key).slice(0, maxDeletes - done.raw);
    await mapLimit(keys, READ_CONCURRENCY, (k) => store.delete!(k));
    done.raw += keys.length;
  }
  for (const day of window(DETAIL_KEEP_DAYS)) {
    if (done.raw + done.detail >= maxDeletes) break;
    if ((await store.get(dailyKey(day), { type: 'text' })) === null) continue;
    await store.delete(dailyKey(day));
    done.detail++;
  }
  return done;
}

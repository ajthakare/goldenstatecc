/**
 * /admin/insights: how the club uses the website and apps, added up from the
 * nightly daily totals (analytics) and the audit events (audit-trail).
 * Pure: the function insights-get reads the stores and passes the pieces in.
 * Club data, super admins only; profile views are totals, never per player.
 */
import type { TelemetryEvent } from '../envelope';
import { TRACKED_CONTROLS } from '../catalog';
import type { Counts, DailySummary } from './rollup';
import { clubDay } from './config';

export interface InsightsMember { id: string; name: string }

export interface InsightsInput {
  /** Club days in the range, oldest first */
  days: string[];
  /** Analytics daily totals for days in the range that have any */
  analytics: DailySummary[];
  /** Audit events in the range */
  audit: TelemetryEvent[];
  /** Last time each player was seen, all time (monthly totals of both streams) */
  lastSeen: Record<string, string>;
  /** Members listed in the club directory (active, registered) */
  members: InsightsMember[];
  /** First day each stream has data */
  analyticsSince: string | null;
  auditSince: string | null;
  now?: Date;
}

/** Audit events that are members answering: votes and practice replies */
export const RESPONSE_EVENTS = {
  'availability.vote.submitted': 'Game availability votes',
  'practice.response.submitted': 'Practice replies',
} as const;

const PROFILE_ROUTE = '/players/[id]';
const NOT_CHANGES = /^(auth|api)\./;

const add = (into: Counts, from: Counts | undefined) => {
  for (const [k, v] of Object.entries(from || {})) into[k] = (into[k] || 0) + v;
};
const sorted = (c: Counts) => Object.entries(c).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

export function buildInsights(input: InsightsInput) {
  const now = input.now ?? new Date();
  const byDay = new Map(input.analytics.map((s) => [s.day, s]));
  const auditByDay = new Map<string, TelemetryEvent[]>();
  for (const e of input.audit) {
    const day = clubDay(new Date(e.ts));
    if (!auditByDay.has(day)) auditByDay.set(day, []);
    auditByDay.get(day)!.push(e);
  }

  const pageViews: Counts = {}, msByPage: Counts = {}, clicks: Counts = {}, viewsByChannel: Counts = {};
  const activeIds = new Set<string>();
  const viewsByActor: Counts = {}, changesByActor: Counts = {};
  let visitorDays = 0;

  const series = input.days.map((day) => {
    const a = byDay.get(day);
    const ev = auditByDay.get(day) || [];
    const people = new Set<string>(Object.keys(a?.byActor || {}));
    for (const e of ev) if (e.actor?.id) people.add(e.actor.id);
    people.forEach((id) => activeIds.add(id));
    if (a) {
      add(pageViews, a.pageViews);
      add(msByPage, a.msByPage);
      add(clicks, a.clicks);
      // Daily totals from before viewsByChannel existed: all analytics events per channel
      add(viewsByChannel, a.viewsByChannel ?? a.byChannel);
      add(viewsByActor, a.viewsByActor ?? a.byActor);
      visitorDays += a.visitors || 0;
    }
    const changes = ev.filter((e) => !NOT_CHANGES.test(e.event) && e.outcome !== 'denied' && e.outcome !== 'invalid');
    for (const e of changes) if (e.actor?.id) changesByActor[e.actor.id] = (changesByActor[e.actor.id] || 0) + 1;
    return {
      day,
      views: Object.values(a?.pageViews || {}).reduce((n, v) => n + v, 0),
      people: people.size,
      visitors: a?.visitors || 0,
      changes: changes.length,
      problems: ev.filter((e) => e.outcome && e.outcome !== 'ok').length,
    };
  });

  // Pages: most and least used, with average time on page
  const pages = sorted(pageViews).map(([page, views]) => ({
    page,
    views,
    avgSeconds: views ? Math.round((msByPage[page] || 0) / views / 1000) : 0,
  }));

  // Tracked controls, unused ones included
  const features = [...TRACKED_CONTROLS]
    .map((control) => ({ control, clicks: clicks[control] || 0 }))
    .sort((a, b) => b.clicks - a.clicks || a.control.localeCompare(b.control));

  // Members answering: how many votes / replies, and how many different people
  const memberIds = new Set(input.members.map((m) => m.id));
  const responses = Object.entries(RESPONSE_EVENTS).map(([event, label]) => {
    const list = input.audit.filter((e) => e.event === event && e.outcome !== 'denied' && e.outcome !== 'invalid');
    const people = new Set(list.map((e) => e.actor?.id).filter((id): id is string => !!id && memberIds.has(id)));
    return {
      event, label, count: list.length, people: people.size,
      rate: input.members.length ? Math.round((people.size / input.members.length) * 100) : 0,
    };
  });

  // What didn't work
  const outcomes: Counts = {};
  const problemsByFn: Record<string, { count: number; last: string }> = {};
  for (const e of input.audit) {
    if (!e.outcome) continue;
    outcomes[e.outcome] = (outcomes[e.outcome] || 0) + 1;
    if (e.outcome === 'ok') continue;
    const key = e.fn || e.event;
    const p = (problemsByFn[key] ||= { count: 0, last: e.ts });
    p.count++;
    if (e.ts > p.last) p.last = e.ts;
  }
  const checked = Object.values(outcomes).reduce((n, v) => n + v, 0);
  const problems = checked - (outcomes.ok || 0);

  // Members: last seen (all time), and what they did in the range
  const lastSeen = { ...input.lastSeen };
  for (const s of input.analytics) for (const [id, ts] of Object.entries(s.lastSeen || {})) if (!lastSeen[id] || lastSeen[id] < ts) lastSeen[id] = ts;
  for (const e of input.audit) if (e.actor?.id && (!lastSeen[e.actor.id] || lastSeen[e.actor.id] < e.ts)) lastSeen[e.actor.id] = e.ts;
  const daysAgo = (ts?: string) => (ts ? Math.floor((now.getTime() - Date.parse(ts)) / 86_400_000) : null);
  const members = input.members
    .map((m) => ({
      ...m,
      lastSeen: lastSeen[m.id] || null,
      views: viewsByActor[m.id] || 0,
      changes: changesByActor[m.id] || 0,
    }))
    .sort((a, b) => (b.lastSeen || '').localeCompare(a.lastSeen || '') || a.name.localeCompare(b.name));
  const recency = { week: 0, month: 0, older: 0, never: 0 };
  for (const m of members) {
    const d = daysAgo(m.lastSeen || undefined);
    if (d === null) recency.never++;
    else if (d < 7) recency.week++;
    else if (d < 30) recency.month++;
    else recency.older++;
  }

  const totalViews = Object.values(pageViews).reduce((n, v) => n + v, 0);
  return {
    from: input.days[0],
    to: input.days.at(-1)!,
    analyticsSince: input.analyticsSince,
    auditSince: input.auditSince,
    totals: {
      views: totalViews,
      people: activeIds.size,
      membersActive: [...activeIds].filter((id) => memberIds.has(id)).length,
      members: input.members.length,
      visitorDays,
      changes: series.reduce((n, d) => n + d.changes, 0),
      profileViews: pageViews[PROFILE_ROUTE] || 0,
      problems,
      problemRate: checked ? Math.round((problems / checked) * 1000) / 10 : 0,
    },
    series,
    channels: sorted(viewsByChannel).map(([channel, views]) => ({ channel, views })),
    pages,
    features,
    responses,
    outcomes,
    problems: Object.entries(problemsByFn)
      .map(([fn, p]) => ({ fn, ...p }))
      .sort((a, b) => b.count - a.count || b.last.localeCompare(a.last))
      .slice(0, 15),
    recency,
    members,
  };
}

export type Insights = ReturnType<typeof buildInsights>;


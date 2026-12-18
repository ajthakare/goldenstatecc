/**
 * /admin/insights: how the club uses the website and apps, added up from the
 * nightly daily totals (analytics) and the audit events (audit-trail).
 * Pure: the function insights-get reads the stores and passes the pieces in.
 * Club data, super admins only. Totals only: nothing here is per member
 * (no names, no one's last seen or view counts), and profile views are totals.
 */
import type { TelemetryEvent } from '../envelope';
import { TRACKED_CONTROLS } from '../catalog';
import type { Counts, DailySummary } from './rollup';
import { clubDay } from './config';

export interface InsightsInput {
  /** Club days in the range, oldest first */
  days: string[];
  /** Analytics daily totals for days in the range that have any */
  analytics: DailySummary[];
  /** Audit events in the range */
  audit: TelemetryEvent[];
  /** Ids of the members listed in the club directory (active, registered), to count them; no names */
  memberIds: string[];
  /** First day each stream has data */
  analyticsSince: string | null;
  auditSince: string | null;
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
  const byDay = new Map(input.analytics.map((s) => [s.day, s]));
  const auditByDay = new Map<string, TelemetryEvent[]>();
  for (const e of input.audit) {
    const day = clubDay(new Date(e.ts));
    if (!auditByDay.has(day)) auditByDay.set(day, []);
    auditByDay.get(day)!.push(e);
  }

  const pageViews: Counts = {}, msByPage: Counts = {}, clicks: Counts = {}, viewsByChannel: Counts = {};
  const activeIds = new Set<string>();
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
      visitorDays += a.visitors || 0;
    }
    const changes = ev.filter((e) => !NOT_CHANGES.test(e.event) && e.outcome !== 'denied' && e.outcome !== 'invalid');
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
  const memberIds = new Set(input.memberIds);
  const responses = Object.entries(RESPONSE_EVENTS).map(([event, label]) => {
    const list = input.audit.filter((e) => e.event === event && e.outcome !== 'denied' && e.outcome !== 'invalid');
    const people = new Set(list.map((e) => e.actor?.id).filter((id): id is string => !!id && memberIds.has(id)));
    return {
      event, label, count: list.length, people: people.size,
      rate: input.memberIds.length ? Math.round((people.size / input.memberIds.length) * 100) : 0,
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
      members: input.memberIds.length,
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
  };
}

export type Insights = ReturnType<typeof buildInsights>;


/**
 * The tracking plan: every telemetry event the club records, and the
 * properties each one may carry. One list for the website, the apps and the
 * server, so names stay consistent and the dashboard can group them.
 *
 * Naming: `<domain>.<object>.<past-tense verb>`, lower case, e.g.
 * `page.viewed`, `ui.clicked`, later `availability.vote.submitted`.
 *
 * To track something new:
 * - a click: add the control to TRACKED_CONTROLS and put
 *   `data-track="<control>"` on the element (tests/unit/telemetry.test.ts
 *   fails if the two disagree)
 * - a page with an id in its URL: add it to ROUTE_TARGETS so the id is kept
 * - anything else: add an event here; the ingest endpoint drops events and
 *   properties that aren't listed
 *
 * Never add a property that holds free text someone typed, a phone number,
 * an email or a password.
 */

export const TELEMETRY_SCHEMA_VERSION = 1;

export type PropSpec =
  | { type: 'string'; max?: number }
  | { type: 'number'; min?: number; max?: number }
  | { type: 'boolean' }
  | { type: 'enum'; values: readonly string[] };

export interface EventSpec {
  description: string;
  props: Record<string, PropSpec>;
}

/**
 * Controls tracked by `data-track`, named `<page or area>.<control>`.
 * Page views are already recorded, so only tag what a page view can't show:
 * a choice made on the page, or a link that leaves the site.
 */
export const TRACKED_CONTROLS = [
  'fixtures.view.week',
  'fixtures.view.month',
  'fixtures.view.grid',
  'feed.scorecard.opened',
  'feed.link.opened',
  'get-app.app-store.opened',
  'get-app.play-store.opened',
] as const;
export type TrackedControl = (typeof TRACKED_CONTROLS)[number];

/** Events the website and apps send to telemetry-ingest. */
export const CLIENT_EVENTS = {
  'page.viewed': {
    description: 'A page (website) or screen (app) was opened',
    props: {
      /** Host of the site that linked here, when it isn't ours (e.g. instagram.com) */
      ref: { type: 'string', max: 100 },
    },
  },
  'page.left': {
    description: 'The page was hidden or closed; how long it was on screen since the last report',
    props: {
      visibleMs: { type: 'number', min: 0, max: 6 * 60 * 60 * 1000 },
      scrollPct: { type: 'number', min: 0, max: 100 },
    },
  },
  'ui.clicked': {
    description: 'A tracked control was used (data-track)',
    props: {
      control: { type: 'enum', values: TRACKED_CONTROLS },
    },
  },
} as const satisfies Record<string, EventSpec>;

export type ClientEventName = keyof typeof CLIENT_EVENTS;

/** Properties an event must carry to be kept */
export const REQUIRED_PROPS: Partial<Record<ClientEventName, readonly string[]>> = {
  'page.left': ['visibleMs'],
  'ui.clicked': ['control'],
};

/**
 * Pages whose URL names something: the id is kept as the event's target, so
 * the dashboard can count, say, views per player profile. Other URL
 * parameters and every query string are dropped.
 */
export const ROUTE_TARGETS: Record<string, { param: string; type: string }> = {
  '/players/[id]': { param: 'id', type: 'player' },
  '/admin/availability/[seasonId]': { param: 'seasonId', type: 'season' },
};

/** Where an event came from */
export const CHANNELS = ['web', 'pwa-player', 'pwa-admin', 'ios', 'android', 'server', 'unknown'] as const;
export type Channel = (typeof CHANNELS)[number];

/** Channels a browser may claim for itself in the batch body (sendBeacon can't set headers) */
export const BROWSER_CHANNELS: readonly Channel[] = ['web', 'pwa-player', 'pwa-admin'];

export const FORMS = ['mobile', 'tablet', 'desktop', 'unknown'] as const;
export type Form = (typeof FORMS)[number];

export const OPERATING_SYSTEMS = ['ios', 'android', 'mac', 'windows', 'linux', 'other'] as const;
export type OperatingSystem = (typeof OPERATING_SYSTEMS)[number];

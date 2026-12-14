/**
 * The shape of a stored telemetry event, and of the batch a client sends.
 *
 * Every event shares one envelope (who, where from, which page, when); only
 * `props` differ by event (see catalog.ts). Raw events are append-only and
 * are the source of truth: daily files and totals are rebuilt from them.
 */
import type { AuditOutcome, Channel, Form, OperatingSystem } from './catalog';

export type Stream = 'analytics' | 'audit';

export type PropValue = string | number | boolean;

export interface ClientInfo {
  channel: Channel;
  form: Form;
  os: OperatingSystem;
  /** Native app version (from X-GSCC-Client) */
  appVersion?: string;
}

export interface TelemetryEvent {
  v: number;
  id: string;
  /** When it happened (server time, corrected for the device's clock) */
  ts: string;
  /** When the server received it */
  receivedAt: string;
  stream: Stream;
  event: string;
  /** Audit only: did the action work */
  outcome?: AuditOutcome;
  /** Audit only: the Netlify function that recorded it */
  fn?: string;
  /** Signed-in player; null for visitors */
  actor: { id: string; role: string } | null;
  /** Visitors only: a random id that changes every day, so a visitor can't be followed across days */
  anonId?: string;
  /** Ends after 30 minutes without activity */
  sessionId?: string;
  /** Ties a page.viewed to its page.left reports */
  pageViewId?: string;
  client: ClientInfo;
  /** Route pattern, e.g. /players/[id] (never the full URL); for audit, the page path with ids as [id] */
  page?: string;
  target?: { type: string; id: string };
  props?: Record<string, PropValue>;
}

/** One event as a client sends it */
export interface ClientEventInput {
  event: string;
  /** Device clock, ms since epoch */
  ts: number;
  page?: string;
  params?: Record<string, string>;
  pageViewId?: string;
  props?: Record<string, unknown>;
}

/** What the website and apps POST to telemetry-ingest */
export interface ClientBatch {
  v: number;
  /** Device clock when the batch was sent, ms since epoch (for clock correction) */
  sentAt: number;
  sessionId?: string;
  anonId?: string;
  /** Browser's own channel claim (web / pwa-player / pwa-admin) */
  channel?: string;
  events: ClientEventInput[];
}

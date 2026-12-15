/**
 * The audit stream: who changed what, from where, and whether it worked.
 * Written by the functions themselves (never sampled), one append-only blob
 * per event in the `audit-trail` store.
 *
 * Who, which page and which device come from the request context that
 * withTelemetry sets, so a call needs only the event and what it was about.
 * Recording never throws: a failed audit write must not fail the action.
 */
import { sessionFromHeaders } from '../../middleware/auth';
import {
  LEGACY_AUDIT_ACTIONS,
  LEGACY_FAILURE_ACTIONS,
  TELEMETRY_SCHEMA_VERSION,
  type AuditEventName,
  type AuditOutcome,
} from '../catalog';
import type { PropValue, TelemetryEvent } from '../envelope';
import { clientInfo, header, isSameSite } from './client-info';
import { telemetryEnabled } from './config';
import { currentRequestContext, runWithRequestContext, type RequestContext } from './context';
import { blobsSink, type TelemetrySink } from './sink';

export interface AuditInput {
  outcome?: AuditOutcome;
  /** Who did it, when there's no session yet (sign-in, registration) */
  actor?: { id: string; role: string } | null;
  target?: { type: string; id: string };
  props?: Record<string, PropValue | undefined>;
}

let sink: TelemetrySink = blobsSink;
/** Tests swap the storage */
export function _setAuditSink(next: TelemetrySink): void {
  sink = next;
}

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
/** Strip email addresses and cap the length of text kept in the audit trail */
export function redact(text: unknown, max: number): string | undefined {
  if (typeof text !== 'string' || !text) return undefined;
  return text.replace(EMAIL, '[email]').slice(0, max);
}

const ID_SEGMENT = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,}|\d{3,})$/i;
/** The page the request came from, path only, with ids as [id]; null if it's not our site */
export function pageFromReferer(referer: string | undefined, ctx?: RequestContext): string | undefined {
  if (!referer) return undefined;
  try {
    const url = new URL(referer);
    const host = header(ctx?.headers, 'host');
    const sameSite = ctx?.url ? isSameSite(referer, ctx.url) : host ? url.host === host : true;
    if (!sameSite) return undefined;
    return url.pathname.split('/').map((seg) => (ID_SEGMENT.test(seg) ? '[id]' : seg)).join('/').slice(0, 120);
  } catch {
    return undefined;
  }
}

function cleanProps(props: AuditInput['props']): Record<string, PropValue> | undefined {
  if (!props) return undefined;
  const out: Record<string, PropValue> = {};
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null) continue;
    if (typeof value === 'string') out[key] = redact(value, 300)!;
    else if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
    else if (typeof value === 'boolean') out[key] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

export function buildAuditEvent(event: AuditEventName, input: AuditInput, ctx = currentRequestContext(), now = new Date()): TelemetryEvent {
  const session = input.actor === undefined && ctx ? sessionFromHeaders(ctx.headers) : null;
  const actor = input.actor !== undefined ? input.actor : session ? { id: session.userId, role: session.role } : null;
  const page = ctx ? pageFromReferer(header(ctx.headers, 'referer'), ctx) : undefined;
  const props = cleanProps(input.props);
  return {
    v: TELEMETRY_SCHEMA_VERSION,
    id: crypto.randomUUID(),
    ts: now.toISOString(),
    receivedAt: now.toISOString(),
    stream: 'audit',
    event,
    outcome: input.outcome ?? 'ok',
    ...(ctx ? { fn: ctx.fn } : {}),
    actor,
    client: ctx ? clientInfo(ctx.headers) : { channel: 'server', form: 'unknown', os: 'other' },
    ...(page ? { page } : {}),
    ...(input.target ? { target: input.target } : {}),
    ...(props ? { props } : {}),
  };
}

/** Record an audit event. Never throws. */
export async function audit(event: AuditEventName, input: AuditInput = {}): Promise<void> {
  if (!telemetryEnabled()) return;
  try {
    await sink.write('audit', [buildAuditEvent(event, input)]);
  } catch (error) {
    console.error(`audit ${event}: could not store`, error);
  }
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;
/** Ids from `details` worth keeping (things in the club's own data, never personal ids like usacId) */
const KEPT_ID_KEYS = new Set([
  'playerId', 'seasonId', 'fixtureId', 'practiceId', 'entryId', 'groupId', 'requestId', 'jobId', 'dutyId', 'runId', 'gameNumber',
]);

/**
 * addAuditLog's arguments as an audit event, while both logs run side by side.
 * Keeps: the mapped event name, the old action, a short summary without
 * emails, club ids (KEPT_ID_KEYS), numbers, true/false and the changed field
 * names from `details`. Drops other text from `details` (it can hold emails).
 */
export function legacyAuditInput(
  action: string,
  description: string,
  target?: string,
  details?: Record<string, unknown>
): { event: AuditEventName; input: AuditInput } {
  const event = LEGACY_AUDIT_ACTIONS[action] ?? 'legacy.action.unmapped';
  const props: Record<string, PropValue | undefined> = {
    legacyAction: action.slice(0, 60),
    summary: redact(description, 300),
    targetLabel: redact(target, 100),
  };
  let kept = 0;
  for (const [key, value] of Object.entries(details ?? {})) {
    if (kept >= 12 || key in props) continue;
    if (typeof value === 'number' || typeof value === 'boolean') props[key] = value;
    else if (KEPT_ID_KEYS.has(key) && typeof value === 'string' && ID.test(value)) props[key] = value;
    else if (key === 'changedFields' && Array.isArray(value)) props[key] = value.filter((v) => typeof v === 'string').join(',');
    else continue;
    kept++;
  }
  return {
    event,
    input: { outcome: LEGACY_FAILURE_ACTIONS.has(action) ? 'error' : 'ok', props },
  };
}

/** Sign-out happens in an Astro page, not a function: record it with the page's request */
export async function auditLogout(request: Request): Promise<void> {
  const ctx: RequestContext = { fn: 'logout-page', headers: request.headers, method: request.method, url: request.url, startedAt: Date.now() };
  await runWithRequestContext(ctx, async () => {
    if (sessionFromHeaders(request.headers)) await audit('auth.logout.completed');
  });
}

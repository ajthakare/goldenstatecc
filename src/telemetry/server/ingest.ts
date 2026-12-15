/**
 * Turns a batch from the website or app into stored events. Nothing from the
 * client is trusted as is:
 * - who it is comes from the session, never the body
 * - events and properties not in catalog.ts are dropped
 * - times are corrected for the device's clock and kept within the last day
 * - only the route pattern is kept, plus the id for pages in ROUTE_TARGETS
 */
import {
  CLIENT_EVENTS,
  REQUIRED_PROPS,
  ROUTE_TARGETS,
  TELEMETRY_SCHEMA_VERSION,
  type ClientEventName,
  type PropSpec,
} from '../catalog';
import type { ClientBatch, ClientInfo, PropValue, TelemetryEvent } from '../envelope';

export const MAX_EVENTS_PER_BATCH = 50;
/** 50 events are about 15 KB */
export const MAX_BODY_BYTES = 16 * 1024;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_FUTURE_MS = 5 * 60 * 1000;

const ID = /^[A-Za-z0-9_-]{6,64}$/;
const ROUTE = /^\/[A-Za-z0-9_\-/[\].]{0,120}$/;

export interface IngestContext {
  session: { userId: string; role: string } | null;
  client: ClientInfo;
  now: Date;
  newId?: () => string;
}

export interface IngestResult {
  events: TelemetryEvent[];
  dropped: number;
}

function cleanProp(spec: PropSpec, value: unknown): PropValue | undefined {
  switch (spec.type) {
    case 'string':
      return typeof value === 'string' && value.length > 0 ? value.slice(0, spec.max ?? 200) : undefined;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
      if ((spec.min !== undefined && value < spec.min) || (spec.max !== undefined && value > spec.max)) return undefined;
      return Math.round(value);
    case 'boolean':
      return typeof value === 'boolean' ? value : undefined;
    case 'enum':
      return typeof value === 'string' && spec.values.includes(value) ? value : undefined;
  }
}

function cleanProps(name: ClientEventName, raw: unknown): Record<string, PropValue> | null {
  const specs = CLIENT_EVENTS[name].props as Record<string, PropSpec>;
  const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const props: Record<string, PropValue> = {};
  for (const [key, spec] of Object.entries(specs)) {
    const value = cleanProp(spec, input[key]);
    if (value !== undefined) props[key] = value;
  }
  for (const key of REQUIRED_PROPS[name] ?? []) {
    if (!(key in props)) return null;
  }
  return props;
}

/** Parse the request body; null when it isn't a batch we accept */
export function parseBatch(body: string): ClientBatch | null {
  // Byte length, not characters: one emoji is 2 UTF-16 characters but 4 bytes
  if (!body || body.length > MAX_BODY_BYTES || Buffer.byteLength(body, 'utf8') > MAX_BODY_BYTES) return null;
  try {
    const batch = JSON.parse(body);
    if (!batch || typeof batch !== 'object' || !Array.isArray(batch.events)) return null;
    if (batch.events.length === 0 || batch.events.length > MAX_EVENTS_PER_BATCH) return null;
    return batch as ClientBatch;
  } catch {
    return null;
  }
}

export function buildEvents(batch: ClientBatch, ctx: IngestContext): IngestResult {
  const newId = ctx.newId ?? (() => crypto.randomUUID());
  const received = ctx.now.getTime();
  // How far the device clock is ahead of ours
  const skew = typeof batch.sentAt === 'number' && Number.isFinite(batch.sentAt) ? batch.sentAt - received : 0;
  const sessionId = typeof batch.sessionId === 'string' && ID.test(batch.sessionId) ? batch.sessionId : undefined;
  const anonId = !ctx.session && typeof batch.anonId === 'string' && ID.test(batch.anonId) ? batch.anonId : undefined;

  const events: TelemetryEvent[] = [];
  let dropped = 0;
  for (const input of batch.events) {
    const name = input?.event;
    if (typeof name !== 'string' || !Object.hasOwn(CLIENT_EVENTS, name)) { dropped++; continue; }
    const props = cleanProps(name as ClientEventName, input.props);
    if (!props) { dropped++; continue; }

    let at = typeof input.ts === 'number' && Number.isFinite(input.ts) ? input.ts - skew : received;
    at = Math.min(Math.max(at, received - MAX_AGE_MS), received + MAX_FUTURE_MS);

    const page = typeof input.page === 'string' && ROUTE.test(input.page) ? input.page : undefined;
    const routeTarget = page ? ROUTE_TARGETS[page] : undefined;
    const targetId = routeTarget ? input.params?.[routeTarget.param] : undefined;

    events.push({
      v: TELEMETRY_SCHEMA_VERSION,
      id: newId(),
      ts: new Date(at).toISOString(),
      receivedAt: ctx.now.toISOString(),
      stream: 'analytics',
      event: name,
      actor: ctx.session ? { id: ctx.session.userId, role: ctx.session.role } : null,
      ...(anonId ? { anonId } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(typeof input.pageViewId === 'string' && ID.test(input.pageViewId) ? { pageViewId: input.pageViewId } : {}),
      client: ctx.client,
      ...(page ? { page } : {}),
      ...(routeTarget && typeof targetId === 'string' && ID.test(targetId)
        ? { target: { type: routeTarget.type, id: targetId } }
        : {}),
      ...(Object.keys(props).length ? { props } : {}),
    });
  }
  return { events, dropped };
}

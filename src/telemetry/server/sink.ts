/**
 * Where telemetry events are stored. Code records events through a sink, so
 * the storage can change later (another store, an export to an analytics
 * tool) without touching any call site.
 *
 * Blobs layout: one new blob per batch, never rewritten, so two requests at
 * the same moment can't overwrite each other:
 *   store `analytics`   raw/<club day>/<time>-<random>.ndjson
 *   store `audit-trail` raw/<club day>/<time>-<random>.ndjson   (later PR)
 * NDJSON = one JSON event per line; DuckDB and spreadsheets read it directly.
 */
import { getStore } from '@netlify/blobs';
import type { Stream, TelemetryEvent } from '../envelope';
import { clubDay } from './config';

export interface TelemetrySink {
  write(stream: Stream, events: TelemetryEvent[]): Promise<void>;
}

export const STORE_FOR_STREAM: Record<Stream, string> = {
  analytics: 'analytics',
  audit: 'audit-trail',
};

export function rawKey(now: Date, random = Math.random): string {
  const time = now.toISOString().replace(/[-:.]/g, '');
  const suffix = Math.floor(random() * 36 ** 6).toString(36).padStart(6, '0');
  return `raw/${clubDay(now)}/${time}-${suffix}.ndjson`;
}

export function toNdjson(events: TelemetryEvent[]): string {
  return events.map((e) => JSON.stringify(e)).join('\n') + '\n';
}

export const blobsSink: TelemetrySink = {
  async write(stream, events) {
    if (events.length === 0) return;
    const store = getStore({
      name: STORE_FOR_STREAM[stream],
      siteID: process.env.SITE_ID || '',
      token: process.env.NETLIFY_AUTH_TOKEN || '',
    });
    await store.set(rawKey(new Date()), toNdjson(events));
  },
};

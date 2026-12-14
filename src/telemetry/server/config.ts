/**
 * Switches for telemetry, read from env vars so they change without a deploy.
 *
 * - TELEMETRY_ENABLED=false  stops recording everything
 * - TELEMETRY_SAMPLE=0.5     keeps that share of analytics batches (audit is never sampled)
 * - TELEMETRY_DEV=true       records under `netlify dev` too. Off by default, because a
 *                            plain `netlify dev` writes to production Blobs; use it with
 *                            the Blobs sandbox (local-debug/scripts/netlify-dev-sandbox.sh)
 */
import type { Stream } from '../envelope';

export function telemetryEnabled(env: Record<string, string | undefined> = process.env): boolean {
  if (env.TELEMETRY_ENABLED === 'false') return false;
  if (env.NETLIFY_DEV === 'true' && env.TELEMETRY_DEV !== 'true') return false;
  return true;
}

export function sampleRate(env: Record<string, string | undefined> = process.env): number {
  const rate = Number(env.TELEMETRY_SAMPLE);
  return env.TELEMETRY_SAMPLE !== undefined && Number.isFinite(rate) ? Math.min(1, Math.max(0, rate)) : 1;
}

export function keepBatch(stream: Stream, random = Math.random, env = process.env): boolean {
  return stream === 'audit' || random() < sampleRate(env);
}

/** The club's calendar day (Pacific), YYYY-MM-DD: raw events are filed under it */
export function clubDay(date: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

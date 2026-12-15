/**
 * Scheduled job, daily at 09:30 UTC (1:30 AM Pacific in winter, 2:30 AM in summer).
 *
 * For both telemetry stores (`analytics`, `audit-trail`): rebuilds yesterday's
 * daily file and totals from the raw event blobs, then the month's totals, and
 * catches up any of the last 7 days that have raw events but no totals (a
 * missed run). See src/telemetry/server/rollup.ts. Nothing is deleted.
 * Netlify only runs scheduled functions on the published deploy.
 */
import { schedule } from '@netlify/functions';
import { getStore } from '@netlify/blobs';
import { daysToRollUp, rollupDay, type RollupStore } from '../../src/telemetry/server/rollup';
import { STORE_FOR_STREAM } from '../../src/telemetry/server/sink';
import type { Stream } from '../../src/telemetry/envelope';

export async function runRollup(storeFor: (name: string) => RollupStore, now = new Date()) {
  const done: string[] = [];
  for (const stream of Object.keys(STORE_FOR_STREAM) as Stream[]) {
    const store = storeFor(STORE_FOR_STREAM[stream]);
    try {
      for (const day of await daysToRollUp(store, now)) {
        const summary = await rollupDay(store, stream, day, now);
        done.push(`${stream} ${day}: ${summary.events} events, ${summary.members} members`);
      }
    } catch (error) {
      // One store failing doesn't stop the other; the next run catches up
      console.error(`[schedule-telemetry-rollup] ${stream} failed:`, error);
    }
  }
  return done;
}

export const handler = schedule('30 9 * * *', async () => {
  const started = Date.now();
  const done = await runRollup((name) =>
    getStore({ name, siteID: process.env.SITE_ID || '', token: process.env.NETLIFY_AUTH_TOKEN || '' }) as unknown as RollupStore
  );
  console.log(`[schedule-telemetry-rollup] ${done.join('; ') || 'nothing to do'} in ${Date.now() - started}ms`);
  return { statusCode: 200 };
});

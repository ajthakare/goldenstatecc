/**
 * Shared helpers for the `fixture-availability` store.
 *
 * Every write to a fixture's record (`availability-<fixtureId>`) and to a
 * season's index (`availability-index-<seasonId>`) goes through updateJSON or
 * setJSONIf, so two saves at once (an admin opening the editor while a member
 * votes, or the website and the app opening the same game) can't overwrite
 * each other: the later one re-reads and applies its change to the newer copy.
 */
import { getStore } from '@netlify/blobs';
import { updateJSON } from './_blobs';

export interface AvailabilityIndexEntry {
  fixtureId: string;
  gameNumber: string;
  date: string;
  team: string;
  opponent: string;
  venue: string;
}

export function availabilityStore() {
  return getStore({
    name: 'fixture-availability',
    siteID: process.env.SITE_ID || '',
    token: process.env.NETLIFY_AUTH_TOKEN || '',
  });
}

export const availabilityKey = (fixtureId: string) => `availability-${fixtureId}`;

/** Add or refresh this fixture's entry in its season's index (one entry per fixture). */
export async function upsertAvailabilityIndex(
  store: ReturnType<typeof availabilityStore>,
  seasonId: string,
  entry: AvailabilityIndexEntry
): Promise<void> {
  await updateJSON<AvailabilityIndexEntry[]>(store, `availability-index-${seasonId}`, (current) => {
    const index = current || [];
    const at = index.findIndex((i) => i.fixtureId === entry.fixtureId);
    if (at >= 0) {
      const same = JSON.stringify(index[at]) === JSON.stringify(entry);
      if (same) return null; // nothing to save
      return index.map((i, n) => (n === at ? entry : i));
    }
    return [...index, entry];
  });
}

/**
 * Sends the match reminders (rules and text: src/utils/matchReminders.ts).
 * Shared by schedule-match-evening and schedule-match-day.
 */
import { getStore } from '@netlify/blobs';
import type { Fixture, FixtureAvailability } from '../../src/types/player';
import {
  REMINDER_STORE,
  gamesOn,
  matchReminderMessage,
  playingXI,
  reminderKey,
  type ReminderKind,
} from '../../src/utils/matchReminders';
import { availabilityKey } from './_availability';
import { updateJSON } from './_blobs';
import { readJSON } from './_profile-stats';
import { sendPushToPlayers } from './_push-utils';
import { loadSeasonsInPlay } from './_seasons';

/** Record the reminder as sent. False if an earlier run already did. */
async function claim(date: string, fixtureId: string, kind: ReminderKind): Promise<boolean> {
  const store = getStore({
    name: REMINDER_STORE,
    siteID: process.env.SITE_ID || '',
    token: process.env.NETLIFY_AUTH_TOKEN || '',
  });
  const id = `${fixtureId}:${kind}`;
  const saved = await updateJSON<Record<string, string>>(store, reminderKey(date), (current) =>
    current?.[id] ? null : { ...current, [id]: new Date().toISOString() }
  );
  return saved !== null;
}

/**
 * Remind the playing XI of each game on `date` (YYYY-MM-DD) that `isDue`
 * accepts. Recorded before sending, so a reminder is never sent twice. A game
 * without an XI isn't recorded: a later run still sends if one is picked.
 * One game failing doesn't stop the others.
 */
export async function sendMatchReminders(
  kind: ReminderKind,
  date: string,
  isDue: (fixture: Fixture) => boolean = () => true
): Promise<{ games: number; failed: number }> {
  const { seasons } = await loadSeasonsInPlay(date);
  const lists = await Promise.all(seasons.map((s) => readJSON<Fixture[]>('fixtures', `fixtures-${s.id}`)));
  const fixtures = gamesOn(lists.flatMap((l) => l || []), date).filter(isDue);

  let games = 0;
  let failed = 0;
  for (const fixture of fixtures) {
    const label = `${fixture.team} vs ${fixture.opponent}`;
    try {
      const message = matchReminderMessage(fixture, kind);
      if (!message) {
        console.warn(`[match-reminders] ${label}: can't read start time "${fixture.time}", skipped`);
        continue;
      }
      const players = playingXI(await readJSON<FixtureAvailability>('fixture-availability', availabilityKey(fixture.id)));
      if (!players.length) {
        console.log(`[match-reminders] ${label}: no XI picked, skipped`);
        continue;
      }
      if (!(await claim(date, fixture.id, kind))) continue;
      const { sent } = await sendPushToPlayers(players, message);
      games++;
      console.log(`[match-reminders] ${kind} ${label}: ${players.length} players, ${sent} devices`);
    } catch (error) {
      failed++;
      console.error(`[match-reminders] ${kind} ${label} failed:`, error);
    }
  }
  return { games, failed };
}

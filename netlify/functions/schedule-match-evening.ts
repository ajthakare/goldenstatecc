/**
 * Friday and Saturday 8 PM Pacific: reminds the playing XI of each of
 * tomorrow's games.
 *
 * Cron is UTC, where 8 PM Pacific is 03:00 the next day in summer and 04:00 in
 * winter. It runs at both and only the one that falls at 8 PM does anything.
 */
import { schedule } from '@netlify/functions';
import { addDays } from '../../src/utils/feed';
import { sendMatchReminders } from './_match-reminders';
import { toDateString } from './_push-utils';
import { getPacificNow } from './_utils';

export const handler = schedule('0 3,4 * * 6,0', async () => {
  const now = getPacificNow();
  if (now.getHours() !== 20) return { statusCode: 200 };
  try {
    const { failed } = await sendMatchReminders('evening', addDays(toDateString(now), 1));
    return { statusCode: failed ? 500 : 200 };
  } catch (error) {
    console.error('[schedule-match-evening] Error:', error);
    return { statusCode: 500 };
  }
});

/**
 * Saturday and Sunday, every 15 minutes from 4 AM to 3:45 PM Pacific (an hour
 * later in summer): reminds the playing XI of each game starting within 2
 * hours. Covers games starting up to 5:45 PM.
 */
import { schedule } from '@netlify/functions';
import { matchDayReminderDue } from '../../src/utils/matchReminders';
import { sendMatchReminders } from './_match-reminders';
import { toDateString } from './_push-utils';
import { getPacificNow } from './_utils';

export const handler = schedule('*/15 12-23 * * 6,0', async () => {
  const now = getPacificNow();
  const minutes = now.getHours() * 60 + now.getMinutes();
  try {
    const { failed } = await sendMatchReminders('match-day', toDateString(now), (f) => matchDayReminderDue(f, minutes));
    return { statusCode: failed ? 500 : 200 };
  } catch (error) {
    console.error('[schedule-match-day] Error:', error);
    return { statusCode: 500 };
  }
});

/**
 * Unit Tests: match reminders to the playing XI (8 PM the evening before, and
 * 2 hours before the start) and the reporting time they share with the team
 * announcement.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const blobs: Record<string, Record<string, any>> = {};
vi.mock('@netlify/blobs', () => ({
  getStore: ({ name }: { name: string }) => ({
    get: async (key: string) => blobs[name]?.[key] ?? null,
    getWithMetadata: async (key: string) =>
      blobs[name]?.[key] ? { data: blobs[name][key], etag: 'e' } : null,
    set: async (key: string, value: string) => {
      (blobs[name] ??= {})[key] = JSON.parse(value);
      return { modified: true };
    },
  }),
}));
const crons = vi.hoisted(() => [] as string[]);
vi.mock('@netlify/functions', () => ({
  schedule: (cron: string, fn: unknown) => {
    crons.push(cron);
    return fn;
  },
}));

const send = vi.fn(async (_ids: string[], _msg: { title: string; body: string; url: string }) => ({ sent: 1, expired: 0 }));
vi.mock('../../netlify/functions/_push-utils', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  sendPushToPlayers: (ids: string[], msg: { title: string; body: string; url: string }) => send(ids, msg),
}));

import { handler as evening } from '../../netlify/functions/schedule-match-evening';
import { handler as matchDay } from '../../netlify/functions/schedule-match-day';
import { matchDayReminderDue, matchReminderMessage } from '../../src/utils/matchReminders';
import { computeReportingTime, parseGameTime } from '../../src/utils/reportingTime';

const fixture = (id: string, date: string, time: string, team = 'GSCC Bulls', extra = {}) => ({
  id, date, time, team, seasonId: 'winter', gameNumber: id, opponent: 'Cheetahs Beta',
  venue: 'East Avenue Middle School', division: 'PB-D2', ...extra,
});
const xi = (...players: [string, boolean, boolean][]) => ({
  playerAvailability: players.map(([playerId, wasAvailable, wasSelected]) => ({ playerId, wasAvailable, wasSelected })),
});
/** Run a job at a real instant (UTC), so the Pacific conversion is tested too. */
const runAt = async (job: unknown, utc: string) => {
  vi.setSystemTime(new Date(utc));
  return (job as () => Promise<{ statusCode: number }>)();
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  for (const k of Object.keys(blobs)) delete blobs[k];
  const winter = { id: 'winter', startDate: '2026-10-31', endDate: '2027-03-31', isActive: true };
  blobs.seasons = { 'seasons-list': [winter], 'active-season': winter };
  blobs.fixtures = {
    'fixtures-winter': [
      fixture('sat-am', '2027-01-09', '8:45 AM'),
      fixture('sat-pm', '2027-01-09', '12:45 PM', 'GSCC Bears'),
      fixture('sun', '2027-01-10', '12:45 PM', 'GSCC ThunderCats'),
    ],
  };
  blobs['fixture-availability'] = {
    'availability-sat-am': xi(['a', true, true], ['b', true, true], ['bench', true, false], ['out', false, true]),
    'availability-sat-pm': xi(['c', true, true]),
    'availability-sun': xi(['d', true, true]),
  };
  send.mockReset();
  send.mockResolvedValue({ sent: 1, expired: 0 });
});

describe('schedule-match-evening', () => {
  it("Friday 8 PM: reminds each of Saturday's XIs, selected players only", async () => {
    await runAt(evening, '2027-01-09T04:00:00Z');
    expect(send.mock.calls).toEqual([
      [['a', 'b'], {
        title: 'Reminder: Bulls vs Cheetahs Beta',
        body: 'Tomorrow: report by 8:00 AM at East Avenue Middle School. Game starts 8:45 AM.',
        url: '/myfixtures',
      }],
      [['c'], expect.objectContaining({ title: 'Reminder: Bears vs Cheetahs Beta' })],
    ]);
  });

  it("Saturday 8 PM: reminds Sunday's XI", async () => {
    await runAt(evening, '2027-01-10T04:00:00Z');
    expect(send.mock.calls.map((c) => c[0])).toEqual([['d']]);
  });

  it('only the run that falls at 8 PM Pacific sends, winter and summer', async () => {
    await runAt(evening, '2027-01-09T03:00:00Z'); // 7 PM PST
    expect(send).not.toHaveBeenCalled();
    blobs.fixtures['fixtures-winter'] = [fixture('sat-am', '2027-03-20', '8:45 AM')];
    await runAt(evening, '2027-03-20T04:00:00Z'); // 9 PM PDT
    expect(send).not.toHaveBeenCalled();
    await runAt(evening, '2027-03-20T03:00:00Z'); // 8 PM PDT
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('never sends the same reminder twice', async () => {
    await runAt(evening, '2027-01-09T04:00:00Z');
    await runAt(evening, '2027-01-09T04:01:00Z');
    expect(send).toHaveBeenCalledTimes(2); // one per game
  });

  it('one game failing does not stop the others', async () => {
    send.mockRejectedValueOnce(new Error('push down'));
    const res = await runAt(evening, '2027-01-09T04:00:00Z');
    expect(res.statusCode).toBe(500);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('skips a game with a result (forfeit)', async () => {
    blobs.fixtures['fixtures-winter'][0].result = 'forfeit';
    await runAt(evening, '2027-01-09T04:00:00Z');
    expect(send.mock.calls.map((c) => c[0])).toEqual([['c']]);
  });
});

describe('schedule-match-day', () => {
  it('sends 2 hours before each game, once', async () => {
    await runAt(matchDay, '2027-01-09T14:30:00Z'); // 6:30 AM
    expect(send).not.toHaveBeenCalled();
    await runAt(matchDay, '2027-01-09T14:45:00Z'); // 6:45 AM
    await runAt(matchDay, '2027-01-09T15:00:00Z');
    expect(send.mock.calls).toEqual([[['a', 'b'], expect.objectContaining({
      body: 'Today: report by 8:00 AM at East Avenue Middle School. Game starts 8:45 AM.',
    })]]);
    await runAt(matchDay, '2027-01-09T18:45:00Z'); // 10:45 AM
    expect(send.mock.calls[1][0]).toEqual(['c']);
  });

  it('still goes after the evening one, and to an XI picked late', async () => {
    blobs['fixture-availability']['availability-sat-am'] = xi(['a', true, false]);
    await runAt(evening, '2027-01-09T04:00:00Z');
    await runAt(matchDay, '2027-01-09T14:45:00Z');
    expect(send.mock.calls.map((c) => c[0])).toEqual([['c']]);
    blobs['fixture-availability']['availability-sat-am'] = xi(['a', true, true]);
    await runAt(matchDay, '2027-01-09T15:00:00Z');
    expect(send.mock.calls[1][0]).toEqual(['a']);
  });

  it('is not due once the reporting time has passed', () => {
    const game = { time: '8:45 AM', division: 'PB-D2' };
    expect(matchDayReminderDue(game, 7 * 60 + 45)).toBe(true);
    expect(matchDayReminderDue(game, 8 * 60)).toBe(false);
  });
});

it('runs on the Pacific weekend slots, in UTC', () => {
  expect(crons).toEqual(['0 3,4 * * 6,0', '*/15 12-23 * * 6,0']);
});

describe('reporting time', () => {
  it.each([
    ['8:45 AM', 'PB-D2', '8:00 AM'],
    ['12:45 PM', 'WB-D3', '12:00 PM'],
    ['8:30 AM', 'T40-D1', '8:00 AM'],
    ['9:00 AM', 'T40-D1', '8:00 AM'],
    ['1:00 PM', 'C2', '12:00 PM'],
    ['12:45', 'PB-D2', '12:00 PM'],
    ['TBD', 'PB-D2', 'TBD'],
  ])('%s %s -> %s', (time, division, expected) => {
    expect(computeReportingTime({ time, division })).toBe(expected);
  });

  it('reads times without AM/PM, and sends nothing when unreadable', () => {
    expect(parseGameTime('1:00')).toBe(13 * 60);
    expect(parseGameTime('8:45')).toBe(8 * 60 + 45);
    expect(parseGameTime('13:00')).toBe(13 * 60);
    expect(matchReminderMessage(fixture('x', '2027-01-09', 'TBD'), 'evening')).toBeNull();
  });
});

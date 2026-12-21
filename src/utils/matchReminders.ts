/**
 * Match reminders pushed to a game's playing XI: at 8 PM the evening before
 * (Friday for Saturday, Saturday for Sunday), and 2 hours before the start.
 * Who is due, who gets it and the text; the jobs that send them are
 * schedule-match-evening and schedule-match-day.
 */
import type { Fixture, FixtureAvailability } from '../types/player';
import { formatMinutes, parseGameTime, reportingMinutes } from './reportingTime';

export const REMINDER_STORE = 'match-reminders';
/** One record per match date: { "<fixtureId>:<kind>": when it was sent }. */
export const reminderKey = (date: string) => `sent-${date}`;

export type ReminderKind = 'evening' | 'match-day';
export const MATCH_DAY_LEAD_MINUTES = 120;

type ReminderFixture = Pick<Fixture, 'date' | 'time' | 'division' | 'team' | 'opponent' | 'venue' | 'result'>;

/** Games on `date` (YYYY-MM-DD) still to be played: a forfeit or washout entered early gets no reminder. */
export function gamesOn<T extends Pick<Fixture, 'date' | 'result'>>(fixtures: T[], date: string): T[] {
  return fixtures.filter((f) => f?.date?.slice(0, 10) === date && !f.result);
}

/**
 * True from 2 hours before the start until the reporting time. It stays due
 * after the 2-hour mark so a missed run or a late XI is picked up by the next
 * run, but nobody is told to report at a time that has passed.
 */
export function matchDayReminderDue(fixture: Pick<Fixture, 'time' | 'division'>, nowMinutes: number): boolean {
  const start = parseGameTime(fixture.time);
  const report = reportingMinutes(fixture);
  if (start === null || report === null) return false;
  return nowMinutes >= start - MATCH_DAY_LEAD_MINUTES && nowMinutes < report;
}

/** The players selected for the game who haven't since been marked unavailable. */
export function playingXI(availability: Pick<FixtureAvailability, 'playerAvailability'> | null): string[] {
  const selected = (availability?.playerAvailability || []).filter((p) => p.wasSelected && p.wasAvailable);
  return [...new Set(selected.map((p) => p.playerId))];
}

const shortName = (team: string) => team.replace(/^\s*GSCC\s+/i, '').trim();

/** The notification, or null when the game's start time can't be read. */
export function matchReminderMessage(
  fixture: ReminderFixture,
  kind: ReminderKind
): { title: string; body: string; url: string } | null {
  const start = parseGameTime(fixture.time);
  const report = reportingMinutes(fixture);
  if (start === null || report === null) return null;
  const day = kind === 'evening' ? 'Tomorrow' : 'Today';
  return {
    title: `Reminder: ${shortName(fixture.team)} vs ${shortName(fixture.opponent)}`,
    body: `${day}: report by ${formatMinutes(report)} at ${fixture.venue}. Game starts ${formatMinutes(start)}.`,
    url: '/myfixtures',
  };
}

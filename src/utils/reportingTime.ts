/**
 * When players must be at the ground, worked out from a fixture's start time
 * and division. Used by the team announcement (/admin/availability) and the
 * match reminders, so both always give the same time.
 */

/** Minutes after midnight for "8:45 AM" or "13:00". A bare "12:45" or "1:00" is an afternoon game. Null if unreadable. */
export function parseGameTime(time: string | undefined | null): number | null {
  const m = (time || '').trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i);
  if (!m) return null;
  const hours = parseInt(m[1], 10);
  const minutes = parseInt(m[2], 10);
  if (hours > 23 || minutes > 59) return null;
  const period = m[3]?.toUpperCase();
  if (period) return (hours % 12) * 60 + minutes + (period === 'PM' ? 720 : 0);
  return (hours >= 1 && hours <= 6 ? hours + 12 : hours) * 60 + minutes;
}

/** "8:00 AM" */
export function formatMinutes(total: number): string {
  const h = Math.floor(total / 60);
  return `${h % 12 || 12}:${String(total % 60).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
}

/**
 * 8:30 AM games always report at 8:00 AM. Otherwise T40 and C2 are 60 minutes
 * before the start, everything else 45. Null if the start time is unreadable.
 */
export function reportingMinutes(fixture: { time?: string; division?: string }): number | null {
  const start = parseGameTime(fixture.time);
  if (start === null) return null;
  if (start === 8 * 60 + 30) return 8 * 60;
  const division = (fixture.division || '').toUpperCase();
  const offset = division.startsWith('T40') || division.startsWith('C2') ? 60 : 45;
  return (start - offset + 1440) % 1440;
}

/** The reporting time as text; an unreadable start time is returned as it is. */
export function computeReportingTime(fixture: { time?: string; division?: string }): string {
  const minutes = reportingMinutes(fixture);
  return minutes === null ? (fixture.time || '').trim() : formatMinutes(minutes);
}

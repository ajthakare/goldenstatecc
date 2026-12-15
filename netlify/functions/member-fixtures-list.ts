import type { Handler, HandlerEvent, HandlerContext } from '@netlify/functions';
import { sessionFromHeaders } from '../../src/middleware/auth';
import { isCurrentAdmin, isCurrentMember } from './_admin-auth';
import type { Fixture, FixtureAvailability, CoreRosterAssignment } from '../../src/types/player';
import {
  countCategorizedAvailability,
  getAvailabilityCategory,
  isTeamLeadership,
} from '../../src/utils/rosterCategories';
import { parseLocalDate, getPacificToday } from './_utils';
import { readJSON, todayString } from './_profile-stats';
import { loadSeasonsInPlay } from './_seasons';
import { derbyOpponent, oneCopyPerDerby } from '../../src/utils/derby';
import { withTelemetry } from '../../src/telemetry/server/withTelemetry';

/**
 * List upcoming fixtures for authenticated member (next 7 days only)
 * GET /.netlify/functions/member-fixtures-list
 * Requires: Member session
 * Returns: Array of fixtures for all teams with availability info;
 *          canVote is true only for the player's own roster teams
 */
const handle: Handler = async (
  event: HandlerEvent,
  context: HandlerContext
) => {
  try {
    // Validate member session
    const session = sessionFromHeaders(event.headers);
    if (!session || !(await isCurrentMember(session))) {
      return {
        statusCode: 403,
        body: JSON.stringify({ error: 'Member authentication required' }),
      };
    }

    // Get player ID from session and check admin privileges once
    const playerId = session.userId;
    const isAdmin = await isCurrentAdmin(session);

    // Calculate date range: today to +7 days (in Pacific Time)
    const today = getPacificToday();
    const sevenDaysFromNow = new Date(today);
    sevenDaysFromNow.setDate(sevenDaysFromNow.getDate() + 7);

    // Fixtures and rosters of every season in play (the active one, plus the
    // neighbouring season while two overlap). Rosters are per season, so a
    // player's teams are matched against the fixture's own season.
    const { seasons } = await loadSeasonsInPlay(todayString());
    const seasonData = await Promise.all(
      seasons.map(async (season) => {
        const [coreRoster, fixtures] = await Promise.all([
          readJSON<CoreRosterAssignment[]>('core-roster', `core-roster-${season.id}`, { strong: true }),
          readJSON<Fixture[]>('fixtures', `fixtures-${season.id}`),
        ]);
        // A season's fixtures live under its key, so that is their season
        return { season, coreRoster: coreRoster || [], fixtures: (fixtures || []).map((f) => ({ ...f, seasonId: season.id, seasonName: season.name })) };
      })
    );

    // Build per-(season, team) roster lookup for role-gated Core & Tied breakdown
    const rosterBySeasonTeam = new Map<string, Map<string, CoreRosterAssignment>>();
    for (const { season, coreRoster } of seasonData) {
      for (const assignment of coreRoster) {
        const key = `${season.id}|${assignment.teamName}`;
        let teamMap = rosterBySeasonTeam.get(key);
        if (!teamMap) {
          teamMap = new Map<string, CoreRosterAssignment>();
          rosterBySeasonTeam.set(key, teamMap);
        }
        teamMap.set(assignment.playerId, assignment);
      }
    }

    // Find player's team assignments (any roster member - core or reserve),
    // keyed "seasonId|team". These decide which fixtures the player can vote
    // on; other teams' fixtures are still listed, view-only.
    const playerTeams = new Set(
      seasonData.flatMap(({ season, coreRoster }) =>
        coreRoster.filter(r => r.playerId === playerId).map(r => `${season.id}|${r.teamName}`)
      )
    );
    const isOwn = (fixture: Fixture) => playerTeams.has(`${fixture.seasonId}|${fixture.team}`);

    const allFixtures = seasonData.flatMap((d) => d.fixtures);

    // GSCC Derby: the opponent is one of the fixture season's own teams
    const seasonTeams = new Map(seasons.map((s) => [s.id, (s.teams || []).map((t) => t.teamName)]));

    if (allFixtures.length === 0) {
      return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([]),
      };
    }

    // Filter fixtures (all teams): within next 7 days. Voting opened early by an
    // admin only extends the window for the player's own teams.
    const inWindow = allFixtures.filter(fixture => {
      const fixtureDate = parseLocalDate(fixture.date);
      fixtureDate.setHours(0, 0, 0, 0);

      return (
        fixtureDate >= today &&
        (fixtureDate <= sevenDaysFromNow ||
          (fixture.availabilityOpen === true && isOwn(fixture)))
      );
    });

    // A GSCC Derby is stored once per team: list it once, as the player's own
    // team's copy (the one they vote on), else the home team's
    const upcomingFixtures = oneCopyPerDerby(inWindow, (a, b) =>
      isOwn(a) !== isOwn(b) ? (isOwn(b) ? b : a) : b.isHomeTeam && !a.isHomeTeam ? b : a
    );

    // Player's own (votable) fixtures first, then by date
    upcomingFixtures.sort((a, b) =>
      Number(isOwn(b)) - Number(isOwn(a)) ||
      new Date(a.date).getTime() - new Date(b.date).getTime()
    );

    // Enrich fixtures with availability info (strong read so recent votes show immediately)
    const enrichedFixtures = await Promise.all(
      upcomingFixtures.map(async (fixture) => {
        const availabilityRecord = await readJSON<FixtureAvailability>(
          'fixture-availability',
          `availability-${fixture.id}`,
          { strong: true }
        );

        const teamRosterMap =
          rosterBySeasonTeam.get(`${fixture.seasonId}|${fixture.team}`) ||
          new Map<string, CoreRosterAssignment>();
        const myAssignment = teamRosterMap.get(playerId);
        // Only Admins/Super Admins and this team's Captain/Vice Captain see the Core & Tied breakdown
        const showRosterBreakdown = isAdmin || isTeamLeadership(myAssignment);

        // Find player's availability in the record
        let myAvailability: boolean | null = null;
        let submittedAt: string | null = null;
        let counts = {
          available: 0,
          unavailable: 0,
          noResponse: 0,
          coreTiedAvailable: 0,
          nonCoreTiedAvailable: 0,
        };

        if (availabilityRecord) {
          const records = availabilityRecord.playerAvailability || [];
          const playerAvail = records.find(pa => pa.playerId === playerId);

          if (playerAvail) {
            myAvailability = playerAvail.wasAvailable ?? null;
            submittedAt = playerAvail.submittedAt ?? null;
          }

          counts = countCategorizedAvailability(records, teamRosterMap);
        }

        // Only roster members of the fixture's team can vote (enforced again in member-availability-update)
        const canVote = isOwn(fixture);

        const availabilityCounts = showRosterBreakdown
          ? counts
          : {
              available: counts.available,
              unavailable: counts.unavailable,
              noResponse: counts.noResponse,
            };

        return {
          id: fixture.id,
          gameNumber: fixture.gameNumber,
          date: fixture.date,
          time: fixture.time,
          team: fixture.team,
          opponent: fixture.opponent,
          venue: fixture.venue,
          division: fixture.division,
          groundAddress: fixture.groundAddress,
          isHomeTeam: fixture.isHomeTeam,
          derbyTeam: derbyOpponent(fixture, seasonTeams.get(fixture.seasonId) || []),
          seasonName: fixture.seasonName,
          availabilityOpen: fixture.availabilityOpen ?? false,
          myAvailability,
          submittedAt,
          canVote,
          showRosterBreakdown,
          ...(showRosterBreakdown
            ? { myCategory: canVote ? getAvailabilityCategory(myAssignment) : null }
            : {}),
          availabilityCounts,
        };
      })
    );

    return {
      statusCode: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      },
      body: JSON.stringify(enrichedFixtures),
    };
  } catch (error) {
    console.error('Member fixtures list error:', error);
    return {
      statusCode: 500,
      body: JSON.stringify({
        error: 'Failed to load fixtures',
        details: error instanceof Error ? error.message : 'Unknown error',
      }),
    };
  }
};

export const handler = withTelemetry('member-fixtures-list', handle);

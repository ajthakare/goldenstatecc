import type { Handler, HandlerEvent, HandlerContext } from '@netlify/functions';
import { sessionFromHeaders } from '../../src/middleware/auth';
import { isCurrentAdmin, isCurrentMember } from './_admin-auth';
import { isListedMember, readJSON } from './_profile-stats';
import type { CoreRosterAssignment, FixtureAvailability, Player } from '../../src/types/player';
import { getAvailabilityCategory, isTeamLeadership } from '../../src/utils/rosterCategories';
import { withTelemetry } from '../../src/telemetry/server/withTelemetry';

/**
 * Get list of available players for a fixture
 * GET /.netlify/functions/fixture-available-players-get?fixtureId=xxx
 * Returns: Array of player names who marked themselves as available or selected
 * Requires: Member authentication (any authenticated user can view)
 */
const handle: Handler = async (
  event: HandlerEvent,
  context: HandlerContext
) => {
  if (event.httpMethod !== 'GET') {
    return {
      statusCode: 405,
      body: JSON.stringify({ error: 'Method not allowed' }),
    };
  }

  try {
    // Validate member session
    const session = sessionFromHeaders(event.headers);
    if (!session || !(await isCurrentMember(session))) {
      return {
        statusCode: 403,
        body: JSON.stringify({ error: 'Member authentication required' }),
      };
    }

    // Get fixtureId from query params
    const fixtureId = event.queryStringParameters?.fixtureId;

    if (!fixtureId) {
      return {
        statusCode: 400,
        body: JSON.stringify({ error: 'Missing required parameter: fixtureId' }),
      };
    }

    // Read availability with strong consistency so a vote just submitted shows
    // immediately when opening or refreshing "View Available Players".
    const [availabilityData, isAdmin] = await Promise.all([
      readJSON<FixtureAvailability>('fixture-availability', `availability-${fixtureId}`, { strong: true }),
      isCurrentAdmin(session),
    ]);

    if (!availabilityData) {
      return {
        statusCode: 200,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        },
        body: JSON.stringify({
          fixtureId,
          showRosterBreakdown: isAdmin,
          availablePlayers: [],
          totalAvailable: 0,
          ...(isAdmin
            ? { coreTiedPlayers: [], nonCoreTiedPlayers: [], coreTiedCount: 0, nonCoreTiedCount: 0 }
            : {}),
        }),
      };
    }

    // Fetch players and season core roster in parallel (strong read on roster
    // so recent Core/Tied edits from /admin/roster reflect immediately).
    const [allPlayers, seasonRoster] = await Promise.all([
      readJSON<Player[]>('players', 'players-all'),
      availabilityData.seasonId
        ? readJSON<CoreRosterAssignment[]>('core-roster', `core-roster-${availabilityData.seasonId}`, { strong: true })
        : Promise.resolve(null),
    ]);

    // Map playerId -> roster assignment for this fixture's team
    const teamRosterMap = new Map<string, CoreRosterAssignment>();
    if (seasonRoster) {
      for (const assignment of seasonRoster) {
        if (assignment.teamName === availabilityData.team) {
          teamRosterMap.set(assignment.playerId, assignment);
        }
      }
    }

    // Only Admins/Super Admins and this team's Captain/Vice Captain receive Core & Tied categorization
    const showRosterBreakdown = isAdmin || isTeamLeadership(teamRosterMap.get(session.userId));

    // Create a map of playerId to current player name
    const playerNameMap = new Map<string, string>();
    // Only members listed on /players have a profile to link to
    const listedIds = new Set((allPlayers || []).filter(isListedMember).map((pl) => pl.id));
    if (allPlayers) {
      allPlayers.forEach(player => {
        playerNameMap.set(player.id, `${player.firstName} ${player.lastName}`);
      });
    }

    const availableRecords = (availabilityData.playerAvailability || []).filter(
      p => p.wasAvailable === true
    );

    if (!showRosterBreakdown) {
      const availablePlayers = availableRecords
        .map(p => ({
          id: listedIds.has(p.playerId) ? p.playerId : undefined,
          name: playerNameMap.get(p.playerId) || p.playerName,
          status: 'available' as const,
        }))
        .sort((a, b) => a.name.localeCompare(b.name));

      return {
        statusCode: 200,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        },
        body: JSON.stringify({
          fixtureId,
          showRosterBreakdown: false,
          availablePlayers,
          totalAvailable: availablePlayers.length,
        }),
      };
    }

    const availablePlayers = availableRecords
      .map(p => {
        const assignment = teamRosterMap.get(p.playerId);
        const category = getAvailabilityCategory(assignment);
        return {
          id: listedIds.has(p.playerId) ? p.playerId : undefined,
          name: playerNameMap.get(p.playerId) || p.playerName,
          status: 'available' as const,
          category,
          isCore: Boolean(assignment?.isCore),
          isTied: Boolean(assignment?.isTied),
          isCaptain: Boolean(assignment?.isCaptain),
          isViceCaptain: Boolean(assignment?.isViceCaptain),
          isMe: p.playerId === session.userId,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));

    const coreTiedPlayers = availablePlayers.filter(p => p.category === 'coreTied');
    const nonCoreTiedPlayers = availablePlayers.filter(p => p.category === 'nonCoreTied');

    return {
      statusCode: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      },
      body: JSON.stringify({
        fixtureId,
        showRosterBreakdown: true,
        availablePlayers,
        coreTiedPlayers,
        nonCoreTiedPlayers,
        totalAvailable: availablePlayers.length,
        coreTiedCount: coreTiedPlayers.length,
        nonCoreTiedCount: nonCoreTiedPlayers.length,
      }),
    };
  } catch (error) {
    console.error('Error fetching available players:', error);
    return {
      statusCode: 500,
      body: JSON.stringify({
        error: 'Failed to fetch available players',
        details: error instanceof Error ? error.message : 'Unknown error',
      }),
    };
  }
};

export const handler = withTelemetry('fixture-available-players-get', handle);

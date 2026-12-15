import type { Handler, HandlerEvent, HandlerContext } from '@netlify/functions';
import { sessionFromHeaders } from '../../src/middleware/auth';
import { isCurrentMember } from './_admin-auth';
import { isListedMember, readJSON } from './_profile-stats';
import type { CoreRosterAssignment, FixtureAvailability, Player } from '../../src/types/player';
import { getAvailabilityCategory } from '../../src/utils/rosterCategories';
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

    // Read availability with strong consistency so a vote just submitted isn't
    // masked by edge-cached Blobs when refreshing the open drawer.
    const availabilityData = await readJSON<FixtureAvailability>(
      'fixture-availability',
      `availability-${fixtureId}`,
      { strong: true }
    );

    if (!availabilityData) {
      // No availability data yet - return empty lists
      return {
        statusCode: 200,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        },
        body: JSON.stringify({
          fixtureId,
          availablePlayers: [],
          coreTiedPlayers: [],
          nonCoreTiedPlayers: [],
          totalAvailable: 0,
          coreTiedCount: 0,
          nonCoreTiedCount: 0,
        }),
      };
    }

    // Fetch players and season core roster in parallel (strong read on roster
    // so recent Core/Tied changes from /admin/roster show up immediately).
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

    // Create a map of playerId to current player name
    const playerNameMap = new Map<string, string>();
    // Only members listed on /players have a profile to link to
    const listedIds = new Set((allPlayers || []).filter(isListedMember).map((pl) => pl.id));
    if (allPlayers) {
      allPlayers.forEach(player => {
        playerNameMap.set(player.id, `${player.firstName} ${player.lastName}`);
      });
    }

    // Only show players who marked their availability as true
    // Both members and admins use wasAvailable field (not the separate availability field)
    const availablePlayers = (availabilityData.playerAvailability || [])
      .filter(p => p.wasAvailable === true)
      .map(p => {
        const assignment = teamRosterMap.get(p.playerId);
        const category = getAvailabilityCategory(assignment);
        return {
          id: listedIds.has(p.playerId) ? p.playerId : undefined,
          name: playerNameMap.get(p.playerId) || p.playerName, // Use current name or fallback to cached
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

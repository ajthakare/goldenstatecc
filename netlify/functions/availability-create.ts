import { Handler, HandlerEvent, HandlerContext } from '@netlify/functions';
import { getStore } from '@netlify/blobs';
import { sessionFromHeaders } from '../../src/middleware/auth';
import { isCurrentAdmin } from './_admin-auth';
import { addAuditLog } from '../../src/utils/auditLog';
import type { FixtureAvailability, CoreRosterAssignment, Player, Season } from '../../src/types/player';
import { readJSON, todayString } from './_profile-stats';
import { findFixture, loadSeasonsInPlay } from './_seasons';
import { randomUUID } from 'crypto';
import { setJSONIf } from './_blobs';
import { availabilityKey, availabilityStore, upsertAvailabilityIndex } from './_availability';
import { withTelemetry } from '../../src/telemetry/server/withTelemetry';

function existingResponse(record: FixtureAvailability) {
  return {
    statusCode: 200,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ success: true, data: record, existed: true }),
  };
}

/**
 * Get or create the availability record for a fixture
 * POST /api/availability-create
 * Requires: Valid admin session
 * Body: { fixtureId, seasonId? } — without seasonId, the fixture is looked up
 *       in the seasons in play (active, plus the neighbouring season)
 * Returns: { success, data: FixtureAvailability, existed } — 201 when this call
 *          created it, 200 with the stored record when it already existed (another
 *          tab, the app or a member's vote got there first). Created with
 *          onlyIfNew, so two calls at once never overwrite each other.
 */
const handle: Handler = async (
  event: HandlerEvent,
  context: HandlerContext
) => {
  try {
    // Validate admin session
    const session = sessionFromHeaders(event.headers);

    if (!session) {
      return {
        statusCode: 401,
        body: JSON.stringify({ error: 'Unauthorized' }),
      };
    }

    // Admin endpoint: a valid member session isn't enough
    if (!(await isCurrentAdmin(session))) {
      return {
        statusCode: 403,
        body: JSON.stringify({ error: 'Admin access required' }),
      };
    }

    // Only POST method allowed
    if (event.httpMethod !== 'POST') {
      return {
        statusCode: 405,
        body: JSON.stringify({ error: 'Method not allowed' }),
      };
    }

    // Parse request body
    const body = JSON.parse(event.body || '{}');
    const { fixtureId, seasonId } = body;

    // Validate required fields
    if (!fixtureId) {
      return {
        statusCode: 400,
        body: JSON.stringify({ error: 'Missing required field: fixtureId' }),
      };
    }

    // Get stores
    const store = availabilityStore();

    const coreRosterStore = getStore({
      name: 'core-roster',
      siteID: process.env.SITE_ID || '',
      token: process.env.NETLIFY_AUTH_TOKEN || '',
    });

    const playersStore = getStore({
      name: 'players',
      siteID: process.env.SITE_ID || '',
      token: process.env.NETLIFY_AUTH_TOKEN || '',
    });

    // Find the fixture in the season the admin is viewing, or else in the
    // seasons in play (the old season's last games are still open for
    // availability after the next season becomes active)
    let seasonsToSearch: Season[];
    if (seasonId) {
      const seasons = await readJSON<Season[]>('seasons', 'seasons-list');
      seasonsToSearch = (seasons || []).filter((s) => s.id === seasonId);
    } else {
      seasonsToSearch = (await loadSeasonsInPlay(todayString())).seasons;
    }
    const fixture = await findFixture(seasonsToSearch, fixtureId);

    if (!fixture) {
      return {
        statusCode: 404,
        body: JSON.stringify({ error: 'Fixture not found' }),
      };
    }

    // Already there: hand it back rather than failing
    const existingAvailability = await store.get(availabilityKey(fixtureId), { type: 'json' });
    if (existingAvailability) {
      return existingResponse(existingAvailability as FixtureAvailability);
    }

    // Get all roster players for the team in this season
    const coreRosterKey = `core-roster-${fixture.seasonId}`;
    const coreRoster =
      (await coreRosterStore.get(coreRosterKey, {
        type: 'json',
      })) as CoreRosterAssignment[] | null;

    const rosterPlayers =
      coreRoster?.filter(
        (assignment) => assignment.teamName === fixture.team
      ) || [];

    // Get player details
    const allPlayers =
      (await playersStore.get('players-all', { type: 'json' })) as Player[] | null;

    if (!allPlayers) {
      return {
        statusCode: 500,
        body: JSON.stringify({ error: 'Failed to load players' }),
      };
    }

    // Initialize player availability records for active roster players only
    const playerAvailability = rosterPlayers
      .filter((rosterPlayer) => {
        const player = allPlayers.find((p) => p.id === rosterPlayer.playerId);
        return player && player.isActive; // Only include active players
      })
      .map((rosterPlayer) => {
        return {
          playerId: rosterPlayer.playerId,
          playerName: rosterPlayer.playerName,
          wasAvailable: false,
          wasSelected: false,
          duties: [],
          lastUpdated: new Date().toISOString(),
        };
      });

    // Create availability record
    const availability: FixtureAvailability = {
      id: randomUUID(),
      fixtureId: fixture.id,
      seasonId: fixture.seasonId,
      gameNumber: fixture.gameNumber,
      date: fixture.date,
      team: fixture.team,
      opponent: fixture.opponent,
      venue: fixture.venue,
      playerAvailability,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      updatedBy: session.username,
    };

    // Save only if nobody created it since the check above; if someone did, theirs wins
    const { modified } = await setJSONIf(store, availabilityKey(fixtureId), availability, { onlyIfNew: true });
    if (!modified) {
      const winner = (await store.get(availabilityKey(fixtureId), { type: 'json' })) as FixtureAvailability | null;
      if (winner) return existingResponse(winner);
    }

    // Update availability index for quick lookups (one entry per fixture)
    await upsertAvailabilityIndex(store, fixture.seasonId, {
      fixtureId: fixture.id,
      gameNumber: fixture.gameNumber,
      date: fixture.date,
      team: fixture.team,
      opponent: fixture.opponent,
      venue: fixture.venue,
    });

    await addAuditLog(
      session.username,
      'availability_create',
      `Opened availability tracking for ${fixture.gameNumber} (${fixture.team} vs ${fixture.opponent})`,
      fixture.gameNumber,
      { seasonId: fixture.seasonId, fixtureId, rosterSize: playerAvailability.length }
    );

    return {
      statusCode: 201,
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        success: true,
        data: availability,
        existed: false,
      }),
    };
  } catch (error) {
    console.error('Error creating availability record:', error);
    return {
      statusCode: 500,
      body: JSON.stringify({
        error: 'Failed to create availability record',
        details: error instanceof Error ? error.message : 'Unknown error',
      }),
    };
  }
};

export const handler = withTelemetry('availability-create', handle);

import type { Handler, HandlerEvent, HandlerContext } from '@netlify/functions';
import { sessionFromHeaders } from '../../src/middleware/auth';
import { canAccessFinance, isCurrentSuperAdmin } from './_admin-auth';
import {
  computeBudgetTotals,
  computePendingUmpiring,
  computePlayerDuesSummary,
  computeSeasonOverview,
  createEmptySeasonFinanceDoc,
} from '../../src/utils/finance';
import {
  inferPreviousSeasonId,
  jsonResponse,
  loadAllSeasonFinanceDocs,
  loadFinanceIndex,
  loadSeasonClubContext,
  loadSeasonsList,
} from './_finance';
import { withTelemetry } from '../../src/telemetry/server/withTelemetry';

/**
 * Hydrate the complete /admin/finance workspace for a season in one parallelized call.
 * GET /.netlify/functions/finance-season-get?seasonId=<optional>
 * Access: Super Admin OR Admin with Treasurer club role.
 */
const handle: Handler = async (event: HandlerEvent, _context: HandlerContext) => {
  if (event.httpMethod !== 'GET') {
    return jsonResponse(405, { error: 'Method not allowed' });
  }

  const session = sessionFromHeaders(event.headers);
  if (!session) return jsonResponse(401, { error: 'Unauthorized' });
  if (!(await canAccessFinance(session))) {
    return jsonResponse(403, { error: 'Forbidden: Finance access is limited to Super Admins and Treasurer' });
  }

  try {
    const [{ seasons, activeSeason }, index, isSuperAdmin] = await Promise.all([
      loadSeasonsList(),
      loadFinanceIndex(),
      isCurrentSuperAdmin(session),
    ]);

    if (seasons.length === 0) {
      return jsonResponse(200, {
        seasons: [],
        activeSeasonId: null,
        isSuperAdmin,
        doc: null,
      });
    }

    const requestedId = event.queryStringParameters?.seasonId;
    const selectedSeason =
      (requestedId ? seasons.find((s) => s.id === requestedId) : null) ||
      activeSeason ||
      seasons[0];

    const [allDocsById, clubCtx] = await Promise.all([
      loadAllSeasonFinanceDocs(seasons, index, { strong: true }),
      loadSeasonClubContext(selectedSeason.id),
    ]);

    const defaultPrevId = inferPreviousSeasonId(seasons, selectedSeason.id);
    const doc =
      allDocsById[selectedSeason.id] ||
      createEmptySeasonFinanceDoc(selectedSeason.id, selectedSeason.name, {
        previousSeasonId: defaultPrevId,
      });

    // Ensure the selected doc is in the map for overview computation
    const docsMap = { ...allDocsById, [selectedSeason.id]: doc };
    const teams = (selectedSeason.teams || []).map((t) => t.teamName).filter(Boolean);

    const overview = computeSeasonOverview(doc, docsMap, teams, clubCtx.gamesPlayedByPlayer);
    const budgetComputed = computeBudgetTotals(doc.budget, teams);
    const duesComputed = Object.values(doc.dues || {})
      .map((d) => {
        const games = d.playerId ? clubCtx.gamesPlayedByPlayer[d.playerId] || 0 : 0;
        return computePlayerDuesSummary(d, games, doc.defaults);
      })
      .sort((a, b) => a.playerName.localeCompare(b.playerName));

    const pendingUmpiring = computePendingUmpiring(
      clubCtx.fixtures,
      clubCtx.duties,
      doc.ledger,
      clubCtx.players
    );

    const seasonsSummary = [...seasons]
      .sort((a, b) => (b.startDate || '').localeCompare(a.startDate || ''))
      .map((s) => {
        const d = allDocsById[s.id];
        return {
          id: s.id,
          name: s.name,
          startDate: s.startDate,
          endDate: s.endDate,
          isActive: s.isActive,
          teams: (s.teams || []).map((t) => t.teamName),
          financeStatus: d?.status || 'open',
          previousSeasonId: d?.previousSeasonId ?? inferPreviousSeasonId(seasons, s.id),
          hasFinanceData: !!d,
        };
      });

    // Lightweight player pool for roster import & CSV fuzzy matching (no password hashes)
    const rosterPlayers = clubCtx.players
      .filter((p) => !p.accountDeletedAt)
      .map((p) => ({
        id: p.id,
        firstName: p.firstName,
        lastName: p.lastName,
        name: `${p.firstName} ${p.lastName}`.trim(),
        isActive: p.isActive,
        registrationStatus: p.registrationStatus,
        coreTeams: clubCtx.coreRoster
          .filter((r) => r.playerId === p.id && r.isCore)
          .map((r) => r.teamName),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    return jsonResponse(200, {
      isSuperAdmin,
      activeSeasonId: activeSeason?.id || selectedSeason.id,
      selectedSeason: {
        id: selectedSeason.id,
        name: selectedSeason.name,
        startDate: selectedSeason.startDate,
        endDate: selectedSeason.endDate,
        isActive: selectedSeason.isActive,
        teams,
      },
      seasons: seasonsSummary,
      doc,
      overview,
      budgetComputed,
      duesComputed,
      pendingUmpiring,
      rosterPlayers,
      gamesPlayedByPlayer: clubCtx.gamesPlayedByPlayer,
    });
  } catch (error) {
    console.error('finance-season-get error:', error);
    return jsonResponse(500, {
      error: 'Failed to load finance data',
      details: error instanceof Error ? error.message : 'Unknown error',
    });
  }
};

export const handler = withTelemetry('finance-season-get', handle);

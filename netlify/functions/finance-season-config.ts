import type { Handler, HandlerEvent, HandlerContext } from '@netlify/functions';
import { sessionFromHeaders } from '../../src/middleware/auth';
import { addAuditLog } from '../../src/utils/auditLog';
import { canAccessFinance, isCurrentSuperAdmin } from './_admin-auth';
import {
  computeSeasonOverview,
  formatCents,
  normalizeIsoDate,
  wouldCreateSeasonCycle,
} from '../../src/utils/finance';
import {
  inferPreviousSeasonId,
  jsonResponse,
  loadAllSeasonFinanceDocs,
  loadFinanceIndex,
  loadSeasonsList,
  parseJsonBody,
  updateSeasonFinanceDoc,
} from './_finance';
import { withTelemetry } from '../../src/telemetry/server/withTelemetry';

/**
 * Update season finance settings: fee defaults, carry-forward chain, BofA checkpoint,
 * or Close/Lock & Super-Admin Unlock transitions.
 * POST /.netlify/functions/finance-season-config
 */
const handle: Handler = async (event: HandlerEvent, _context: HandlerContext) => {
  if (event.httpMethod !== 'POST') {
    return jsonResponse(405, { error: 'Method not allowed' });
  }

  const session = sessionFromHeaders(event.headers);
  if (!session) return jsonResponse(401, { error: 'Unauthorized' });
  if (!(await canAccessFinance(session))) {
    return jsonResponse(403, { error: 'Forbidden: Finance access required' });
  }

  const body = parseJsonBody(event.body);
  if (!body) {
    return jsonResponse(400, { error: 'Invalid JSON request body' });
  }

  try {
    const { seasonId, action } = body;
    if (!seasonId || typeof seasonId !== 'string') {
      return jsonResponse(400, { error: 'seasonId is required' });
    }

    const { seasons } = await loadSeasonsList();
    const season = seasons.find((s) => s.id === seasonId);
    if (!season) return jsonResponse(404, { error: 'Season not found' });

    const actor = session.username || session.email || 'admin';
    const now = new Date().toISOString();
    const defaultPrev = inferPreviousSeasonId(seasons, seasonId);

    if (action === 'update_defaults') {
      const fullTimeFeeCents = Math.round(Number(body.fullTimeFeeCents));
      const partTimeGameFeeCents = Math.round(Number(body.partTimeGameFeeCents));
      if (!Number.isFinite(fullTimeFeeCents) || fullTimeFeeCents < 0 || !Number.isFinite(partTimeGameFeeCents) || partTimeGameFeeCents < 0) {
        return jsonResponse(400, { error: 'Valid non-negative fee amounts are required' });
      }

      const saved = await updateSeasonFinanceDoc(
        seasonId,
        season.name,
        (doc) => {
          if (doc.status === 'closed') throw new Error('Season is closed. Unlock to change fee defaults.');
          const before = { ...doc.defaults };
          const after = { fullTimeFeeCents, partTimeGameFeeCents };

          // Propagate new fullTimeFeeCents to existing full_time rows still at the old default
          const nextDues = { ...doc.dues };
          let syncedCount = 0;
          if (before.fullTimeFeeCents !== fullTimeFeeCents) {
            for (const [id, rec] of Object.entries(nextDues)) {
              if (rec.tier === 'full_time' && rec.expectedFeeCents === before.fullTimeFeeCents) {
                nextDues[id] = { ...rec, expectedFeeCents: fullTimeFeeCents, updatedAt: now, updatedBy: actor };
                syncedCount++;
              }
            }
          }

          return {
            ...doc,
            defaults: after,
            dues: nextDues,
            seasonHistory: [
              ...doc.seasonHistory,
              {
                at: now,
                by: actor,
                action: 'updated',
                summary: `Updated defaults: FT ${formatCents(fullTimeFeeCents)}, PT ${formatCents(partTimeGameFeeCents)}/game${syncedCount ? ` (updated ${syncedCount} FT player row${syncedCount === 1 ? '' : 's'})` : ''}`,
                before,
                after,
              },
            ],
          };
        },
        defaultPrev
      );

      await addAuditLog(actor, 'finance_config_update', `Updated fee defaults for ${season.name}`, seasonId);
      return jsonResponse(200, { success: true, doc: saved });
    }

    if (action === 'update_chain') {
      const previousSeasonId = body.previousSeasonId ? String(body.previousSeasonId) : null;
      if (previousSeasonId && !seasons.some((s) => s.id === previousSeasonId)) {
        return jsonResponse(400, { error: 'Previous season not found' });
      }
      const index = await loadFinanceIndex();
      const allDocs = await loadAllSeasonFinanceDocs(seasons, index, { strong: true });
      if (wouldCreateSeasonCycle(seasonId, previousSeasonId, allDocs)) {
        return jsonResponse(400, { error: 'Invalid previousSeasonId: would create a circular carry-forward chain' });
      }
      const overrideVal =
        body.openingBalanceOverrideCents === null || body.openingBalanceOverrideCents === undefined || body.openingBalanceOverrideCents === ''
          ? null
          : Math.round(Number(body.openingBalanceOverrideCents));
      if (overrideVal !== null && !Number.isFinite(overrideVal)) {
        return jsonResponse(400, { error: 'Invalid openingBalanceOverrideCents' });
      }

      const saved = await updateSeasonFinanceDoc(
        seasonId,
        season.name,
        (doc) => {
          if (doc.status === 'closed') throw new Error('Season is closed. Unlock to edit carry-forward link.');
          const before = {
            previousSeasonId: doc.previousSeasonId,
            openingBalanceOverrideCents: doc.openingBalanceOverrideCents,
          };
          const prevDoc = previousSeasonId ? allDocs[previousSeasonId] : undefined;
          const nextLockedOpening =
            previousSeasonId && prevDoc?.status === 'closed' && prevDoc.closedClosingBalanceCents != null
              ? prevDoc.closedClosingBalanceCents
              : null;
          const next = {
            ...doc,
            previousSeasonId,
            openingBalanceOverrideCents: previousSeasonId ? null : overrideVal,
            lockedOpeningBalanceCents: nextLockedOpening,
          };
          return {
            ...next,
            seasonHistory: [
              ...doc.seasonHistory,
              {
                at: now,
                by: actor,
                action: 'updated',
                summary: previousSeasonId
                  ? `Linked carry-forward to previous season ${previousSeasonId}`
                  : `Set manual opening balance to ${formatCents(overrideVal ?? 0)}`,
                before,
                after: {
                  previousSeasonId: next.previousSeasonId,
                  openingBalanceOverrideCents: next.openingBalanceOverrideCents,
                },
              },
            ],
          };
        },
        defaultPrev
      );

      await addAuditLog(actor, 'finance_chain_update', `Updated carry-forward chain for ${season.name}`, seasonId);
      return jsonResponse(200, { success: true, doc: saved });
    }

    if (action === 'verify_bofa') {
      const balanceCents = Math.round(Number(body.balanceCents));
      const verifiedDate = normalizeIsoDate(body.verifiedDate, now.slice(0, 10));
      const note = typeof body.note === 'string' ? body.note.trim() : undefined;
      if (!Number.isFinite(balanceCents)) {
        return jsonResponse(400, { error: 'Valid BofA balance is required' });
      }

      const saved = await updateSeasonFinanceDoc(
        seasonId,
        season.name,
        (doc) => ({
          ...doc,
          bofaVerified: {
            balanceCents,
            verifiedDate,
            note,
            updatedAt: now,
            updatedBy: actor,
          },
          seasonHistory: [
            ...doc.seasonHistory,
            {
              at: now,
              by: actor,
              action: 'verified',
              summary: `Verified BofA balance: ${formatCents(balanceCents)} on ${verifiedDate}${note ? ` (${note})` : ''}`,
            },
          ],
        }),
        defaultPrev
      );

      await addAuditLog(actor, 'finance_bofa_verified', `Verified BofA balance ${formatCents(balanceCents)} for ${season.name}`, seasonId);
      return jsonResponse(200, { success: true, doc: saved });
    }

    if (action === 'close_season') {
      const index = await loadFinanceIndex();
      const allDocs = await loadAllSeasonFinanceDocs(seasons, index, { strong: true });
      const teams = (season.teams || []).map((t) => t.teamName);

      let frozenClosingCents = 0;
      const saved = await updateSeasonFinanceDoc(
        seasonId,
        season.name,
        (doc) => {
          if (doc.status === 'closed') throw new Error('Season is already closed');
          // Prevent closing a successor season while its linked previous season is still open.
          // A previous season with no finance record (e.g. before the club started using Finance)
          // has nothing to carry forward, so it counts as closed at $0 / the manual opening balance.
          if (doc.previousSeasonId) {
            const prevDoc = allDocs[doc.previousSeasonId];
            if (prevDoc && prevDoc.status !== 'closed') {
              const prevName =
                prevDoc?.seasonName ||
                seasons.find((s) => s.id === doc.previousSeasonId)?.name ||
                doc.previousSeasonId;
              throw new Error(
                `Cannot close "${season.name}" while linked previous season "${prevName}" is still open. Close "${prevName}" first or unlink carry-forward.`
              );
            }
          }
          const overview = computeSeasonOverview(doc, { ...allDocs, [seasonId]: doc }, teams);
          frozenClosingCents = overview.closingBalanceCents;
          return {
            ...doc,
            status: 'closed',
            lockedOpeningBalanceCents: overview.openingBalanceCents,
            closedClosingBalanceCents: overview.closingBalanceCents,
            closedAt: now,
            closedBy: actor,
            seasonHistory: [
              ...doc.seasonHistory,
              {
                at: now,
                by: actor,
                action: 'locked',
                summary: `Closed & locked season. Opening: ${formatCents(overview.openingBalanceCents)}, Closing: ${formatCents(overview.closingBalanceCents)}`,
              },
            ],
          };
        },
        defaultPrev
      );

      // Snapshot lockedOpeningBalanceCents onto any open successor season still pointing to this season
      const successors = Object.values(allDocs).filter((d) => d.previousSeasonId === seasonId && d.status === 'open');
      for (const succ of successors) {
        await updateSeasonFinanceDoc(succ.seasonId, succ.seasonName, (d) => {
          if (d.previousSeasonId !== seasonId || d.status !== 'open') return null;
          return {
            ...d,
            lockedOpeningBalanceCents: frozenClosingCents,
            seasonHistory: [
              ...d.seasonHistory,
              {
                at: now,
                by: actor,
                action: 'updated',
                summary: `Snapshotted opening carry-forward ${formatCents(frozenClosingCents)} from closed season ${season.name}`,
              },
            ],
          };
        });
      }

      await addAuditLog(actor, 'finance_season_closed', `Closed finance season ${season.name} at ${formatCents(frozenClosingCents)}`, seasonId);
      return jsonResponse(200, { success: true, doc: saved });
    }

    if (action === 'unlock_season') {
      if (!(await isCurrentSuperAdmin(session))) {
        return jsonResponse(403, { error: 'Only Super Admins can unlock a closed finance season' });
      }
      const reason = String(body.reason || '').trim();
      if (!reason) {
        return jsonResponse(400, { error: 'A reason is required to unlock a closed season' });
      }

      const index = await loadFinanceIndex();
      const allDocs = await loadAllSeasonFinanceDocs(seasons, index, { strong: true });

      const saved = await updateSeasonFinanceDoc(
        seasonId,
        season.name,
        (doc) => {
          if (doc.status !== 'closed') throw new Error('Season is already open');
          const prevDoc = doc.previousSeasonId ? allDocs[doc.previousSeasonId] : undefined;
          const nextLockedOpening =
            prevDoc?.status === 'closed' && prevDoc.closedClosingBalanceCents != null
              ? prevDoc.closedClosingBalanceCents
              : null;
          return {
            ...doc,
            status: 'open',
            lockedOpeningBalanceCents: nextLockedOpening,
            closedClosingBalanceCents: null,
            seasonHistory: [
              ...doc.seasonHistory,
              {
                at: now,
                by: actor,
                action: 'unlocked',
                summary: `Unlocked closed season: ${reason}`,
              },
            ],
          };
        },
        defaultPrev
      );

      // Clear locked opening snapshot on open successor seasons still pointing to this season so they resume live chaining
      for (const succ of Object.values(allDocs).filter((d) => d.previousSeasonId === seasonId && d.status === 'open')) {
        await updateSeasonFinanceDoc(succ.seasonId, succ.seasonName, (d) => {
          if (d.previousSeasonId !== seasonId || d.status !== 'open') return null;
          return {
            ...d,
            lockedOpeningBalanceCents: null,
          };
        });
      }

      await addAuditLog(actor, 'finance_season_unlocked', `Unlocked finance season ${season.name}: ${reason}`, seasonId);
      return jsonResponse(200, { success: true, doc: saved });
    }

    return jsonResponse(400, { error: `Unknown action: ${String(action)}` });
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Failed to update finance config';
    const isClientErr = /closed|open|already|required|cannot/i.test(msg);
    return jsonResponse(isClientErr ? 400 : 500, { error: msg });
  }
};

export const handler = withTelemetry('finance-season-config', handle);

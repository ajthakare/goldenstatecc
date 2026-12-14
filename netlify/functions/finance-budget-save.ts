import type { Handler, HandlerEvent, HandlerContext } from '@netlify/functions';
import { sessionFromHeaders } from '../../src/middleware/auth';
import type { BudgetLineItem } from '../../src/types/finance';
import { addAuditLog } from '../../src/utils/auditLog';
import { isValidDebitCategory } from '../../src/utils/finance';
import { canAccessFinance } from './_admin-auth';
import {
  getOwnEntry,
  inferPreviousSeasonId,
  isSafeRecordKey,
  jsonResponse,
  loadSeasonFinanceDoc,
  loadSeasonsList,
  parseJsonBody,
  updateSeasonFinanceDoc,
} from './_finance';
import { withTelemetry } from '../../src/telemetry/server/withTelemetry';

function parseFiniteNonNegativeNumber(raw: unknown, fieldName: string): number {
  if (raw === null || raw === undefined || raw === '') return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`Invalid ${fieldName}: must be a finite non-negative number`);
  }
  return n;
}

/**
 * Save or clone the Pre-Season Budget Planner for a season.
 * POST /.netlify/functions/finance-budget-save
 * Body:
 *   - { seasonId, action: 'save', items, expectedSponsorshipCents, carryForwardOffsetCents }
 *   - { seasonId, action: 'clone', sourceSeasonId }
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
    const { seasonId, action = 'save' } = body;
    if (!seasonId || typeof seasonId !== 'string') {
      return jsonResponse(400, { error: 'seasonId is required' });
    }

    const { seasons } = await loadSeasonsList();
    const season = seasons.find((s) => s.id === seasonId);
    if (!season) return jsonResponse(404, { error: 'Season not found' });

    const actor = session.username || session.email || 'admin';
    const now = new Date().toISOString();
    const defaultPrev = inferPreviousSeasonId(seasons, seasonId);
    const targetTeams = (season.teams || []).map((t) => t.teamName);
    const targetTeamList = targetTeams.length > 0 ? targetTeams : ['All Teams'];

    if (action === 'clone') {
      const sourceSeasonId = String(body.sourceSeasonId || '');
      if (!sourceSeasonId) return jsonResponse(400, { error: 'sourceSeasonId is required' });
      const sourceDoc = await loadSeasonFinanceDoc(sourceSeasonId);
      if (!sourceDoc || !sourceDoc.budget?.items?.length) {
        return jsonResponse(404, { error: 'Source season has no budget items to clone' });
      }

      let prunedOrphanedTeams = false;
      const clonedItems: BudgetLineItem[] = sourceDoc.budget.items.map((item) => {
        let remappedTeamAmounts: Record<string, number> | undefined;
        if (item.allocationMode === 'per_team') {
          remappedTeamAmounts = {};
          const sourceMap = item.teamAmountsCents || {};
          for (const t of targetTeamList) {
            remappedTeamAmounts[t] = Math.max(0, Math.round(getOwnEntry(sourceMap, t) ?? 0));
          }
          for (const [k, v] of Object.entries(sourceMap)) {
            if (!targetTeamList.includes(k) && v) {
              prunedOrphanedTeams = true;
            }
          }
        }
        return {
          ...item,
          id: crypto.randomUUID(),
          teamAmountsCents: remappedTeamAmounts,
        };
      });

      const expectedSponsorshipCents = Math.max(
        0,
        Math.round(parseFiniteNonNegativeNumber(sourceDoc.budget.expectedSponsorshipCents, 'expectedSponsorshipCents'))
      );

      const saved = await updateSeasonFinanceDoc(
        seasonId,
        season.name,
        (doc) => {
          if (doc.status === 'closed') throw new Error('Season is closed. Unlock before editing budget.');
          return {
            ...doc,
            budget: {
              items: clonedItems,
              expectedSponsorshipCents,
              carryForwardOffsetCents: 0,
              updatedAt: now,
              updatedBy: actor,
            },
            seasonHistory: [
              ...doc.seasonHistory,
              {
                at: now,
                by: actor,
                action: 'imported',
                summary: `Cloned ${clonedItems.length} budget item(s) from ${sourceDoc.seasonName}${prunedOrphanedTeams ? ' (aligned per-team splits to current season teams)' : ''}`,
              },
            ],
          };
        },
        defaultPrev
      );

      await addAuditLog(actor, 'finance_budget_clone', `Cloned budget from ${sourceDoc.seasonName} to ${season.name}`, seasonId);
      return jsonResponse(200, { success: true, prunedOrphanedTeams, doc: saved });
    }

    if (!Array.isArray(body.items)) {
      return jsonResponse(400, { error: 'items must be an array' });
    }

    const sanitizedItems: BudgetLineItem[] = [];
    for (const raw of body.items) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return jsonResponse(400, { error: 'Each budget item must be an object' });
      }
      const description = String(raw.description || '').trim();
      if (!description) continue;
      const category = isValidDebitCategory(String(raw.category || ''))
        ? raw.category
        : 'other_debit';
      const qty = parseFiniteNonNegativeNumber(raw.qty, 'qty');
      const unitPriceCents = Math.round(parseFiniteNonNegativeNumber(raw.unitPriceCents, 'unitPriceCents'));
      const allocationMode = raw.allocationMode === 'per_team' ? 'per_team' : 'all_teams';

      let teamAmountsCents: Record<string, number> | undefined;
      if (allocationMode === 'per_team' && raw.teamAmountsCents && typeof raw.teamAmountsCents === 'object' && !Array.isArray(raw.teamAmountsCents)) {
        teamAmountsCents = {};
        for (const [k, v] of Object.entries(raw.teamAmountsCents)) {
          if (!isSafeRecordKey(k)) {
            return jsonResponse(400, { error: `Invalid team key "${String(k)}"` });
          }
          teamAmountsCents[k] = Math.round(parseFiniteNonNegativeNumber(v, `teamAmountsCents.${k}`));
        }
      }

      sanitizedItems.push({
        id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : crypto.randomUUID(),
        category,
        description,
        qty,
        unitPriceCents,
        allocationMode,
        teamAmountsCents,
        notes: typeof raw.notes === 'string' && raw.notes.trim() ? raw.notes.trim() : undefined,
      });
    }

    const expectedSponsorshipCents = Math.round(
      parseFiniteNonNegativeNumber(body.expectedSponsorshipCents, 'expectedSponsorshipCents')
    );
    const carryForwardOffsetCents = Math.round(
      parseFiniteNonNegativeNumber(body.carryForwardOffsetCents, 'carryForwardOffsetCents')
    );

    const saved = await updateSeasonFinanceDoc(
      seasonId,
      season.name,
      (doc) => {
        if (doc.status === 'closed') throw new Error('Season is closed. Unlock before editing budget.');
        return {
          ...doc,
          budget: {
            items: sanitizedItems,
            expectedSponsorshipCents,
            carryForwardOffsetCents,
            updatedAt: now,
            updatedBy: actor,
          },
          seasonHistory: [
            ...doc.seasonHistory,
            {
              at: now,
              by: actor,
              action: 'updated',
              summary: `Saved budget (${sanitizedItems.length} line item${sanitizedItems.length === 1 ? '' : 's'})`,
            },
          ],
        };
      },
      defaultPrev
    );

    await addAuditLog(actor, 'finance_budget_save', `Saved budget for ${season.name} (${sanitizedItems.length} items)`, seasonId);
    return jsonResponse(200, { success: true, doc: saved });
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Failed to save budget';
    return jsonResponse(/closed|required|invalid/i.test(msg) ? 400 : 500, { error: msg });
  }
};

export const handler = withTelemetry('finance-budget-save', handle);

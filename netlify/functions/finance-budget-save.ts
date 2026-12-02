import type { Handler, HandlerEvent, HandlerContext } from '@netlify/functions';
import { sessionFromHeaders } from '../../src/middleware/auth';
import type { BudgetLineItem } from '../../src/types/finance';
import { addAuditLog } from '../../src/utils/auditLog';
import { isValidDebitCategory } from '../../src/utils/finance';
import { canAccessFinance } from './_admin-auth';
import {
  inferPreviousSeasonId,
  jsonResponse,
  loadSeasonFinanceDoc,
  loadSeasonsList,
  updateSeasonFinanceDoc,
} from './_finance';

/**
 * Save or clone the Pre-Season Budget Planner for a season.
 * POST /.netlify/functions/finance-budget-save
 * Body:
 *   - { seasonId, action: 'save', items, expectedSponsorshipCents, carryForwardOffsetCents }
 *   - { seasonId, action: 'clone', sourceSeasonId }
 */
export const handler: Handler = async (event: HandlerEvent, _context: HandlerContext) => {
  if (event.httpMethod !== 'POST') {
    return jsonResponse(405, { error: 'Method not allowed' });
  }

  const session = sessionFromHeaders(event.headers);
  if (!session) return jsonResponse(401, { error: 'Unauthorized' });
  if (!(await canAccessFinance(session))) {
    return jsonResponse(403, { error: 'Forbidden: Finance access required' });
  }

  try {
    const body = JSON.parse(event.body || '{}');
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

    if (action === 'clone') {
      const sourceSeasonId = String(body.sourceSeasonId || '');
      if (!sourceSeasonId) return jsonResponse(400, { error: 'sourceSeasonId is required' });
      const sourceDoc = await loadSeasonFinanceDoc(sourceSeasonId);
      if (!sourceDoc || !sourceDoc.budget?.items?.length) {
        return jsonResponse(404, { error: 'Source season has no budget items to clone' });
      }

      const clonedItems: BudgetLineItem[] = sourceDoc.budget.items.map((item) => ({
        ...item,
        id: crypto.randomUUID(),
        teamAmountsCents: item.teamAmountsCents ? { ...item.teamAmountsCents } : undefined,
      }));

      const saved = await updateSeasonFinanceDoc(
        seasonId,
        season.name,
        (doc) => {
          if (doc.status === 'closed') throw new Error('Season is closed. Unlock before editing budget.');
          return {
            ...doc,
            budget: {
              items: clonedItems,
              expectedSponsorshipCents: sourceDoc.budget.expectedSponsorshipCents || 0,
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
                summary: `Cloned ${clonedItems.length} budget item(s) from ${sourceDoc.seasonName}`,
              },
            ],
          };
        },
        defaultPrev
      );

      await addAuditLog(actor, 'finance_budget_clone', `Cloned budget from ${sourceDoc.seasonName} to ${season.name}`, seasonId);
      return jsonResponse(200, { success: true, doc: saved });
    }

    if (!Array.isArray(body.items)) {
      return jsonResponse(400, { error: 'items must be an array' });
    }

    const sanitizedItems: BudgetLineItem[] = [];
    for (const raw of body.items) {
      const description = String(raw.description || '').trim();
      if (!description) continue;
      const category = isValidDebitCategory(String(raw.category || ''))
        ? raw.category
        : 'other_debit';
      const qty = Math.max(0, Number(raw.qty) || 0);
      const unitPriceCents = Math.max(0, Math.round(Number(raw.unitPriceCents) || 0));
      const allocationMode = raw.allocationMode === 'per_team' ? 'per_team' : 'all_teams';

      let teamAmountsCents: Record<string, number> | undefined;
      if (allocationMode === 'per_team' && raw.teamAmountsCents && typeof raw.teamAmountsCents === 'object') {
        teamAmountsCents = {};
        for (const [k, v] of Object.entries(raw.teamAmountsCents)) {
          teamAmountsCents[k] = Math.max(0, Math.round(Number(v) || 0));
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

    const expectedSponsorshipCents = Math.max(0, Math.round(Number(body.expectedSponsorshipCents) || 0));
    const carryForwardOffsetCents = Math.max(0, Math.round(Number(body.carryForwardOffsetCents) || 0));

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
    return jsonResponse(/closed|required/i.test(msg) ? 400 : 500, { error: msg });
  }
};

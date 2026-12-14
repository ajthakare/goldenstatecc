import type { Handler, HandlerEvent, HandlerContext } from '@netlify/functions';
import { sessionFromHeaders } from '../../src/middleware/auth';
import { buildAnnualCashReport } from '../../src/utils/finance';
import { canAccessFinance } from './_admin-auth';
import {
  jsonResponse,
  loadAllSeasonFinanceDocs,
  loadFinanceIndex,
  loadSeasonsList,
} from './_finance';
import { withTelemetry } from '../../src/telemetry/server/withTelemetry';

/**
 * Strict Jan 1 – Dec 31 Cash-Basis 501(c)(3) Annual Report across all seasons.
 * GET /.netlify/functions/finance-annual-report?year=2026
 */
const handle: Handler = async (event: HandlerEvent, _context: HandlerContext) => {
  if (event.httpMethod !== 'GET') {
    return jsonResponse(405, { error: 'Method not allowed' });
  }

  const session = sessionFromHeaders(event.headers);
  if (!session) return jsonResponse(401, { error: 'Unauthorized' });
  if (!(await canAccessFinance(session))) {
    return jsonResponse(403, { error: 'Forbidden: Finance access required' });
  }

  try {
    const rawYear = event.queryStringParameters?.year;
    const calendarYear = rawYear ? Number(rawYear) : new Date().getFullYear();
    if (!Number.isInteger(calendarYear) || calendarYear < 2018 || calendarYear > 2100) {
      return jsonResponse(400, { error: 'Invalid calendar year' });
    }

    const [{ seasons }, index] = await Promise.all([loadSeasonsList(), loadFinanceIndex()]);
    const allDocsById = await loadAllSeasonFinanceDocs(seasons, index, { strong: true });
    const allDocs = Object.values(allDocsById);

    const report = buildAnnualCashReport(allDocs, calendarYear);

    // Collect available calendar years from all transactions + current year
    const yearSet = new Set<number>([new Date().getFullYear(), calendarYear]);
    for (const doc of allDocs) {
      for (const e of doc.ledger || []) {
        if (!e.voidedAt && /^\d{4}-/.test(e.date)) yearSet.add(Number(e.date.slice(0, 4)));
      }
      for (const d of Object.values(doc.dues || {})) {
        for (const p of d.payments || []) {
          if (!p.voidedAt && !p.settledInSeasonId && /^\d{4}-/.test(p.date)) {
            yearSet.add(Number(p.date.slice(0, 4)));
          }
        }
      }
    }
    const availableYears = [...yearSet].sort((a, b) => b - a);

    return jsonResponse(200, {
      report,
      availableYears,
    });
  } catch (error) {
    console.error('finance-annual-report error:', error);
    return jsonResponse(500, {
      error: 'Failed to generate annual report',
      details: error instanceof Error ? error.message : 'Unknown error',
    });
  }
};

export const handler = withTelemetry('finance-annual-report', handle);

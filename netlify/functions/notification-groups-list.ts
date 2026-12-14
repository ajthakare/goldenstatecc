import type { Handler, HandlerEvent } from '@netlify/functions';
import { sessionFromHeaders } from '../../src/middleware/auth';
import { buildQuickFillPresets, buildRoleBasedGroups } from '../../src/utils/notificationGroups';
import { isCurrentAdmin } from './_admin-auth';
import {
  loadLiveRosterContext,
  loadNotificationGroups,
  loadRoleTemplates,
} from './_notification-groups';
import { withTelemetry } from '../../src/telemetry/server/withTelemetry';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

/**
 * List live role-based groups (derived from active season, core roster, and player roles)
 * plus saved custom notification groups and quick-fill presets.
 * GET /.netlify/functions/notification-groups-list
 * Requires: admin or super_admin
 */
const handle: Handler = async (event: HandlerEvent) => {
  if (event.httpMethod !== 'GET') {
    return { statusCode: 405, headers: JSON_HEADERS, body: JSON.stringify({ error: 'Method not allowed' }) };
  }

  const session = sessionFromHeaders(event.headers);
  if (!session) {
    return { statusCode: 401, headers: JSON_HEADERS, body: JSON.stringify({ error: 'Authentication required' }) };
  }
  if (!(await isCurrentAdmin(session))) {
    return { statusCode: 403, headers: JSON_HEADERS, body: JSON.stringify({ error: 'Admin access required' }) };
  }

  try {
    const [customGroups, roleTemplates, { players, activeSeason, coreRoster }] = await Promise.all([
      loadNotificationGroups(),
      loadRoleTemplates(),
      loadLiveRosterContext(),
    ]);

    const roleGroups = buildRoleBasedGroups(players, activeSeason, coreRoster, roleTemplates);
    const sortedCustomGroups = [...customGroups].sort((a, b) => a.name.localeCompare(b.name));
    const quickFills = buildQuickFillPresets(players, activeSeason, coreRoster);

    return {
      statusCode: 200,
      headers: JSON_HEADERS,
      body: JSON.stringify({
        groups: [...roleGroups, ...sortedCustomGroups],
        roleGroups,
        customGroups: sortedCustomGroups,
        quickFills,
        activeSeasonName: activeSeason?.name || null,
      }),
    };
  } catch (error) {
    console.error('Error listing notification groups:', error);
    return {
      statusCode: 500,
      headers: JSON_HEADERS,
      body: JSON.stringify({ error: 'Failed to list notification groups' }),
    };
  }
};

export const handler = withTelemetry('notification-groups-list', handle);

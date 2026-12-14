import type { Handler, HandlerEvent } from '@netlify/functions';
import { sessionFromHeaders } from '../../src/middleware/auth';
import type {
  CustomNotificationGroup,
  NotificationGroupInput,
} from '../../src/types/notificationGroup';
import { addAuditLog, buildFieldDiff } from '../../src/utils/auditLog';
import {
  buildRoleBasedGroups,
  isRoleGroupId,
  validateGroupInput,
  validateTemplateInput,
} from '../../src/utils/notificationGroups';
import { isCurrentAdmin } from './_admin-auth';
import {
  loadLiveRosterContext,
  updateNotificationGroups,
  updateRoleTemplates,
} from './_notification-groups';
import { withTelemetry } from '../../src/telemetry/server/withTelemetry';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

/**
 * Update a custom notification group, OR save/clear the optional default message template
 * for a live role-based group (`id` starting with `role:`).
 * PUT /.netlify/functions/notification-groups-update
 * Requires: admin or super_admin
 */
const handle: Handler = async (event: HandlerEvent) => {
  if (event.httpMethod !== 'PUT') {
    return { statusCode: 405, headers: JSON_HEADERS, body: JSON.stringify({ error: 'Method not allowed' }) };
  }

  const session = sessionFromHeaders(event.headers);
  if (!session) {
    return { statusCode: 401, headers: JSON_HEADERS, body: JSON.stringify({ error: 'Authentication required' }) };
  }
  if (!(await isCurrentAdmin(session))) {
    return { statusCode: 403, headers: JSON_HEADERS, body: JSON.stringify({ error: 'Admin access required' }) };
  }

  let body: NotificationGroupInput & { id?: unknown };
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return { statusCode: 400, headers: JSON_HEADERS, body: JSON.stringify({ error: 'Invalid JSON body' }) };
  }

  const groupId = typeof body?.id === 'string' ? body.id.trim() : '';
  if (!groupId) {
    return { statusCode: 400, headers: JSON_HEADERS, body: JSON.stringify({ error: 'Group id is required' }) };
  }

  try {
    const actor = session.username || session.email || session.userId;
    const { players, activeSeason, coreRoster } = await loadLiveRosterContext();
    const roleGroups = buildRoleBasedGroups(players, activeSeason, coreRoster);

    // Role-based groups are never persisted in groups-all; only their optional message template is saved.
    if (isRoleGroupId(groupId)) {
      const liveGroup = roleGroups.find((g) => g.id === groupId);
      if (!liveGroup) {
        return {
          statusCode: 404,
          headers: JSON_HEADERS,
          body: JSON.stringify({ error: 'Role-based notification group not found' }),
        };
      }

      const tplResult = validateTemplateInput(body?.defaultMessage);
      if (tplResult.ok === false) {
        return {
          statusCode: 400,
          headers: JSON_HEADERS,
          body: JSON.stringify({ error: tplResult.error }),
        };
      }

      const nextTemplate = tplResult.data;
      await updateRoleTemplates((current) => {
        const next = { ...current };
        if (nextTemplate) {
          next[groupId] = nextTemplate;
        } else {
          delete next[groupId];
        }
        return next;
      });

      await addAuditLog(
        actor,
        'notification_group_template_update',
        nextTemplate
          ? `Saved default message template for "${liveGroup.name}"`
          : `Cleared default message template for "${liveGroup.name}"`,
        liveGroup.id,
        { groupName: liveGroup.name, hasTemplate: !!nextTemplate }
      );

      return {
        statusCode: 200,
        headers: JSON_HEADERS,
        body: JSON.stringify({
          success: true,
          group: {
            ...liveGroup,
            ...(nextTemplate ? { defaultMessage: nextTemplate } : {}),
          },
        }),
      };
    }

    // Custom group update
    let notFound = false;
    let validationError: string | null = null;
    let beforeGroup: CustomNotificationGroup | null = null;
    let updatedGroup: CustomNotificationGroup | null = null;

    await updateNotificationGroups((current) => {
      notFound = false;
      validationError = null;
      beforeGroup = null;
      updatedGroup = null;

      const idx = current.findIndex((g) => g.id === groupId);
      if (idx === -1) {
        notFound = true;
        return null;
      }

      const result = validateGroupInput(body, [...roleGroups, ...current], groupId);
      if (result.ok === false) {
        validationError = result.error;
        return null;
      }

      beforeGroup = current[idx];
      const nextGroup: CustomNotificationGroup = {
        id: beforeGroup.id,
        kind: 'custom',
        ...result.data,
        createdAt: beforeGroup.createdAt,
        createdBy: beforeGroup.createdBy,
        updatedAt: new Date().toISOString(),
        updatedBy: actor,
      };
      updatedGroup = nextGroup;

      const nextList = [...current];
      nextList[idx] = nextGroup;
      return nextList;
    });

    if (notFound) {
      return { statusCode: 404, headers: JSON_HEADERS, body: JSON.stringify({ error: 'Notification group not found' }) };
    }
    if (validationError) {
      return { statusCode: 400, headers: JSON_HEADERS, body: JSON.stringify({ error: validationError }) };
    }

    const before = beforeGroup!;
    const after = updatedGroup!;
    const diff = buildFieldDiff(
      {
        name: before.name,
        description: before.description || '',
        memberCount: before.playerIds.length,
        hasTemplate: !!before.defaultMessage,
      },
      {
        name: after.name,
        description: after.description || '',
        memberCount: after.playerIds.length,
        hasTemplate: !!after.defaultMessage,
      },
      ['name', 'description', 'memberCount', 'hasTemplate'],
      { name: 'Name', description: 'Description', memberCount: 'Members', hasTemplate: 'Default message' }
    );

    await addAuditLog(
      actor,
      'notification_group_update',
      `Updated custom notification group "${after.name}"${diff.summary ? ` (${diff.summary})` : ''}`,
      after.id,
      { changes: diff.changes, memberCount: after.playerIds.length }
    );

    return {
      statusCode: 200,
      headers: JSON_HEADERS,
      body: JSON.stringify({ success: true, group: after }),
    };
  } catch (error) {
    console.error('Error updating notification group:', error);
    return {
      statusCode: 500,
      headers: JSON_HEADERS,
      body: JSON.stringify({ error: 'Failed to update notification group' }),
    };
  }
};

export const handler = withTelemetry('notification-groups-update', handle);

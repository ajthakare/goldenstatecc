/**
 * Unit Tests: the audit stream (src/telemetry/server/audit.ts, withTelemetry).
 *
 * - every action addAuditLog is called with maps to a listed event
 * - every function that records audit events is wrapped in withTelemetry
 * - the wrapper captures who / page / device, and records failures
 * - legacy entries keep no email addresses
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { createSession } from '../../src/middleware/auth';
import { AUDIT_EVENTS, LEGACY_AUDIT_ACTIONS } from '../../src/telemetry/catalog';
import { _setAuditSink, audit, legacyAuditInput, pageFromReferer, redact } from '../../src/telemetry/server/audit';
import { blobsSink, type TelemetrySink } from '../../src/telemetry/server/sink';
import { failureOutcome, withTelemetry } from '../../src/telemetry/server/withTelemetry';
import type { TelemetryEvent } from '../../src/telemetry/envelope';

const FUNCTIONS_DIR = join(__dirname, '../../netlify/functions');
const sources = readdirSync(FUNCTIONS_DIR)
  .filter((f) => f.endsWith('.ts') && !f.startsWith('_'))
  .map((f) => ({ name: f.replace(/\.ts$/, ''), src: readFileSync(join(FUNCTIONS_DIR, f), 'utf8') }));

let written: TelemetryEvent[];
const fakeSink: TelemetrySink = { write: async (_stream, events) => void written.push(...events) };

beforeEach(() => {
  written = [];
  delete process.env.TELEMETRY_ENABLED;
  delete process.env.NETLIFY_DEV;
  _setAuditSink(fakeSink);
});
afterEach(() => {
  process.env.TELEMETRY_ENABLED = 'false';
  _setAuditSink(blobsSink);
});

const cookie = (userId: string, role: 'member' | 'admin' | 'super_admin' = 'admin') =>
  `bengals_admin_session=${createSession(userId, `${userId}@example.com`, role)}; gscc_client=pwa-admin`;
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1';

describe('audit event names', () => {
  it('are domain.object.verb in lower case', () => {
    for (const name of AUDIT_EVENTS) expect(name).toMatch(/^[a-z-]+\.[a-z-]+\.[a-z-]+$/);
  });

  it('every action addAuditLog is called with is mapped', () => {
    const unmapped: string[] = [];
    for (const { name, src } of sources) {
      for (const m of src.matchAll(/addAuditLog\(\s*[^,]+?,\s*([^,]+?),/gs)) {
        const arg = m[1];
        // Literal names, including both sides of a ternary
        for (const lit of arg.matchAll(/'([A-Za-z_]+)'/g)) {
          if (!LEGACY_AUDIT_ACTIONS[lit[1]]) unmapped.push(`${name}: ${lit[1]}`);
        }
      }
      // Names built in a variable first (practice-player-manage) or a template (finance-ledger-save)
      const assigned = src.match(/auditAction\s*=([^;]*);/s)?.[1] ?? '';
      for (const lit of assigned.matchAll(/'([a-z]+_[a-z_]+)'/g)) {
        if (!LEGACY_AUDIT_ACTIONS[lit[1]]) unmapped.push(`${name}: ${lit[1]}`);
      }
    }
    for (const action of ['practice_player_added', 'practice_player_removed', 'practice_extras_updated', 'finance_ledger_void', 'finance_ledger_restore']) {
      if (!LEGACY_AUDIT_ACTIONS[action]) unmapped.push(action);
    }
    expect(unmapped).toEqual([]);
  });
});

describe('every function records with request context', () => {
  it('functions that write audit entries are wrapped in withTelemetry', () => {
    const unwrapped = sources
      .filter(({ src }) => /\baddAuditLog\(|\baudit\(/.test(src))
      .filter(({ src }) => !/export (const handler =|default) withTelemetry\(/.test(src))
      .map(({ name }) => name);
    expect(unwrapped).toEqual([]);
  });

  it('every classic handler is wrapped, with its own name', () => {
    for (const { name, src } of sources) {
      // Scheduled functions (schedule()) run without a request
      if (!/export const handler\b/.test(src) || /export const handler = schedule\(/.test(src)) continue;
      expect(src, name).toContain(`export const handler = withTelemetry('${name}', handle`);
    }
  });
});

describe('withTelemetry', () => {
  const event = (httpMethod: string, headers: Record<string, string> = {}) => ({
    httpMethod,
    headers: { host: 'goldenstatecc.org', 'user-agent': IPHONE, ...headers },
    body: '{}',
  });

  it('lets audit events inside the handler know who, where from and on what', async () => {
    const handler = withTelemetry('players-update', async (_req: unknown) => {
      await audit('players.player.updated', { target: { type: 'player', id: 'p9' } });
      return { statusCode: 200, body: '{}' };
    });
    await handler(event('POST', {
      cookie: cookie('admin-1'),
      referer: 'https://goldenstatecc.org/admin/availability/3f2b8c1e-1d2a-4b5c-9e8f-0a1b2c3d4e5f',
    }));
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      stream: 'audit',
      event: 'players.player.updated',
      outcome: 'ok',
      fn: 'players-update',
      actor: { id: 'admin-1', role: 'admin' },
      client: { channel: 'pwa-admin', form: 'mobile', os: 'ios' },
      page: '/admin/availability/[id]',
      target: { type: 'player', id: 'p9' },
    });
  });

  it('records refused and invalid changes with the error text, but not refused reads', async () => {
    const forbidden = withTelemetry('seasons-update', async (_req: unknown) => ({
      statusCode: 403,
      body: JSON.stringify({ error: 'Admin access required' }),
    }));
    await forbidden(event('POST', { cookie: cookie('m1', 'member') }));
    await forbidden(event('GET', { cookie: cookie('m1', 'member') }));
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      event: 'api.request.failed',
      outcome: 'denied',
      fn: 'seasons-update',
      actor: { id: 'm1', role: 'member' },
      props: { status: 403, method: 'POST', error: 'Admin access required' },
    });
  });

  it('records a crash and still throws it', async () => {
    const crashing = withTelemetry('fixtures-import', async (_req: unknown) => {
      throw new TypeError('Cannot read x of undefined for bob@example.com');
    });
    await expect(crashing(event('GET'))).rejects.toThrow(TypeError);
    expect(written[0]).toMatchObject({
      event: 'api.request.failed',
      outcome: 'error',
      props: { status: 500, errorName: 'TypeError', error: 'Cannot read x of undefined for [email]' },
    });
  });

  it('handles v2 functions (Request → Response)', async () => {
    const v2 = withTelemetry('push-send', async (_req: unknown) => new Response(JSON.stringify({ error: 'boom' }), { status: 502 }));
    const res = await v2(new Request('https://goldenstatecc.org/.netlify/functions/push-send', { method: 'POST', headers: { cookie: cookie('a1') } }));
    expect(res.status).toBe(502);
    expect(await res.text()).toContain('boom'); // body still readable by the caller
    expect(written[0]).toMatchObject({ fn: 'push-send', outcome: 'error', actor: { id: 'a1' }, props: { status: 502, error: 'boom' } });
  });

  it("'errors-only' skips refusals the function records itself", async () => {
    const login = withTelemetry('auth-login', async (_req: unknown) => ({ statusCode: 401, body: '{}' }), { failures: 'errors-only' });
    await login(event('POST'));
    expect(written).toHaveLength(0);
  });

  it('a failing audit write never fails the request', async () => {
    _setAuditSink({ write: async () => { throw new Error('blobs down'); } });
    const handler = withTelemetry('players-update', async (_req: unknown) => {
      await audit('players.player.updated');
      return { statusCode: 500, body: '{}' };
    });
    await expect(handler(event('POST'))).resolves.toMatchObject({ statusCode: 500 });
  });

  it('classifies outcomes', () => {
    expect(failureOutcome(200, 'POST')).toBeNull();
    expect(failureOutcome(400, 'POST')).toBe('invalid');
    expect(failureOutcome(401, 'DELETE')).toBe('denied');
    expect(failureOutcome(404, 'GET')).toBeNull();
    expect(failureOutcome(405, 'POST')).toBeNull();
    expect(failureOutcome(503, 'GET')).toBe('error');
  });
});

describe('legacy entries (addAuditLog while both logs run)', () => {
  it('map the action, keep ids and numbers, drop other text and emails', () => {
    const { event, input } = legacyAuditInput(
      'player_create',
      'Added player Asha Rao (asha@example.com) to player pool',
      'Asha Rao',
      { email: 'asha@example.com', usacId: '123', isActive: true, seasonId: 'winter-2026', count: 3, changedFields: ['phone', 'role'] }
    );
    expect(event).toBe('players.player.created');
    expect(input.props).toEqual({
      legacyAction: 'player_create',
      summary: 'Added player Asha Rao ([email]) to player pool',
      targetLabel: 'Asha Rao',
      isActive: true,
      seasonId: 'winter-2026',
      count: 3,
      changedFields: 'phone,role',
    });
    expect(JSON.stringify(input)).not.toContain('@example.com');
  });

  it('mark failures, and name unknown actions legacy.action.unmapped', () => {
    expect(legacyAuditInput('rules_question_failed', 'x').input.outcome).toBe('error');
    expect(legacyAuditInput('something_new', 'x').event).toBe('legacy.action.unmapped');
  });
});

describe('helpers', () => {
  it('redacts emails and caps length', () => {
    expect(redact('mail a.b+c@club.org now', 100)).toBe('mail [email] now');
    expect(redact('x'.repeat(500), 10)).toHaveLength(10);
    expect(redact(undefined, 10)).toBeUndefined();
  });

  it('keeps only our own pages, with ids as [id]', () => {
    const ctx = { fn: 'x', headers: { host: 'goldenstatecc.org' }, startedAt: 0 };
    expect(pageFromReferer('https://goldenstatecc.org/players/3f2b8c1e-1d2a-4b5c-9e8f-0a1b2c3d4e5f?tab=1', ctx)).toBe('/players/[id]');
    expect(pageFromReferer('https://goldenstatecc.org/admin/fixtures', ctx)).toBe('/admin/fixtures');
    expect(pageFromReferer('https://evil.example/admin', ctx)).toBeUndefined();
  });
});

/**
 * Unit Tests: Highlights Studio access control (_admin-auth.ts) and
 * hardened Cloud Render API (netlify/functions/highlights-jobs.ts).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { HandlerResponse } from '@netlify/functions';
import { createSession } from '../../src/middleware/auth';

let mockPlayers: any[] = [];
let blobLookups = 0;

vi.mock('@netlify/blobs', () => ({
  getStore: () => ({
    get: async () => {
      blobLookups++;
      return mockPlayers;
    },
  }),
}));

const { getHighlightsAccess, canAccessHighlights, _resetAdminAuthCache } = await import(
  '../../netlify/functions/_admin-auth'
);

const {
  handler,
  validateYouTubeUrl,
  validateNccaUrl,
  validateMusic,
  validatePlayerName,
  isAllowedDownloadRedirect,
  isSameOriginRequest,
  formatLogLines,
  _resetRunsCache,
} = await import('../../netlify/functions/highlights-jobs');

const cookieFor = (role: 'member' | 'admin' | 'super_admin', userId: string) =>
  `bengals_admin_session=${createSession(userId, `${userId}@gscc.org`, role)}`;

const bearerFor = (role: 'member' | 'admin' | 'super_admin', userId: string) =>
  `Bearer ${createSession(userId, `${userId}@gscc.org`, role)}`;

function makeEvent(overrides: Record<string, unknown> = {}) {
  return {
    httpMethod: 'GET',
    headers: {
      host: 'admin.goldenstatecc.org',
      origin: 'https://admin.goldenstatecc.org',
      cookie: cookieFor('super_admin', 'sa-1'),
      ...(overrides.headers as Record<string, string> | undefined),
    },
    queryStringParameters: (overrides.queryStringParameters as Record<string, string> | undefined) || {},
    body: (overrides.body as string | undefined) ?? '',
    rawUrl: 'https://admin.goldenstatecc.org/.netlify/functions/highlights-jobs',
    isBase64Encoded: false,
    ...overrides,
    // Ensure merged headers win over overrides.headers spread
    ...(overrides.headers
      ? {
          headers: {
            host: 'admin.goldenstatecc.org',
            ...(overrides.headers as Record<string, string>),
          },
        }
      : {}),
  } as any;
}

async function callHandler(overrides: Record<string, unknown> = {}): Promise<HandlerResponse> {
  return (await handler(makeEvent(overrides), {} as any)) as HandlerResponse;
}

describe('getHighlightsAccess / canAccessHighlights role gate', () => {
  beforeEach(() => {
    _resetAdminAuthCache();
    blobLookups = 0;
    mockPlayers = [
      { id: 'sa-1', firstName: 'Chetan', lastName: 'K', role_auth: 'super_admin', registrationStatus: 'approved', clubRoles: [] },
      { id: 'sm-1', firstName: 'Ananya', lastName: 'R', role_auth: 'admin', registrationStatus: 'approved', clubRoles: ['social_media'] },
      { id: 'adm-1', firstName: 'Plain', lastName: 'Admin', role_auth: 'admin', registrationStatus: 'approved', clubRoles: ['treasurer'] },
      { id: 'susp-1', firstName: 'Susp', lastName: 'Admin', role_auth: 'admin', registrationStatus: 'suspended', clubRoles: ['social_media'] },
      {
        id: 'del-1',
        firstName: 'Del',
        lastName: 'Super',
        role_auth: 'super_admin',
        registrationStatus: 'approved',
        accountDeletedAt: '2026-01-01T00:00:00Z',
        clubRoles: ['social_media'],
      },
      { id: 'demoted-1', firstName: 'Old', lastName: 'Admin', role_auth: 'member', registrationStatus: 'approved', clubRoles: ['social_media'] },
    ];
  });

  it('rejects null and member tokens without touching Netlify Blobs', async () => {
    expect(await getHighlightsAccess(null)).toEqual({ allowed: false, requesterName: '' });
    expect(await getHighlightsAccess({ userId: 'sa-1', email: 'sa@gscc.org', role: 'member' })).toEqual({
      allowed: false,
      requesterName: '',
    });
    expect(blobLookups).toBe(0);
  });

  it('allows active super_admin and active admin with social_media club role', async () => {
    expect(await getHighlightsAccess({ userId: 'sa-1', email: 'sa@gscc.org', role: 'super_admin' })).toEqual({
      allowed: true,
      requesterName: 'Chetan K',
    });
    expect(await getHighlightsAccess({ userId: 'sm-1', email: 'sm@gscc.org', role: 'admin' })).toEqual({
      allowed: true,
      requesterName: 'Ananya R',
    });
    expect(await canAccessHighlights({ userId: 'sm-1', email: 'sm@gscc.org', role: 'admin' })).toBe(true);
  });

  it('rejects plain admin, suspended, deleted, and demoted accounts with empty requesterName', async () => {
    expect(await getHighlightsAccess({ userId: 'adm-1', email: 'adm@gscc.org', role: 'admin' })).toEqual({
      allowed: false,
      requesterName: '',
    });
    expect(await getHighlightsAccess({ userId: 'susp-1', email: 's@gscc.org', role: 'admin' })).toEqual({
      allowed: false,
      requesterName: '',
    });
    expect(await getHighlightsAccess({ userId: 'del-1', email: 'd@gscc.org', role: 'super_admin' })).toEqual({
      allowed: false,
      requesterName: '',
    });
    expect(await getHighlightsAccess({ userId: 'demoted-1', email: 'o@gscc.org', role: 'admin' })).toEqual({
      allowed: false,
      requesterName: '',
    });
  });

  it('does not allow a super_admin DB record when the token is still admin and lacks social_media', async () => {
    expect(await getHighlightsAccess({ userId: 'sa-1', email: 'sa@gscc.org', role: 'admin' })).toEqual({
      allowed: false,
      requesterName: '',
    });
  });
});

describe('highlights-jobs validation & sanitization helpers', () => {
  it('validates YouTube URLs strictly (blocks SSRF, non-HTTPS, credentials, other domains)', () => {
    expect(validateYouTubeUrl('https://youtu.be/qcE7-oOF8ic?t=294').ok).toBe(true);
    expect(validateYouTubeUrl('https://www.youtube.com/watch?v=qcE7-oOF8ic').ok).toBe(true);
    expect(validateYouTubeUrl('https://m.youtube.com/watch?v=qcE7-oOF8ic').ok).toBe(true);

    expect(validateYouTubeUrl('http://127.0.0.1:4416/ping').ok).toBe(false);
    expect(validateYouTubeUrl('http://youtube.com/watch?v=abc').ok).toBe(false);
    expect(validateYouTubeUrl('https://evil.example.com/watch?v=abc').ok).toBe(false);
    expect(validateYouTubeUrl('https://user:pass@youtube.com/watch?v=abc').ok).toBe(false);
    expect(validateYouTubeUrl('file:///tmp/yt_cookies.txt').ok).toBe(false);
    expect(validateYouTubeUrl('--help').ok).toBe(false);
  });

  it('validates optional NCCA / CricClubs scorecard URLs strictly', () => {
    expect(validateNccaUrl('')).toEqual({ ok: true, value: '' });
    expect(validateNccaUrl('https://www.nccacricket.org/NCCA/results/123').ok).toBe(true);
    expect(validateNccaUrl('https://cricclubs.com/NCCA/viewScorecard.do?matchId=99').ok).toBe(true);

    expect(validateNccaUrl('file:///etc/passwd').ok).toBe(false);
    expect(validateNccaUrl('http://127.0.0.1:4416/').ok).toBe(false);
    expect(validateNccaUrl('https://attacker.test/scorecard').ok).toBe(false);
    expect(validateNccaUrl('--output=/tmp/x').ok).toBe(false);
  });

  it('strictly allowlists music and validates player spotlight names', () => {
    expect(validateMusic('')).toEqual({ ok: true, value: 'default_hype_beat.wav' });
    expect(validateMusic('default_hype_beat.wav').ok).toBe(true);
    expect(validateMusic('none').ok).toBe(true);
    expect(validateMusic('/tmp/yt_cookies.txt').ok).toBe(false);
    expect(validateMusic('--no-ground-audio').ok).toBe(false);

    expect(validatePlayerName('')).toEqual({ ok: true, value: '' });
    expect(validatePlayerName("Muffadal D'Souza").ok).toBe(true);
    expect(validatePlayerName('Ratik S.').ok).toBe(true);
    expect(validatePlayerName('-flag-injection').ok).toBe(false);
    expect(validatePlayerName('name\nwith-newline').ok).toBe(false);
    expect(validatePlayerName('A'.repeat(61)).ok).toBe(false);
  });

  it('validates download redirect targets against GitHub / Azure Blob HTTPS hosts only', () => {
    expect(isAllowedDownloadRedirect('https://pipelinesghubeus1.actions.githubusercontent.com/abc/zip')).toBe(true);
    expect(isAllowedDownloadRedirect('https://productionresultssa1.blob.core.windows.net/artifact.zip?sig=xyz')).toBe(true);
    expect(isAllowedDownloadRedirect('https://github.com/download/123')).toBe(true);

    expect(isAllowedDownloadRedirect('http://productionresultssa1.blob.core.windows.net/artifact.zip')).toBe(false);
    expect(isAllowedDownloadRedirect('https://evil.example.com/phish.zip')).toBe(false);
    expect(isAllowedDownloadRedirect('javascript:alert(1)')).toBe(false);
  });

  it('enforces same-origin on cookie requests while allowing Bearer app tokens', () => {
    expect(
      isSameOriginRequest({
        headers: { host: 'admin.goldenstatecc.org', origin: 'https://admin.goldenstatecc.org' },
        rawUrl: 'https://admin.goldenstatecc.org/.netlify/functions/highlights-jobs',
      })
    ).toBe(true);
    expect(
      isSameOriginRequest({
        headers: { host: 'admin.goldenstatecc.org', origin: 'https://evil.example' },
        rawUrl: 'https://admin.goldenstatecc.org/.netlify/functions/highlights-jobs',
      })
    ).toBe(false);
    expect(
      isSameOriginRequest({
        headers: { host: 'admin.goldenstatecc.org' },
        rawUrl: 'https://admin.goldenstatecc.org/.netlify/functions/highlights-jobs',
      })
    ).toBe(false);
    expect(
      isSameOriginRequest({
        headers: { host: 'admin.goldenstatecc.org', authorization: 'Bearer abc.def.ghi' },
        rawUrl: 'https://admin.goldenstatecc.org/.netlify/functions/highlights-jobs',
      })
    ).toBe(true);
  });

  it('strips ANSI/debug lines and redacts tokens/cookies from proxied logs', () => {
    const raw = [
      '2026-12-05T10:00:01.123456Z ##[group]Prepare',
      '2026-12-05T10:00:02.123456Z ##[debug]secret debug line',
      '2026-12-05T10:00:03.123456Z \x1b[32mToken github_pat_11ABCDEF_secret12345 and ghp_abc123XYZ\x1b[0m',
      '2026-12-05T10:00:04.123456Z Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
      '2026-12-05T10:00:05.123456Z Cookie: bengals_admin_session=topsecret',
      '2026-12-05T10:00:06.123456Z YT_COOKIES_B64=c2VjcmV0Y29va2ll',
      '2026-12-05T10:00:07.123456Z ##[endgroup]',
    ].join('\n');

    const lines = formatLogLines(raw);
    expect(lines).toEqual([
      '[10:00:01] ▸ Prepare',
      '[10:00:03] Token [REDACTED] and [REDACTED]',
      '[10:00:04] Authorization: Bearer [REDACTED]',
      '[10:00:05] Cookie: [REDACTED]',
      '[10:00:06] YT_COOKIES_B64=[REDACTED]',
    ]);
  });
});

describe('highlights-jobs handler security & behavior', () => {
  const originalToken = process.env.GITHUB_HIGHLIGHTS_TOKEN;
  const originalGhToken = process.env.GITHUB_TOKEN;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    _resetAdminAuthCache();
    _resetRunsCache();
    blobLookups = 0;
    mockPlayers = [
      { id: 'sa-1', firstName: 'Chetan', lastName: 'K', role_auth: 'super_admin', registrationStatus: 'approved', clubRoles: [] },
      { id: 'sm-1', firstName: 'Ananya', lastName: 'R', role_auth: 'admin', registrationStatus: 'approved', clubRoles: ['social_media'] },
      { id: 'adm-1', firstName: 'Plain', lastName: 'Admin', role_auth: 'admin', registrationStatus: 'approved', clubRoles: [] },
    ];
    process.env.GITHUB_HIGHLIGHTS_TOKEN = 'test-highlights-pat';
    delete process.env.GITHUB_TOKEN;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.GITHUB_HIGHLIGHTS_TOKEN;
    else process.env.GITHUB_HIGHLIGHTS_TOKEN = originalToken;
    if (originalGhToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = originalGhToken;
  });

  it('rejects unsupported HTTP methods (405), unauthenticated (401), and plain admin (403) with no-store headers', async () => {
    const putRes = await callHandler({ httpMethod: 'PUT' });
    expect(putRes.statusCode).toBe(405);
    expect(putRes.headers?.['Cache-Control']).toBe('no-store, private');

    const unauthRes = await callHandler({ headers: {} });
    expect(unauthRes.statusCode).toBe(401);

    const plainAdminRes = await callHandler({ headers: { cookie: cookieFor('admin', 'adm-1') } });
    expect(plainAdminRes.statusCode).toBe(403);
  });

  it('never falls back to generic GITHUB_TOKEN when GITHUB_HIGHLIGHTS_TOKEN is unset', async () => {
    delete process.env.GITHUB_HIGHLIGHTS_TOKEN;
    process.env.GITHUB_TOKEN = 'broader-token-must-be-ignored';

    const res = await callHandler({ httpMethod: 'GET' });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body || '{}').configured).toBe(false);
  });

  it('enforces CSRF Origin and JSON Content-Type checks on POST and DELETE', async () => {
    const badOriginPost = await callHandler({
      httpMethod: 'POST',
      headers: {
        cookie: cookieFor('super_admin', 'sa-1'),
        origin: 'https://evil.example',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ youtube_url: 'https://youtu.be/abc' }),
    });
    expect(badOriginPost.statusCode).toBe(403);

    const badContentTypePost = await callHandler({
      httpMethod: 'POST',
      headers: {
        cookie: cookieFor('super_admin', 'sa-1'),
        origin: 'https://admin.goldenstatecc.org',
        'content-type': 'text/plain',
      },
      body: JSON.stringify({ youtube_url: 'https://youtu.be/abc' }),
    });
    expect(badContentTypePost.statusCode).toBe(415);

    const badOriginDelete = await callHandler({
      httpMethod: 'DELETE',
      headers: {
        cookie: cookieFor('super_admin', 'sa-1'),
        origin: 'https://evil.example',
      },
      queryStringParameters: { artifactId: '12345' },
    });
    expect(badOriginDelete.statusCode).toBe(403);
  });

  it('blocks dispatch with 429 when concurrent active renders reach the cap', async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          workflow_runs: [
            { id: 1, status: 'in_progress' },
            { id: 2, status: 'queued' },
          ],
        }),
        { status: 200 }
      )
    ) as any;

    const res = await callHandler({
      httpMethod: 'POST',
      headers: {
        cookie: cookieFor('admin', 'sm-1'),
        origin: 'https://admin.goldenstatecc.org',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ youtube_url: 'https://youtu.be/qcE7-oOF8ic' }),
    });
    expect(res.statusCode).toBe(429);
  });

  it('dispatches valid render with cryptographically random job_id and verified requesterName', async () => {
    let dispatchedPayload: any = null;
    globalThis.fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('/runs?per_page=10')) {
        return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
      }
      if (u.includes('/dispatches')) {
        dispatchedPayload = JSON.parse(String(init?.body || '{}'));
        return new Response(null, { status: 204 });
      }
      return new Response('not found', { status: 404 });
    }) as any;

    const res = await callHandler({
      httpMethod: 'POST',
      headers: {
        authorization: bearerFor('admin', 'sm-1'),
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        youtube_url: 'https://youtu.be/qcE7-oOF8ic?t=294',
        ncca_url: 'https://www.nccacricket.org/NCCA/results/123',
        mode: 'gscc-only',
        music: 'default_hype_beat.wav',
        player: 'Ratik S',
        innings: '2',
      }),
    });

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body || '{}');
    expect(body.id).toMatch(/^[0-9a-f]{10}$/);
    expect(body.requested_by).toBe('Ananya R');
    expect(dispatchedPayload.inputs.requested_by).toBe('Ananya R');
    expect(dispatchedPayload.inputs.job_id).toBe(body.id);
  });

  it('blocks cross-workflow IDOR on logs, download, and delete, and blocks unallowlisted 302 redirects', async () => {
    globalThis.fetch = vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.endsWith('/actions/jobs/999')) {
        return new Response(JSON.stringify({ id: 999, run_id: 555 }), { status: 200 });
      }
      if (u.endsWith('/actions/runs/555')) {
        return new Response(JSON.stringify({ id: 555, path: '.github/workflows/other-secret-workflow.yml' }), {
          status: 200,
        });
      }
      if (u.endsWith('/actions/artifacts/777')) {
        return new Response(JSON.stringify({ id: 777, expired: false, workflow_run: { id: 555 } }), { status: 200 });
      }
      if (u.endsWith('/actions/artifacts/888')) {
        return new Response(JSON.stringify({ id: 888, expired: false, workflow_run: { id: 666 } }), { status: 200 });
      }
      if (u.endsWith('/actions/runs/666')) {
        return new Response(JSON.stringify({ id: 666, path: '.github/workflows/render-reel.yml' }), { status: 200 });
      }
      if (u.endsWith('/actions/artifacts/888/zip')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://evil.example.com/malicious.zip' },
        });
      }
      return new Response('not found', { status: 404 });
    }) as any;

    const idorLogs = await callHandler({ queryStringParameters: { jobId: '999', logs: '1' } });
    expect(idorLogs.statusCode).toBe(404);

    const idorDelete = await callHandler({
      httpMethod: 'DELETE',
      headers: { cookie: cookieFor('super_admin', 'sa-1'), origin: 'https://admin.goldenstatecc.org' },
      queryStringParameters: { artifactId: '777' },
    });
    expect(idorDelete.statusCode).toBe(404);

    const badRedirect = await callHandler({ queryStringParameters: { artifactId: '888', download: '1' } });
    expect(badRedirect.statusCode).toBe(502);
  });
});

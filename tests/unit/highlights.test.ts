/**
 * Unit Tests: Highlights Studio access control (_admin-auth.ts) and
 * hardened Cloud Render API (netlify/functions/highlights-jobs.ts).
 */

import { randomBytes } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { HandlerResponse } from '@netlify/functions';
import { createSession } from '../../src/middleware/auth';

let mockPlayers: any[] = [];
let blobLookups = 0;
let mockAuditLogs: any[] = [];
const mockScorecardBlobs = new Map<string, any>();
let mockSeasons: any[] = [];
const mockFixturesBySeason = new Map<string, any[]>();

vi.mock('@netlify/blobs', () => ({
  getStore: (opts: { name: string }) => {
    if (opts?.name === 'audit-logs') {
      return {
        get: async () => mockAuditLogs,
        setJSON: async (_key: string, value: any[]) => {
          mockAuditLogs = value;
        },
      };
    }
    if (opts?.name === 'seasons') {
      return {
        get: async () => mockSeasons,
      };
    }
    if (opts?.name === 'fixtures') {
      return {
        get: async (key: string) => mockFixturesBySeason.get(key) ?? [],
      };
    }
    if (opts?.name === 'highlights-uploads') {
      return {
        get: async (key: string) => mockScorecardBlobs.get(key) ?? null,
        setJSON: async (key: string, value: any) => {
          mockScorecardBlobs.set(key, value);
        },
        delete: async (key: string) => {
          mockScorecardBlobs.delete(key);
        },
        list: async () => ({
          blobs: [...mockScorecardBlobs.keys()].map((key) => ({ key })),
        }),
      };
    }
    return {
      get: async () => {
        blobLookups++;
        return mockPlayers;
      },
    };
  },
}));

const { getHighlightsAccess, canAccessHighlights, getAdminNavAccess, _resetAdminAuthCache } = await import(
  '../../netlify/functions/_admin-auth'
);

const {
  handler,
  buildRecentHighlightsFixtures,
  validateYouTubeUrl,
  validateNccaUrl,
  validateMusic,
  validatePlayerName,
  validateScorecardUpload,
  signScorecardDownload,
  verifyScorecardDownload,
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

  it('getAdminNavAccess resolves both finance and highlights flags in one Blobs lookup (0 for members)', async () => {
    expect(await getAdminNavAccess({ userId: 'sa-1', email: 'sa@gscc.org', role: 'member' })).toEqual({
      canAccessFinance: false,
      canAccessHighlights: false,
    });
    expect(blobLookups).toBe(0);

    expect(await getAdminNavAccess({ userId: 'adm-1', email: 'adm@gscc.org', role: 'admin' })).toEqual({
      canAccessFinance: true,
      canAccessHighlights: false,
    });
    expect(blobLookups).toBe(1);

    _resetAdminAuthCache();
    blobLookups = 0;
    expect(await getAdminNavAccess({ userId: 'sm-1', email: 'sm@gscc.org', role: 'admin' })).toEqual({
      canAccessFinance: false,
      canAccessHighlights: true,
    });
    expect(blobLookups).toBe(1);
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
    expect(validateMusic('')).toEqual({ ok: true, value: 'none' });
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
    mockAuditLogs = [];
    mockScorecardBlobs.clear();
    mockSeasons = [];
    mockFixturesBySeason.clear();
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

    // Verify audit log entry written for dispatch
    expect(mockAuditLogs).toHaveLength(1);
    expect(mockAuditLogs[0]).toMatchObject({
      action: 'highlights_render_dispatch',
      target: body.id,
      details: expect.objectContaining({
        job_id: body.id,
        youtube_url: 'https://youtu.be/qcE7-oOF8ic?t=294',
        requested_by: 'Ananya R',
      }),
    });
  });

  it('fails closed (503) if active-runs concurrency check fails, and counts recent in-flight dispatches toward cap', async () => {
    // 1. Fail closed on GitHub 500
    globalThis.fetch = vi.fn(async () => new Response('upstream error', { status: 500 })) as any;
    const failClosedRes = await callHandler({
      httpMethod: 'POST',
      headers: {
        authorization: bearerFor('admin', 'sm-1'),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ youtube_url: 'https://youtu.be/qcE7-oOF8ic' }),
    });
    expect(failClosedRes.statusCode).toBe(503);

    // 2. Two rapid dispatches succeed while GitHub still lists 0 runs; 3rd is blocked with 429
    globalThis.fetch = vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.includes('/runs?per_page=10')) {
        return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
      }
      if (u.includes('/dispatches')) {
        return new Response(null, { status: 204 });
      }
      return new Response('not found', { status: 404 });
    }) as any;

    const req = {
      httpMethod: 'POST',
      headers: {
        authorization: bearerFor('admin', 'sm-1'),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ youtube_url: 'https://youtu.be/qcE7-oOF8ic' }),
    };
    expect((await callHandler(req)).statusCode).toBe(201);
    expect((await callHandler(req)).statusCode).toBe(201);
    expect((await callHandler(req)).statusCode).toBe(429);
  });

  it('writes an audit log entry on artifact delete and invalidates cached completed-run artifacts', async () => {
    let artifactFetchCount = 0;
    const recentIso = new Date().toISOString();
    const oldIso = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();

    globalThis.fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('/runs?per_page=8')) {
        return new Response(
          JSON.stringify({
            workflow_runs: [
              { id: 101, status: 'completed', conclusion: 'success', created_at: recentIso, updated_at: recentIso, display_title: 'Recent Run' },
              { id: 102, status: 'completed', conclusion: 'success', created_at: oldIso, updated_at: oldIso, display_title: 'Old Expired Run' },
            ],
          }),
          { status: 200 }
        );
      }
      if (u.endsWith('/runs/101/artifacts')) {
        artifactFetchCount++;
        return new Response(
          JSON.stringify({ artifacts: [{ id: 9001, name: 'gscc-reel-abc', size_in_bytes: 10_485_760, expired: false }] }),
          { status: 200 }
        );
      }
      if (u.endsWith('/runs/102/artifacts')) {
        artifactFetchCount++;
        return new Response(JSON.stringify({ artifacts: [] }), { status: 200 });
      }
      if (u.endsWith('/jobs')) {
        return new Response(JSON.stringify({ jobs: [{ id: 5001, steps: [] }] }), { status: 200 });
      }
      if (u.endsWith('/actions/artifacts/9001') && (!init?.method || init.method === 'GET')) {
        return new Response(
          JSON.stringify({ id: 9001, name: 'gscc-reel-abc', expired: false, workflow_run: { id: 101 } }),
          { status: 200 }
        );
      }
      if (u.endsWith('/actions/runs/101')) {
        return new Response(JSON.stringify({ id: 101, path: '.github/workflows/render-reel.yml' }), { status: 200 });
      }
      if (u.endsWith('/actions/artifacts/9001') && init?.method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      return new Response('not found', { status: 404 });
    }) as any;

    // First GET fetches artifacts for recent run 101 only (skips >4-day-old run 102)
    const firstGet = await callHandler({ httpMethod: 'GET' });
    expect(firstGet.statusCode).toBe(200);
    expect(artifactFetchCount).toBe(1);

    // Second GET within 15s hits runs cache -> still 1 artifact fetch
    const secondGet = await callHandler({ httpMethod: 'GET' });
    expect(secondGet.statusCode).toBe(200);
    expect(artifactFetchCount).toBe(1);

    // Delete artifact 9001 -> writes audit log and invalidates artifact cache for run 101
    const delRes = await callHandler({
      httpMethod: 'DELETE',
      headers: {
        cookie: cookieFor('super_admin', 'sa-1'),
        origin: 'https://admin.goldenstatecc.org',
      },
      queryStringParameters: { artifactId: '9001' },
    });
    expect(delRes.statusCode).toBe(200);
    expect(mockAuditLogs).toHaveLength(1);
    expect(mockAuditLogs[0]).toMatchObject({
      action: 'highlights_artifact_delete',
      target: '9001',
      details: expect.objectContaining({
        artifact_id: 9001,
        artifact_name: 'gscc-reel-abc',
        run_id: 101,
      }),
    });

    // Next GET refetches artifacts for run 101 because delete cleared its cache
    await callHandler({ httpMethod: 'GET' });
    expect(artifactFetchCount).toBe(2);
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

  it('validates uploaded scorecard extensions, magic bytes, and HMAC download signatures', () => {
    // Valid .xlsx (ZIP header), .xls (OLE2 header & CSV text), .csv, .html
    const zipBytes = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('fake-xlsx-content')]);
    const ole2Bytes = Buffer.concat([
      Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
      Buffer.from('fake-biff-xls'),
    ]);
    const csvText = 'Match:,Pittsburg Pirates vs GSCC Tigers\nResult:,GSCC Tigers won by 8 Wickets\n';
    const htmlText = '<html><body><table><tr><td>Match</td><td>A vs B</td></tr></table></body></html>';

    expect(validateScorecardUpload(zipBytes.toString('base64'), 'match.xlsx').ok).toBe(true);
    expect(validateScorecardUpload(ole2Bytes.toString('base64'), 'match.xls').ok).toBe(true);
    expect(validateScorecardUpload(Buffer.from(csvText).toString('base64'), 'match.xls').ok).toBe(true);
    expect(validateScorecardUpload(Buffer.from(csvText).toString('base64'), 'match.csv').ok).toBe(true);
    expect(validateScorecardUpload(Buffer.from(htmlText).toString('base64'), 'match.html').ok).toBe(true);

    // Reject disallowed extensions, bogus magic bytes, binary executables
    expect(validateScorecardUpload(Buffer.from('MZ\x00\x00exe').toString('base64'), 'evil.exe').ok).toBe(false);
    expect(validateScorecardUpload(Buffer.from('not-a-zip').toString('base64'), 'fake.xlsx').ok).toBe(false);
    expect(validateScorecardUpload(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01]).toString('base64'), 'elf.xls').ok).toBe(false);
    expect(validateScorecardUpload(Buffer.from('plain text without tags').toString('base64'), 'bad.html').ok).toBe(false);

    // HMAC signature verification
    const futureExp = Date.now() + 60_000;
    const sig = signScorecardDownload('abcdef1234', futureExp, 'xls');
    expect(verifyScorecardDownload('abcdef1234', String(futureExp), 'xls', sig)).toBe(true);
    expect(verifyScorecardDownload('abcdef1234', String(futureExp), 'xlsx', sig)).toBe(false);
    expect(verifyScorecardDownload('abcdef1235', String(futureExp), 'xls', sig)).toBe(false);
    expect(verifyScorecardDownload('abcdef1234', String(Date.now() - 1000), 'xls', sig)).toBe(false);
    expect(verifyScorecardDownload('abcdef1234', String(futureExp), 'xls', '0'.repeat(64))).toBe(false);
  });

  it('sends small scorecards inline via gzip+base64 with zero Blobs writes', async () => {
    let dispatchedInputs: any = null;
    globalThis.fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('/runs?per_page=10')) {
        return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
      }
      if (u.includes('/dispatches')) {
        dispatchedInputs = JSON.parse(String(init?.body || '{}')).inputs;
        return new Response(null, { status: 204 });
      }
      return new Response('not found', { status: 404 });
    }) as any;

    const csvContent = 'Match:,Pittsburg Pirates vs GSCC Tigers\nResult:,GSCC Tigers won by 8 Wickets\n';
    const res = await callHandler({
      httpMethod: 'POST',
      headers: {
        authorization: bearerFor('admin', 'sm-1'),
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        youtube_url: 'https://youtu.be/qcE7-oOF8ic',
        scorecard_name: 'pittsburg_vs_tigers.xls',
        scorecard_b64: Buffer.from(csvContent, 'utf8').toString('base64'),
      }),
    });

    expect(res.statusCode).toBe(201);
    expect(mockScorecardBlobs.size).toBe(0);
    expect(dispatchedInputs.scorecard_ext).toBe('xls');
    expect(dispatchedInputs.scorecard_url).toBeUndefined();
    expect(gunzipSync(Buffer.from(dispatchedInputs.scorecard_gz_b64, 'base64')).toString('utf8')).toBe(csvContent);
    expect(mockAuditLogs[0].details).toMatchObject({
      has_scorecard: true,
      scorecard_ext: 'xls',
      scorecard_transfer: 'inline',
    });
  });

  it('stages >45 KB compressed scorecards in ephemeral Blobs with HMAC-signed download URL and enforces download cap', async () => {
    let dispatchedInputs: any = null;
    globalThis.fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('/runs?per_page=10')) {
        return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
      }
      if (u.includes('/dispatches')) {
        dispatchedInputs = JSON.parse(String(init?.body || '{}')).inputs;
        return new Response(null, { status: 204 });
      }
      return new Response('not found', { status: 404 });
    }) as any;

    // 55 KB incompressible ZIP-prefixed payload -> gzipped base64 exceeds 45 KB inline threshold
    const largeXlsx = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), randomBytes(55_000)]);

    // Reject large upload from localhost (unreachable from GitHub Actions)
    const localRes = await callHandler({
      httpMethod: 'POST',
      headers: {
        host: 'localhost:8888',
        authorization: bearerFor('admin', 'sm-1'),
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        youtube_url: 'https://youtu.be/qcE7-oOF8ic',
        scorecard_name: 'big_50over.xlsx',
        scorecard_b64: largeXlsx.toString('base64'),
      }),
    });
    expect(localRes.statusCode).toBe(400);
    expect(mockScorecardBlobs.size).toBe(0);

    // Succeed on production host -> stages Blob and sends signed scorecard_url
    const prodRes = await callHandler({
      httpMethod: 'POST',
      headers: {
        host: 'admin.goldenstatecc.org',
        authorization: bearerFor('admin', 'sm-1'),
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        youtube_url: 'https://youtu.be/qcE7-oOF8ic',
        scorecard_name: 'big_50over.xlsx',
        scorecard_b64: largeXlsx.toString('base64'),
      }),
    });
    expect(prodRes.statusCode).toBe(201);
    expect(mockScorecardBlobs.size).toBe(1);
    expect(dispatchedInputs.scorecard_gz_b64).toBeUndefined();
    expect(dispatchedInputs.scorecard_ext).toBe('xlsx');
    expect(dispatchedInputs.scorecard_url).toMatch(
      /^https:\/\/admin\.goldenstatecc\.org\/\.netlify\/functions\/highlights-jobs\?scorecardJobId=[0-9a-f]{10}&exp=\d+&ext=xlsx&sig=[0-9a-f]{64}$/
    );

    const parsedUrl = new URL(dispatchedInputs.scorecard_url);
    const params = Object.fromEntries(parsedUrl.searchParams.entries());

    // Tampered sig -> 401
    const badSig = await callHandler({
      httpMethod: 'GET',
      headers: {},
      queryStringParameters: { ...params, sig: 'f'.repeat(64) },
    });
    expect(badSig.statusCode).toBe(401);

    // Valid signed download (up to 3 times) returns gzipped original bytes, then deletes blob (4th -> 404)
    for (let i = 0; i < 3; i++) {
      const dl = await callHandler({
        httpMethod: 'GET',
        headers: {},
        queryStringParameters: params,
      });
      expect(dl.statusCode).toBe(200);
      expect(dl.isBase64Encoded).toBe(true);
      expect(dl.headers?.['Content-Type']).toBe('application/gzip');
      const restored = gunzipSync(Buffer.from(dl.body || '', 'base64'));
      expect(restored.equals(largeXlsx)).toBe(true);
    }
    expect(mockScorecardBlobs.size).toBe(0);

    const exhausted = await callHandler({
      httpMethod: 'GET',
      headers: {},
      queryStringParameters: params,
    });
    expect(exhausted.statusCode).toBe(404);
  });

  it('returns recent GSCC fixtures with YouTube URLs via GET ?fixtures=1 (resolving POTM & allowlisted NCCA URLs)', async () => {
    delete process.env.GITHUB_HIGHLIGHTS_TOKEN; // Should still work without GitHub PAT
    mockSeasons = [
      { id: 's-win', name: '2026 Winter T20', startDate: '2026-10-01', isActive: true },
    ];
    mockPlayers.push({ id: 'p-aj', firstName: 'Ajinkya', lastName: 'Thakare' });
    mockFixturesBySeason.set('fixtures-s-win', [
      {
        id: 'f1',
        date: '2026-12-06',
        time: '9:00 AM',
        team: 'GSCC Tigers',
        opponent: 'Pittsburg Pirates',
        division: 'WB-D2',
        result: 'win',
        youtubeVideoUrl: 'https://youtu.be/part1Stream',
        scoringAppUrl: 'https://www.nccacricket.org/NCCA/results/abc123',
        playerOfMatch: 'p-aj',
      },
      {
        id: 'f2',
        date: '2026-11-29',
        time: '1:00 PM',
        team: 'GSCC Bulls',
        opponent: 'Marin Bears',
        division: 'WB-D3',
        result: 'win',
        youtubeVideoUrl: 'https://www.youtube.com/watch?v=bullsStream',
        scoringAppUrl: 'https://cricheroes.com/scorecard/ignored-non-ncca',
      },
      {
        id: 'f3-future',
        date: '2099-05-01',
        time: '9:00 AM',
        team: 'GSCC Bears',
        opponent: 'Future XI',
        division: 'WB-D4',
        youtubeVideoUrl: 'https://youtu.be/futureMatch',
      },
      {
        id: 'f4-bad-url',
        date: '2026-12-01',
        time: '9:00 AM',
        team: 'GSCC Bears',
        opponent: 'Bad URL XI',
        division: 'WB-D4',
        youtubeVideoUrl: 'http://127.0.0.1:4416/ssrf',
      },
    ]);

    const res = await callHandler({
      httpMethod: 'GET',
      queryStringParameters: { fixtures: '1' },
    });
    expect(res.statusCode).toBe(200);
    const { fixtures } = JSON.parse(res.body || '{}');
    expect(fixtures).toHaveLength(2);
    expect(fixtures[0]).toMatchObject({
      id: 'f1',
      team: 'GSCC Tigers',
      opponent: 'Pittsburg Pirates',
      youtubeUrl: 'https://youtu.be/part1Stream',
      scorecardUrl: 'https://www.nccacricket.org/NCCA/results/abc123',
      potmName: 'Ajinkya Thakare',
    });
    expect(fixtures[1]).toMatchObject({
      id: 'f2',
      scorecardUrl: '', // Non-NCCA scoringAppUrl cleanly stripped
      potmName: '',
    });

    // Pure helper deduplicates identical YouTube URLs
    const deduped = buildRecentHighlightsFixtures(
      [
        {
          season: { name: 'S1', startDate: '2026-01-01', isActive: true },
          fixtures: [
            { id: 'a', date: '2026-12-06', time: '9:00 AM', team: 'Tigers', opponent: 'A', division: 'D2', youtubeVideoUrl: 'https://youtu.be/dup' } as any,
            { id: 'b', date: '2026-12-05', time: '9:00 AM', team: 'Tigers', opponent: 'B', division: 'D2', youtubeVideoUrl: 'https://youtu.be/dup' } as any,
          ],
        },
      ],
      [],
      '2026-12-10'
    );
    expect(deduped).toHaveLength(1);
    expect(deduped[0].id).toBe('a');
  });

  it('validates optional youtube_url_part2 and forwards it in workflow_dispatch inputs & audit log', async () => {
    let dispatchedInputs: Record<string, string> = {};
    globalThis.fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('/runs?per_page=10')) {
        return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
      }
      if (u.includes('/dispatches')) {
        dispatchedInputs = JSON.parse(String(init?.body || '{}')).inputs;
        return new Response(null, { status: 204 });
      }
      return new Response('not found', { status: 404 });
    }) as any;

    const badPart2 = await callHandler({
      httpMethod: 'POST',
      headers: { authorization: bearerFor('admin', 'sm-1'), 'content-type': 'application/json' },
      body: JSON.stringify({
        youtube_url: 'https://youtu.be/part1',
        youtube_url_part2: 'http://127.0.0.1:4416/ssrf',
      }),
    });
    expect(badPart2.statusCode).toBe(400);

    const dupPart2 = await callHandler({
      httpMethod: 'POST',
      headers: { authorization: bearerFor('admin', 'sm-1'), 'content-type': 'application/json' },
      body: JSON.stringify({
        youtube_url: 'https://youtu.be/part1',
        youtube_url_part2: 'https://youtu.be/part1',
      }),
    });
    expect(dupPart2.statusCode).toBe(400);

    const okRes = await callHandler({
      httpMethod: 'POST',
      headers: { authorization: bearerFor('admin', 'sm-1'), 'content-type': 'application/json' },
      body: JSON.stringify({
        youtube_url: 'https://youtu.be/part1',
        youtube_url_part2: 'https://youtu.be/part2',
      }),
    });
    expect(okRes.statusCode).toBe(201);
    expect(dispatchedInputs.youtube_url).toBe('https://youtu.be/part1');
    expect(dispatchedInputs.youtube_url_part2).toBe('https://youtu.be/part2');
    expect(mockAuditLogs[0]?.details?.youtube_url_part2).toBe('https://youtu.be/part2');
  });

  it('cancels active workflow runs with IDOR check, audit logging, and 409 handling', async () => {
    globalThis.fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith('/actions/runs/555')) {
        return new Response(JSON.stringify({ id: 555, path: '.github/workflows/other.yml' }), { status: 200 });
      }
      if (u.endsWith('/actions/runs/701')) {
        return new Response(JSON.stringify({ id: 701, path: '.github/workflows/render-reel.yml' }), { status: 200 });
      }
      if (u.endsWith('/actions/runs/701/cancel') && init?.method === 'POST') {
        return new Response(null, { status: 202 });
      }
      if (u.endsWith('/actions/runs/702')) {
        return new Response(JSON.stringify({ id: 702, path: '.github/workflows/render-reel.yml' }), { status: 200 });
      }
      if (u.endsWith('/actions/runs/702/cancel') && init?.method === 'POST') {
        return new Response(JSON.stringify({ message: 'Cannot cancel completed run' }), { status: 409 });
      }
      return new Response('not found', { status: 404 });
    }) as any;

    const badId = await callHandler({
      httpMethod: 'POST',
      headers: { authorization: bearerFor('super_admin', 'sa-1'), 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'cancel', run_id: 'not-a-number' }),
    });
    expect(badId.statusCode).toBe(400);

    const idorCancel = await callHandler({
      httpMethod: 'POST',
      headers: { authorization: bearerFor('super_admin', 'sa-1'), 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'cancel', run_id: 555 }),
    });
    expect(idorCancel.statusCode).toBe(404);

    const okCancel = await callHandler({
      httpMethod: 'POST',
      headers: {
        cookie: cookieFor('super_admin', 'sa-1'),
        origin: 'https://admin.goldenstatecc.org',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ action: 'cancel', run_id: 701 }),
    });
    expect(okCancel.statusCode).toBe(200);
    expect(JSON.parse(okCancel.body || '{}')).toEqual({ ok: true, cancelled_run_id: 701 });
    expect(mockAuditLogs[0]).toMatchObject({
      action: 'highlights_render_cancel',
      target: '701',
      details: { run_id: 701 },
    });

    const alreadyDone = await callHandler({
      httpMethod: 'POST',
      headers: { authorization: bearerFor('super_admin', 'sa-1'), 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'cancel', run_id: 702 }),
    });
    expect(alreadyDone.statusCode).toBe(409);
  });

  it('validates optional framing (standard default, pitch opt-in) and forwards pitch to workflow_dispatch', async () => {
    let dispatchedInputs: Record<string, string> = {};
    globalThis.fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('/runs?per_page=10')) {
        return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
      }
      if (u.includes('/dispatches')) {
        dispatchedInputs = JSON.parse(String(init?.body || '{}')).inputs;
        return new Response(null, { status: 204 });
      }
      return new Response('not found', { status: 404 });
    }) as any;

    const badFraming = await callHandler({
      httpMethod: 'POST',
      headers: { authorization: bearerFor('admin', 'sm-1'), 'content-type': 'application/json' },
      body: JSON.stringify({ youtube_url: 'https://youtu.be/abc123', framing: 'zoom-extreme' }),
    });
    expect(badFraming.statusCode).toBe(400);

    const stdRes = await callHandler({
      httpMethod: 'POST',
      headers: { authorization: bearerFor('admin', 'sm-1'), 'content-type': 'application/json' },
      body: JSON.stringify({ youtube_url: 'https://youtu.be/abc123', framing: 'standard' }),
    });
    expect(stdRes.statusCode).toBe(201);
    expect(dispatchedInputs.framing).toBeUndefined();

    const pitchRes = await callHandler({
      httpMethod: 'POST',
      headers: { authorization: bearerFor('admin', 'sm-1'), 'content-type': 'application/json' },
      body: JSON.stringify({ youtube_url: 'https://youtu.be/abc123', framing: 'pitch' }),
    });
    expect(pitchRes.statusCode).toBe(201);
    expect(dispatchedInputs.framing).toBe('pitch');
    expect(mockAuditLogs[0]?.details?.framing).toBe('standard');
    expect(mockAuditLogs[1]?.details?.framing).toBe('pitch');
  });
});

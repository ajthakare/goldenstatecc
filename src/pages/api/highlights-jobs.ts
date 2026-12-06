import type { APIRoute } from 'astro';
import { sessionFromHeaders } from '../../middleware/auth';
import { getHighlightsAccess } from '../../../netlify/functions/_admin-auth';

export const prerender = false;

const DEFAULT_REPO = 'kchetan/cricket-highlights';
const DEFAULT_WORKFLOW = 'render-reel.yml';
const DEFAULT_REF = 'main';

function getConfig() {
  const token = (
    process.env.GITHUB_HIGHLIGHTS_TOKEN ||
    import.meta.env.GITHUB_HIGHLIGHTS_TOKEN ||
    process.env.GITHUB_TOKEN ||
    import.meta.env.GITHUB_TOKEN ||
    ''
  ).trim();
  const repo = (process.env.GSCC_GITHUB_REPO || import.meta.env.GSCC_GITHUB_REPO || DEFAULT_REPO).trim();
  const workflow = (process.env.GSCC_GITHUB_WORKFLOW || import.meta.env.GSCC_GITHUB_WORKFLOW || DEFAULT_WORKFLOW).trim();
  const ref = (process.env.GSCC_GITHUB_REF || import.meta.env.GSCC_GITHUB_REF || DEFAULT_REF).trim();
  return { token, repo, workflow, ref };
}

function ghHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'gscc-highlights-studio',
  };
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function authorizeHighlightsRequest(
  request: Request
): Promise<{ denied: Response; requesterName: '' } | { denied: null; requesterName: string }> {
  const headers: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  const session = sessionFromHeaders(headers);
  if (!session) {
    return { denied: jsonResponse({ error: 'Authentication required.' }, 401), requesterName: '' };
  }
  const { allowed, requesterName } = await getHighlightsAccess(session);
  if (!allowed) {
    return {
      denied: jsonResponse(
        { error: 'Forbidden: Highlights Studio is restricted to Super Admins and Social Media Managers.' },
        403
      ),
      requesterName: '',
    };
  }
  return { denied: null, requesterName };
}

function stripAnsi(text: string): string {
  // Remove ANSI color codes and GitHub Actions internal group markers
  return text.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').replace(/\r/g, '');
}

function formatLogLines(rawText: string, maxLines = 160): string[] {
  const cleaned = stripAnsi(rawText);
  const out: string[] = [];
  for (const rawLine of cleaned.split('\n')) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    // Strip ISO-8601 nanosecond timestamp prefix from GitHub Actions logs -> compact [HH:MM:SS]
    const m = line.match(/^\d{4}-\d{2}-\d{2}T(\d{2}:\d{2}:\d{2})\.\d+Z\s?(.*)$/);
    const body = m ? m[2] : line;
    if (body.startsWith('##[endgroup]') || body.startsWith('##[debug]')) continue;
    const prettyBody = body.replace(/^##\[group\]/, '▸ ');
    out.push(m ? `[${m[1]}] ${prettyBody}` : prettyBody);
  }
  return out.slice(-maxLines);
}

/**
 * GET /api/highlights-jobs
 * - Default: returns GitHub Actions config + latest workflow runs + live step progress + active artifacts.
 * - ?jobId=<id>&logs=1: returns tail of job console logs (no GitHub repo access needed by caller).
 * - ?artifactId=<id>&download=1: redirects browser to GitHub's short-lived signed ZIP URL for direct download.
 */
export const GET: APIRoute = async ({ request, url }) => {
  const auth = await authorizeHighlightsRequest(request);
  if (auth.denied) return auth.denied;

  const { token, repo, workflow, ref } = getConfig();
  const actionsUrl = `https://github.com/${repo}/actions/workflows/${workflow}`;

  if (!token) {
    return jsonResponse({
      configured: false,
      repo,
      workflow,
      ref,
      actions_url: actionsUrl,
      runs: [],
    });
  }

  // 1. Direct artifact download via GitHub signed 302 redirect (bypasses repo login & 6MB function body limits)
  const dlArtifactId = (url.searchParams.get('artifactId') || '').trim();
  if (url.searchParams.get('download') === '1' && /^\d+$/.test(dlArtifactId)) {
    try {
      const res = await fetch(
        `https://api.github.com/repos/${repo}/actions/artifacts/${dlArtifactId}/zip`,
        { headers: ghHeaders(token), redirect: 'manual' }
      );
      const location = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && location) {
        return new Response(null, {
          status: 302,
          headers: {
            Location: location,
            'Cache-Control': 'no-store',
          },
        });
      }
      if (res.status === 404 || res.status === 410) {
        return jsonResponse({ error: 'Artifact has been deleted or expired.' }, 404);
      }
      const txt = await res.text();
      return jsonResponse({ error: `Could not fetch download link (${res.status}): ${txt.slice(0, 220)}` }, 502);
    } catch (err) {
      return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  }

  // 2. Job console log viewer (server-proxied so non-repo Social Media Managers can read progress/error logs)
  const logJobId = (url.searchParams.get('jobId') || '').trim();
  if (url.searchParams.get('logs') === '1' && /^\d+$/.test(logJobId)) {
    try {
      const res = await fetch(
        `https://api.github.com/repos/${repo}/actions/jobs/${logJobId}/logs`,
        { headers: ghHeaders(token), redirect: 'follow' }
      );
      if (res.status === 404 || res.status === 410) {
        return jsonResponse({
          ok: true,
          pending: true,
          lines: [],
          message: 'Console logs become available once the cloud runner finishes this job. Live step progress is shown above.',
        });
      }
      if (!res.ok) {
        const txt = await res.text();
        return jsonResponse({ ok: false, error: `Could not load logs (${res.status}): ${txt.slice(0, 200)}` }, 502);
      }
      const rawText = await res.text();
      return jsonResponse({ ok: true, pending: false, lines: formatLogLines(rawText, 160) });
    } catch (err) {
      return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    }
  }

  try {
    const res = await fetch(
      `https://api.github.com/repos/${repo}/actions/workflows/${workflow}/runs?per_page=8`,
      { headers: ghHeaders(token) }
    );
    if (!res.ok) {
      const txt = await res.text();
      return jsonResponse({
        configured: true,
        repo,
        workflow,
        ref,
        actions_url: actionsUrl,
        runs: [],
        error: `GitHub API (${res.status}): ${txt.slice(0, 220)}`,
      });
    }

    const data = await res.json();
    const rawRuns: Array<Record<string, unknown>> = data.workflow_runs || [];

    const runs = await Promise.all(
      rawRuns.map(async (r, idx) => {
        let artifacts: Array<{ id: number; name: string; size_mb: number; expired: boolean }> = [];
        let jobId: number | null = null;
        let currentStep = '';
        let completedSteps = 0;
        let totalSteps = 0;
        let progressPct = r.status === 'completed' ? 100 : r.status === 'queued' ? 4 : 10;
        let steps: Array<{
          number: number;
          name: string;
          status: string;
          conclusion: string | null;
          started_at: string | null;
          completed_at: string | null;
        }> = [];

        const shouldFetchJobs =
          Boolean(r.id) && (r.status !== 'completed' || idx < 5);

        const [artData, jobsData] = await Promise.all([
          r.status === 'completed' && r.id
            ? fetch(`https://api.github.com/repos/${repo}/actions/runs/${r.id}/artifacts`, {
                headers: ghHeaders(token),
              })
                .then((resA) => (resA.ok ? resA.json() : null))
                .catch(() => null)
            : Promise.resolve(null),
          shouldFetchJobs
            ? fetch(`https://api.github.com/repos/${repo}/actions/runs/${r.id}/jobs`, {
                headers: ghHeaders(token),
              })
                .then((resJ) => (resJ.ok ? resJ.json() : null))
                .catch(() => null)
            : Promise.resolve(null),
        ]);

        if (artData && Array.isArray(artData.artifacts)) {
          artifacts = artData.artifacts
            .filter((a: Record<string, unknown>) => !a.expired)
            .map((a: Record<string, unknown>) => ({
              id: Number(a.id),
              name: String(a.name || 'artifact'),
              size_mb: Math.round((Number(a.size_in_bytes || 0) / (1024 * 1024)) * 10) / 10,
              expired: Boolean(a.expired),
            }));
        }

        const primaryJob = Array.isArray(jobsData?.jobs) ? jobsData.jobs[0] : null;
        if (primaryJob) {
          jobId = Number(primaryJob.id) || null;
          const rawSteps: Array<Record<string, unknown>> = Array.isArray(primaryJob.steps) ? primaryJob.steps : [];
          // Hide internal GitHub setup/post boilerplate steps for cleaner user-facing progress
          const visibleSteps = rawSteps.filter((s) => {
            const nm = String(s.name || '');
            return nm && !nm.startsWith('Set up job') && !nm.startsWith('Complete job') && !nm.startsWith('Post ');
          });
          steps = visibleSteps.map((s) => ({
            number: Number(s.number || 0),
            name: String(s.name || ''),
            status: String(s.status || 'queued'),
            conclusion: s.conclusion ? String(s.conclusion) : null,
            started_at: s.started_at ? String(s.started_at) : null,
            completed_at: s.completed_at ? String(s.completed_at) : null,
          }));
          totalSteps = steps.length;
          completedSteps = steps.filter((s) => s.status === 'completed').length;
          const active = steps.find((s) => s.status === 'in_progress');
          const failed = steps.find((s) => s.conclusion === 'failure');
          if (active) {
            currentStep = active.name;
            progressPct = totalSteps > 0 ? Math.min(95, Math.max(8, Math.round(((completedSteps + 0.5) / totalSteps) * 100))) : 25;
          } else if (failed) {
            currentStep = `Failed at: ${failed.name}`;
            progressPct = totalSteps > 0 ? Math.round((completedSteps / totalSteps) * 100) : 100;
          } else if (r.status === 'completed') {
            currentStep = r.conclusion === 'success' ? 'Reel ready to download' : String(r.conclusion || 'Completed');
            progressPct = 100;
          } else if (r.status === 'queued') {
            currentStep = 'Waiting for cloud runner…';
            progressPct = 5;
          }
        } else if (r.status === 'queued') {
          currentStep = 'Waiting for cloud runner…';
        }

        return {
          id: r.id,
          job_id: jobId,
          status: r.status,
          conclusion: r.conclusion,
          created_at: r.created_at,
          updated_at: r.updated_at,
          html_url: r.html_url,
          display_title: r.display_title || r.name || 'Render Cricket Highlights Reel',
          current_step: currentStep,
          completed_steps: completedSteps,
          total_steps: totalSteps,
          progress_pct: progressPct,
          steps,
          artifacts,
        };
      })
    );

    return jsonResponse({ configured: true, repo, workflow, ref, actions_url: actionsUrl, runs });
  } catch (err) {
    return jsonResponse({
      configured: true,
      repo,
      workflow,
      ref,
      actions_url: actionsUrl,
      runs: [],
      error: err instanceof Error ? err.message : String(err),
    });
  }
};

/**
 * POST /api/highlights-jobs
 * Dispatches render-reel.yml directly on GitHub Actions (Super Admin & Social Media Manager only).
 */
export const POST: APIRoute = async ({ request }) => {
  const auth = await authorizeHighlightsRequest(request);
  if (auth.denied) return auth.denied;

  const { token, repo, workflow, ref } = getConfig();
  if (!token) {
    return jsonResponse(
      {
        error:
          'GITHUB_HIGHLIGHTS_TOKEN is not configured in goldenstatecc/.env (or Netlify env vars). Create a fine-grained GitHub PAT with Actions: Read & Write on kchetan/cricket-highlights.',
      },
      400
    );
  }

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: 'Invalid JSON request body.' }, 400);
  }

  const youtubeUrl = String(body.youtube_url || '').trim();
  if (!/^https?:\/\//i.test(youtubeUrl)) {
    return jsonResponse({ error: 'A valid YouTube URL is required.' }, 400);
  }

  const jobId = Math.random().toString(16).slice(2, 12);
  const mode = body.mode === 'both' ? 'both' : 'gscc-only';
  const inputs = {
    job_id: jobId,
    youtube_url: youtubeUrl,
    ncca_url: String(body.ncca_url || '').trim(),
    mode,
    music: String(body.music || 'default_hype_beat.wav').trim(),
    no_ground_audio: String(Boolean(body.no_ground_audio)).toLowerCase(),
    neutral: String(Boolean(body.neutral)).toLowerCase(),
    player: String(body.player || '').trim(),
    innings: ['1', '2'].includes(String(body.innings || '').trim()) ? String(body.innings).trim() : '',
    requested_by: auth.requesterName,
  };

  try {
    const res = await fetch(
      `https://api.github.com/repos/${repo}/actions/workflows/${workflow}/dispatches`,
      {
        method: 'POST',
        headers: { ...ghHeaders(token), 'Content-Type': 'application/json' },
        body: JSON.stringify({ ref, inputs }),
      }
    );
    if (!res.ok) {
      const txt = await res.text();
      return jsonResponse({ error: `GitHub dispatch failed (${res.status}): ${txt.slice(0, 300)}` }, 502);
    }

    const actionsUrl = `https://github.com/${repo}/actions/workflows/${workflow}`;
    return jsonResponse(
      {
        id: jobId,
        status: 'dispatched',
        stage: `Render started by ${auth.requesterName}`,
        requested_by: auth.requesterName,
        github_run_url: actionsUrl,
        logs: [`Dispatched by ${auth.requesterName} (${workflow} on ${repo}@${ref}, job #${jobId}).`],
      },
      201
    );
  } catch (err) {
    return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
};

/**
 * DELETE /api/highlights-jobs?artifactId=<id>
 * Deletes a GitHub Actions artifact to free up repository artifact storage immediately.
 */
export const DELETE: APIRoute = async ({ request, url }) => {
  const auth = await authorizeHighlightsRequest(request);
  if (auth.denied) return auth.denied;

  const { token, repo } = getConfig();
  if (!token) {
    return jsonResponse({ error: 'GITHUB_HIGHLIGHTS_TOKEN is not configured.' }, 400);
  }

  const artifactId = (url.searchParams.get('artifactId') || '').trim();
  if (!/^\d+$/.test(artifactId)) {
    return jsonResponse({ error: 'A numeric artifactId query parameter is required.' }, 400);
  }

  try {
    const res = await fetch(
      `https://api.github.com/repos/${repo}/actions/artifacts/${artifactId}`,
      {
        method: 'DELETE',
        headers: ghHeaders(token),
      }
    );
    if (res.status === 204 || res.ok) {
      return jsonResponse({ ok: true, deleted_artifact_id: Number(artifactId) });
    }
    if (res.status === 404) {
      return jsonResponse({ ok: true, deleted_artifact_id: Number(artifactId), already_deleted: true });
    }
    const txt = await res.text();
    return jsonResponse({ error: `GitHub delete failed (${res.status}): ${txt.slice(0, 260)}` }, 502);
  } catch (err) {
    return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
};

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { getStore } from '@netlify/blobs';
import type { Handler, HandlerEvent, HandlerContext } from '@netlify/functions';
import { sessionFromHeaders } from '../../src/middleware/auth';
import type { Fixture, Player, Season } from '../../src/types/player';
import { addAuditLog } from '../../src/utils/auditLog';
import { getHighlightsAccess } from './_admin-auth';

const DEFAULT_REPO = 'kchetan/cricket-highlights';
const DEFAULT_WORKFLOW = 'render-reel.yml';
const DEFAULT_REF = 'main';
const MAX_CONCURRENT_RUNS = 2;
const RECENT_DISPATCH_WINDOW_MS = 30_000; // 30s window to bridge GitHub Actions run-creation lag
const MAX_LOG_BYTES = 2 * 1024 * 1024; // 2 MB tail cap
const MAX_SCORECARD_BYTES = 4 * 1024 * 1024; // 4 MB raw scorecard upload cap
const INLINE_SCORECARD_MAX_B64_CHARS = 45_000; // Fits safely under GitHub's 65 KB workflow_dispatch inputs cap
const SCORECARD_BLOB_STORE = 'highlights-uploads';
const SCORECARD_URL_TTL_MS = 60 * 60_000; // 60 min (covers queue wait + 45-min runner timeout)
const SCORECARD_MAX_DOWNLOADS = 3;
const RUNS_CACHE_TTL_MS = 15_000; // 15s shared runs snapshot cache (bypassed on ?fresh=1)
const FIXTURES_CACHE_TTL_MS = 60_000; // 60s cache for recent club fixtures dropdown
const MAX_RECENT_FIXTURES = 15;
const COMPLETED_ARTIFACTS_TTL_MS = 10 * 60_000; // 10 min cache for completed-run artifacts
const COMPLETED_JOBS_TTL_MS = 60 * 60_000; // 1 hr cache for immutable completed-run jobs/steps
const ARTIFACT_RETENTION_CUTOFF_MS = 4 * 24 * 60 * 60 * 1000; // artifacts expire in 3 days
const MAX_PER_RUN_CACHE_ENTRIES = 50;

const ALLOWED_SCORECARD_EXTS = new Set(['xls', 'xlsx', 'csv', 'html']);
const PUBLIC_SCORECARD_HOST_RE = /^((admin\.)?goldenstatecc\.org|[a-z0-9-]+--goldenstatecc\.netlify\.app)$/i;

const ALLOWED_YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
]);

const ALLOWED_NCCA_HOSTS = new Set([
  'nccacricket.org',
  'www.nccacricket.org',
  'cricclubs.com',
  'www.cricclubs.com',
]);

const ALLOWED_MUSIC = new Set(['default_hype_beat.wav', 'none']);
const ALLOWED_MODES = new Set(['gscc-only', 'both']);
const ALLOWED_INNINGS = new Set(['', '1', '2']);
const ALLOWED_FRAMING = new Set(['standard', 'pitch']);
const PLAYER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 .'\-]{0,59}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const WORKFLOW_RE = /^[A-Za-z0-9_.-]+\.ya?ml$/;
const REF_RE = /^[A-Za-z0-9._/-]{1,100}$/;

const NO_STORE_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store, private',
  Vary: 'Cookie, Authorization',
};

interface CachedRunsPayload {
  at: number;
  cacheKey: string;
  runIds: Set<number>;
  payload: Record<string, unknown>;
}

interface ArtifactSummary {
  id: number;
  name: string;
  size_mb: number;
  expired: boolean;
}

interface StepSummary {
  number: number;
  name: string;
  status: string;
  conclusion: string | null;
  started_at: string | null;
  completed_at: string | null;
}

interface CachedCompletedJob {
  at: number;
  jobId: number | null;
  steps: StepSummary[];
}

interface CachedCompletedArtifacts {
  at: number;
  artifacts: ArtifactSummary[];
}

export interface RecentHighlightsFixture {
  id: string;
  date: string;
  team: string;
  opponent: string;
  division: string;
  seasonName: string;
  result: string;
  youtubeUrl: string;
  scorecardUrl: string;
  potmName: string;
}

let runsCache: CachedRunsPayload | null = null;
let fixturesCache: { at: number; fixtures: RecentHighlightsFixture[] } | null = null;
const completedArtifactsCache = new Map<string, CachedCompletedArtifacts>();
const completedJobsCache = new Map<string, CachedCompletedJob>();
const recentDispatches: Array<{ at: number; jobId: string }> = [];

function pruneMapSize<K, V>(map: Map<K, V>, maxSize: number) {
  while (map.size > maxSize) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

function pruneRecentDispatches(now: number) {
  for (let i = recentDispatches.length - 1; i >= 0; i--) {
    if (now - recentDispatches[i].at > RECENT_DISPATCH_WINDOW_MS) {
      recentDispatches.splice(i, 1);
    }
  }
}

/** Tests only: clear all in-memory caches and recent dispatch tracking. */
export function _resetRunsCache(): void {
  runsCache = null;
  fixturesCache = null;
  completedArtifactsCache.clear();
  completedJobsCache.clear();
  recentDispatches.length = 0;
}

function getConfig() {
  // Strictly runtime process.env only — never import.meta.env (avoids build-time secret inlining)
  // and never fall back to a generic GITHUB_TOKEN with potentially broader repo scopes.
  const token = (process.env.GITHUB_HIGHLIGHTS_TOKEN || '').trim();
  const rawRepo = (process.env.GSCC_GITHUB_REPO || DEFAULT_REPO).trim();
  const rawWorkflow = (process.env.GSCC_GITHUB_WORKFLOW || DEFAULT_WORKFLOW).trim();
  const rawRef = (process.env.GSCC_GITHUB_REF || DEFAULT_REF).trim();
  return {
    token,
    repo: REPO_RE.test(rawRepo) ? rawRepo : DEFAULT_REPO,
    workflow: WORKFLOW_RE.test(rawWorkflow) ? rawWorkflow : DEFAULT_WORKFLOW,
    ref: REF_RE.test(rawRef) ? rawRef : DEFAULT_REF,
  };
}

function ghHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'gscc-highlights-studio',
  };
}

function jsonResponse(statusCode: number, data: unknown) {
  return {
    statusCode,
    headers: NO_STORE_HEADERS,
    body: JSON.stringify(data),
  };
}

function getHeader(headers: Record<string, string | undefined> | undefined, name: string): string {
  if (!headers) return '';
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && typeof v === 'string') return v;
  }
  return '';
}

function usesBearerAuth(headers: Record<string, string | undefined> | undefined): boolean {
  const auth = getHeader(headers, 'authorization');
  return /^Bearer\s+\S+/i.test(auth);
}

/**
 * Same-origin CSRF check for cookie-authenticated state-changing requests (POST / DELETE).
 * Native app Bearer-authenticated calls are not vulnerable to cookie CSRF and bypass this check.
 */
export function isSameOriginRequest(event: Pick<HandlerEvent, 'headers' | 'rawUrl'>): boolean {
  if (usesBearerAuth(event.headers)) return true;

  const host = (getHeader(event.headers, 'x-forwarded-host') || getHeader(event.headers, 'host'))
    .split(',')[0]
    .trim()
    .toLowerCase();

  let expectedHost = host;
  if (!expectedHost && event.rawUrl) {
    try {
      expectedHost = new URL(event.rawUrl).host.toLowerCase();
    } catch {
      expectedHost = '';
    }
  }
  if (!expectedHost) return false;

  const originHeader = getHeader(event.headers, 'origin').trim();
  const refererHeader = getHeader(event.headers, 'referer').trim();
  const candidate = originHeader || refererHeader;
  if (!candidate) return false;

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    return parsed.host.toLowerCase() === expectedHost;
  } catch {
    return false;
  }
}

export type ValidationResult =
  | { ok: true; value: string; error?: undefined }
  | { ok: false; error: string; value?: undefined };

export function validateYouTubeUrl(raw: unknown): ValidationResult {
  const str = String(raw ?? '').trim();
  if (!str || str.length > 500) {
    return { ok: false, error: 'A valid HTTPS YouTube URL is required.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(str);
  } catch {
    return { ok: false, error: 'A valid HTTPS YouTube URL is required.' };
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    return { ok: false, error: 'YouTube URL must use HTTPS without embedded credentials.' };
  }
  if (!ALLOWED_YOUTUBE_HOSTS.has(parsed.hostname.toLowerCase())) {
    return { ok: false, error: 'YouTube URL must be on youtube.com or youtu.be.' };
  }
  return { ok: true, value: parsed.toString() };
}

export function validateNccaUrl(raw: unknown): ValidationResult {
  const str = String(raw ?? '').trim();
  if (!str) return { ok: true, value: '' };
  if (str.length > 500) {
    return { ok: false, error: 'Scorecard URL is too long (max 500 characters).' };
  }
  let parsed: URL;
  try {
    parsed = new URL(str);
  } catch {
    return { ok: false, error: 'Scorecard URL must be a valid HTTPS link.' };
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    return { ok: false, error: 'Scorecard URL must use HTTPS without embedded credentials.' };
  }
  if (!ALLOWED_NCCA_HOSTS.has(parsed.hostname.toLowerCase())) {
    return { ok: false, error: 'Scorecard URL must be on nccacricket.org or cricclubs.com.' };
  }
  return { ok: true, value: parsed.toString() };
}

export function validateMusic(raw: unknown): ValidationResult {
  const str = String(raw ?? '').trim() || 'none';
  if (!ALLOWED_MUSIC.has(str)) {
    return { ok: false, error: 'Invalid music track selection.' };
  }
  return { ok: true, value: str };
}

export function validatePlayerName(raw: unknown): ValidationResult {
  const str = String(raw ?? '').trim();
  if (!str) return { ok: true, value: '' };
  if (!PLAYER_NAME_RE.test(str)) {
    return {
      ok: false,
      error: "Player spotlight must be 1–60 characters starting with a letter/number (letters, numbers, spaces, ., ', -).",
    };
  }
  return { ok: true, value: str };
}

export function isAllowedDownloadRedirect(location: string): boolean {
  try {
    const parsed = new URL(location);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'github.com' ||
      host.endsWith('.github.com') ||
      host.endsWith('.githubusercontent.com') ||
      host.endsWith('.blob.core.windows.net')
    );
  } catch {
    return false;
  }
}

export type ScorecardValidationResult =
  | { ok: true; empty: true; ext?: undefined; rawBytes?: undefined; gzB64?: undefined; error?: undefined }
  | { ok: true; empty: false; ext: string; rawBytes: number; gzB64: string; error?: undefined }
  | { ok: false; empty?: undefined; ext?: undefined; rawBytes?: undefined; gzB64?: undefined; error: string };

const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const OLE2_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

export function validateScorecardUpload(rawB64: unknown, rawName: unknown): ScorecardValidationResult {
  const str = String(rawB64 ?? '').trim();
  if (!str) return { ok: true, empty: true };

  const nameStr = String(rawName ?? 'scorecard.xlsx').trim();
  const extMatch = nameStr.toLowerCase().match(/\.([a-z0-9]+)$/);
  const ext = extMatch ? extMatch[1] : '';
  if (!ALLOWED_SCORECARD_EXTS.has(ext)) {
    return { ok: false, error: 'Scorecard file must be .xls, .xlsx, .csv, or .html.' };
  }

  const stripped = str.includes(',') && str.startsWith('data:') ? str.slice(str.indexOf(',') + 1) : str;
  const compact = stripped.replace(/\s+/g, '');
  if (!compact || !/^[A-Za-z0-9+/=]+$/.test(compact)) {
    return { ok: false, error: 'Uploaded scorecard file is not valid base64.' };
  }
  const maxB64Len = Math.ceil((MAX_SCORECARD_BYTES * 4) / 3) + 16;
  if (compact.length > maxB64Len) {
    return { ok: false, error: 'Scorecard file exceeds the 4 MB maximum upload size.' };
  }

  const buf = Buffer.from(compact, 'base64');
  if (buf.length === 0) {
    return { ok: false, error: 'Uploaded scorecard file is empty.' };
  }
  if (buf.length > MAX_SCORECARD_BYTES) {
    return { ok: false, error: 'Scorecard file exceeds the 4 MB maximum upload size.' };
  }

  // Magic-byte & structure verification (blocks executables / unrelated binaries)
  const isZip = buf.length >= 4 && buf.subarray(0, 4).equals(ZIP_MAGIC);
  const isOle2 = buf.length >= 8 && buf.subarray(0, 8).equals(OLE2_MAGIC);
  const hasNul = buf.includes(0);

  if (ext === 'xlsx') {
    if (!isZip) {
      return { ok: false, error: 'Invalid .xlsx file (expected Excel OOXML workbook).' };
    }
  } else if (ext === 'xls') {
    if (!isOle2 && !isZip && hasNul) {
      return { ok: false, error: 'Invalid .xls file (expected Excel spreadsheet, HTML table, or CSV export).' };
    }
  } else if (ext === 'csv') {
    if (hasNul) {
      return { ok: false, error: 'Invalid .csv file (binary data detected).' };
    }
  } else if (ext === 'html') {
    const sample = buf.subarray(0, Math.min(buf.length, 4096)).toString('utf8');
    if (hasNul || !/<(?:!doctype|html|table|div|body|tr)\b/i.test(sample)) {
      return { ok: false, error: 'Invalid .html scorecard file.' };
    }
  }

  const gzB64 = gzipSync(buf, { level: 9 }).toString('base64');
  return { ok: true, empty: false, ext, rawBytes: buf.length, gzB64 };
}

export function signScorecardDownload(jobId: string, expMs: number, ext: string): string {
  const secret = (process.env.SESSION_SECRET || '').trim();
  if (!secret) throw new Error('SESSION_SECRET is not configured');
  return createHmac('sha256', secret).update(`scorecard:${jobId}:${expMs}:${ext}`).digest('hex');
}

export function verifyScorecardDownload(
  jobId: string,
  expStr: string,
  ext: string,
  sigHex: string,
  nowMs = Date.now()
): boolean {
  const secret = (process.env.SESSION_SECRET || '').trim();
  if (!secret) return false;
  if (!/^[0-9a-f]{10}$/.test(jobId)) return false;
  if (!ALLOWED_SCORECARD_EXTS.has(ext)) return false;
  if (!/^\d+$/.test(expStr)) return false;
  const expMs = Number(expStr);
  if (!Number.isFinite(expMs) || expMs <= nowMs) return false;
  if (!/^[0-9a-f]{64}$/i.test(sigHex)) return false;

  const expected = createHmac('sha256', secret).update(`scorecard:${jobId}:${expMs}:${ext}`).digest('hex');
  try {
    return timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(sigHex.toLowerCase(), 'hex'));
  } catch {
    return false;
  }
}

interface StoredScorecardBlob {
  gzB64: string;
  ext: string;
  expiresAt: number;
  remainingDownloads: number;
}

function getScorecardUploadsStore() {
  return getStore({
    name: SCORECARD_BLOB_STORE,
    siteID: process.env.SITE_ID || '',
    token: process.env.NETLIFY_AUTH_TOKEN || '',
  });
}

async function pruneExpiredScorecards(nowMs: number): Promise<void> {
  try {
    const store = getScorecardUploadsStore();
    if (typeof store.list !== 'function') return;
    const { blobs } = await store.list();
    for (const blob of blobs.slice(0, 20)) {
      if (!blob.key.startsWith('scorecard-')) continue;
      const rec = (await store.get(blob.key, { type: 'json' })) as StoredScorecardBlob | null;
      if (!rec || !rec.expiresAt || rec.expiresAt <= nowMs) {
        await store.delete(blob.key);
      }
    }
  } catch {
    // Best-effort cleanup only
  }
}

async function handleSignedScorecardDownload(event: HandlerEvent) {
  const q = event.queryStringParameters || {};
  const jobId = (q.scorecardJobId || '').trim();
  const expStr = (q.exp || '').trim();
  const ext = (q.ext || '').trim().toLowerCase();
  const sig = (q.sig || '').trim();

  if (!verifyScorecardDownload(jobId, expStr, ext, sig)) {
    return jsonResponse(401, { error: 'Invalid or expired scorecard download link.' });
  }

  try {
    const store = getScorecardUploadsStore();
    const key = `scorecard-${jobId}`;
    let record: StoredScorecardBlob | null = null;
    try {
      record = (await store.get(key, { type: 'json', consistency: 'strong' })) as StoredScorecardBlob | null;
    } catch (err) {
      if (!(err instanceof Error && err.name === 'BlobsConsistencyError')) throw err;
      record = (await store.get(key, { type: 'json' })) as StoredScorecardBlob | null;
    }
    if (!record || !record.gzB64 || record.ext !== ext || record.expiresAt <= Date.now() || record.remainingDownloads <= 0) {
      if (record && typeof store.delete === 'function') {
        await store.delete(key).catch(() => {});
      }
      return jsonResponse(404, { error: 'Uploaded scorecard has expired or was already consumed.' });
    }

    const nextRemaining = record.remainingDownloads - 1;
    if (nextRemaining <= 0) {
      if (typeof store.delete === 'function') await store.delete(key).catch(() => {});
    } else if (typeof store.setJSON === 'function') {
      await store.setJSON(key, { ...record, remainingDownloads: nextRemaining }).catch(() => {});
    }

    return {
      statusCode: 200,
      isBase64Encoded: true,
      headers: {
        'Content-Type': 'application/gzip',
        'Cache-Control': 'no-store, private',
      },
      body: record.gzB64,
    };
  } catch (err) {
    console.error('highlights-jobs: signed scorecard fetch error:', err);
    return jsonResponse(500, { error: 'Could not retrieve uploaded scorecard.' });
  }
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').replace(/\r/g, '');
}

function redactSecrets(line: string): string {
  return line
    .replace(/\bgithub_pat_[A-Za-z0-9_]+\b/g, '[REDACTED]')
    .replace(/\bgh[pousr]_[A-Za-z0-9]+\b/g, '[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._\-+/=]+\b/gi, 'Bearer [REDACTED]')
    .replace(/\b(Cookie|Set-Cookie):\s*[^\s;]+/gi, '$1: [REDACTED]')
    .replace(/\b(YT_COOKIES_B64|GITHUB_HIGHLIGHTS_TOKEN|SESSION_SECRET|NETLIFY_AUTH_TOKEN)=\S+/g, '$1=[REDACTED]');
}

export function formatLogLines(rawText: string, maxLines = 160): string[] {
  const cleaned = stripAnsi(rawText);
  const out: string[] = [];
  for (const rawLine of cleaned.split('\n')) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    const m = line.match(/^\d{4}-\d{2}-\d{2}T(\d{2}:\d{2}:\d{2})\.\d+Z\s?(.*)$/);
    const body = m ? m[2] : line;
    if (body.startsWith('##[endgroup]') || body.startsWith('##[debug]')) continue;
    const prettyBody = redactSecrets(body.replace(/^##\[group\]/, '▸ '));
    out.push(m ? `[${m[1]}] ${prettyBody}` : prettyBody);
  }
  return out.slice(-maxLines);
}

async function readResponseTailUtf8(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    const txt = await res.text();
    return txt.length > maxBytes ? txt.slice(-maxBytes) : txt;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;
    chunks.push(value);
    totalBytes += value.byteLength;
    while (totalBytes > maxBytes && chunks.length > 1) {
      const dropped = chunks.shift()!;
      totalBytes -= dropped.byteLength;
    }
  }

  const combined = new Uint8Array(Math.min(totalBytes, maxBytes));
  if (totalBytes <= maxBytes) {
    let offset = 0;
    for (const c of chunks) {
      combined.set(c, offset);
      offset += c.byteLength;
    }
  } else {
    // Only a single oversized chunk remains; keep its trailing maxBytes
    const last = chunks[chunks.length - 1];
    combined.set(last.subarray(last.byteLength - maxBytes));
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(combined);
}

async function verifyRunBelongsToWorkflow(
  repo: string,
  workflow: string,
  token: string,
  runId: number
): Promise<boolean> {
  if (!Number.isFinite(runId) || runId <= 0) return false;
  const cacheKey = `${repo}:${workflow}`;
  if (runsCache && runsCache.cacheKey === cacheKey && runsCache.runIds.has(runId)) {
    return true;
  }
  const res = await fetch(`https://api.github.com/repos/${repo}/actions/runs/${runId}`, {
    headers: ghHeaders(token),
  });
  if (!res.ok) return false;
  const runData = (await res.json()) as Record<string, unknown>;
  const path = String(runData.path || '');
  return path === `.github/workflows/${workflow}` || path.endsWith(`/${workflow}`);
}

type ArtifactOwnershipResult =
  | { status: 'ok'; name: string; runId: number }
  | { status: 'not_found'; name?: undefined; runId?: undefined }
  | { status: 'forbidden'; name?: undefined; runId?: undefined };

async function verifyArtifactBelongsToWorkflow(
  repo: string,
  workflow: string,
  token: string,
  artifactId: string
): Promise<ArtifactOwnershipResult> {
  const res = await fetch(`https://api.github.com/repos/${repo}/actions/artifacts/${artifactId}`, {
    headers: ghHeaders(token),
  });
  if (res.status === 404 || res.status === 410) return { status: 'not_found' };
  if (!res.ok) return { status: 'forbidden' };
  const art = (await res.json()) as Record<string, unknown>;
  if (art.expired) return { status: 'not_found' };
  const wfRun = art.workflow_run as Record<string, unknown> | undefined;
  const runId = Number(wfRun?.id || 0);
  if (!runId) return { status: 'forbidden' };
  const belongs = await verifyRunBelongsToWorkflow(repo, workflow, token, runId);
  return belongs ? { status: 'ok', name: String(art.name || 'artifact'), runId } : { status: 'forbidden' };
}

export function buildRecentHighlightsFixtures(
  seasonsWithFixtures: Array<{ season: Pick<Season, 'name' | 'startDate' | 'isActive'>; fixtures: Fixture[] }>,
  players: Array<Pick<Player, 'id' | 'firstName' | 'lastName'>>,
  cutoffDateIso: string,
  limit = MAX_RECENT_FIXTURES
): RecentHighlightsFixture[] {
  const playerNames = new Map<string, string>();
  for (const p of players) {
    const nm = [p.firstName, p.lastName].map((s) => (s || '').trim()).filter(Boolean).join(' ');
    if (p.id && nm) playerNames.set(p.id, nm);
  }

  const rows: Array<RecentHighlightsFixture & { sortKey: string }> = [];
  for (const { season, fixtures } of seasonsWithFixtures) {
    for (const f of fixtures || []) {
      const yt = validateYouTubeUrl(f.youtubeVideoUrl);
      if (!yt.ok) continue;
      const date = String(f.date || '').slice(0, 10);
      if (!date || date > cutoffDateIso) continue;

      const sc = validateNccaUrl(f.scoringAppUrl);
      const scorecardUrl = sc.ok ? sc.value : '';
      const potmName = f.playerOfMatch ? playerNames.get(f.playerOfMatch) || '' : '';

      rows.push({
        id: String(f.id || ''),
        date,
        team: String(f.team || ''),
        opponent: String(f.opponent || ''),
        division: String(f.division || ''),
        seasonName: String(season.name || ''),
        result: String(f.result || ''),
        youtubeUrl: yt.value,
        scorecardUrl,
        potmName,
        sortKey: `${date}T${String(f.time || '')}`,
      });
    }
  }

  rows.sort((a, b) => b.sortKey.localeCompare(a.sortKey) || a.team.localeCompare(b.team));
  const seenUrls = new Set<string>();
  const out: RecentHighlightsFixture[] = [];
  for (const { sortKey: _sortKey, ...item } of rows) {
    if (seenUrls.has(item.youtubeUrl)) continue;
    seenUrls.add(item.youtubeUrl);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

async function loadRecentHighlightsFixtures(): Promise<RecentHighlightsFixture[]> {
  const now = Date.now();
  if (fixturesCache && now - fixturesCache.at < FIXTURES_CACHE_TTL_MS) {
    return fixturesCache.fixtures;
  }

  const readBlob = async <T>(storeName: string, key: string): Promise<T | null> => {
    const store = getStore({
      name: storeName,
      siteID: process.env.SITE_ID || '',
      token: process.env.NETLIFY_AUTH_TOKEN || '',
    });
    return (await store.get(key, { type: 'json' })) as T | null;
  };

  const [seasonsRaw, playersRaw] = await Promise.all([
    readBlob<Season[]>('seasons', 'seasons-list').catch(() => null),
    readBlob<Player[]>('players', 'players-all').catch(() => null),
  ]);

  const seasons = Array.isArray(seasonsRaw) ? seasonsRaw : [];
  // Prioritize active + newest seasons (limit to 3 most recent seasons to keep Blobs reads minimal)
  const targetSeasons = [...seasons]
    .sort((a, b) => Number(Boolean(b.isActive)) - Number(Boolean(a.isActive)) || String(b.startDate || '').localeCompare(String(a.startDate || '')))
    .slice(0, 3);

  const fixtureLists = await Promise.all(
    targetSeasons.map((s) => readBlob<Fixture[]>('fixtures', `fixtures-${s.id}`).catch(() => null))
  );

  // Allow up to +1 day ahead to accommodate UTC vs Pacific matchday livestreams
  const cutoffDateIso = new Date(now + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const fixtures = buildRecentHighlightsFixtures(
    targetSeasons.map((season, i) => ({ season, fixtures: Array.isArray(fixtureLists[i]) ? fixtureLists[i]! : [] })),
    Array.isArray(playersRaw) ? playersRaw : [],
    cutoffDateIso
  );

  fixturesCache = { at: now, fixtures };
  return fixtures;
}

async function handleGet(event: HandlerEvent) {
  const { token, repo, workflow, ref } = getConfig();
  const actionsUrl = `https://github.com/${repo}/actions/workflows/${workflow}`;
  const query = event.queryStringParameters || {};

  // 0. Recent GSCC fixtures with YouTube links for 1-click Quick Fill (independent of GitHub token)
  if (query.fixtures === '1') {
    try {
      const fixtures = await loadRecentHighlightsFixtures();
      return jsonResponse(200, { fixtures });
    } catch (err) {
      console.error('highlights-jobs: recent fixtures load error:', err);
      return jsonResponse(200, { fixtures: [] });
    }
  }

  if (!token) {
    return jsonResponse(200, {
      configured: false,
      repo,
      workflow,
      ref,
      actions_url: actionsUrl,
      runs: [],
    });
  }

  // 1. Direct artifact download via GitHub signed 302 redirect (bypasses repo login & 6MB function body limits)
  const dlArtifactId = (query.artifactId || '').trim();
  if (query.download === '1' && /^\d+$/.test(dlArtifactId)) {
    try {
      const ownership = await verifyArtifactBelongsToWorkflow(repo, workflow, token, dlArtifactId);
      if (ownership.status !== 'ok') {
        return jsonResponse(404, { error: 'Artifact not found or expired.' });
      }
      const res = await fetch(
        `https://api.github.com/repos/${repo}/actions/artifacts/${dlArtifactId}/zip`,
        { headers: ghHeaders(token), redirect: 'manual' }
      );
      const location = res.headers.get('location') || '';
      if (res.status >= 300 && res.status < 400 && location) {
        if (!isAllowedDownloadRedirect(location)) {
          console.error('highlights-jobs: rejected unexpected redirect host', location.slice(0, 120));
          return jsonResponse(502, { error: 'Unexpected download redirect received from GitHub.' });
        }
        return {
          statusCode: 302,
          headers: {
            Location: location,
            'Cache-Control': 'no-store, private',
            Vary: 'Cookie, Authorization',
          },
          body: '',
        };
      }
      if (res.status === 404 || res.status === 410) {
        return jsonResponse(404, { error: 'Artifact has been deleted or expired.' });
      }
      const txt = await res.text().catch(() => '');
      console.error(`highlights-jobs: download link failed (${res.status}):`, txt.slice(0, 300));
      return jsonResponse(502, { error: `Could not fetch download link (HTTP ${res.status}).` });
    } catch (err) {
      console.error('highlights-jobs: download error:', err);
      return jsonResponse(500, { error: 'Could not prepare artifact download.' });
    }
  }

  // 2. Job console log viewer (server-proxied so non-repo Social Media Managers can read progress/error logs)
  const logJobId = (query.jobId || '').trim();
  if (query.logs === '1' && /^\d+$/.test(logJobId)) {
    try {
      // Verify the requested job belongs to render-reel.yml (prevents cross-workflow IDOR)
      const jobMetaRes = await fetch(`https://api.github.com/repos/${repo}/actions/jobs/${logJobId}`, {
        headers: ghHeaders(token),
      });
      if (jobMetaRes.status === 404 || jobMetaRes.status === 410) {
        return jsonResponse(404, { ok: false, error: 'Render job not found.' });
      }
      if (!jobMetaRes.ok) {
        console.error(`highlights-jobs: job lookup failed (${jobMetaRes.status})`);
        return jsonResponse(502, { ok: false, error: `Could not inspect render job (HTTP ${jobMetaRes.status}).` });
      }
      const jobMeta = (await jobMetaRes.json()) as Record<string, unknown>;
      const belongs = await verifyRunBelongsToWorkflow(repo, workflow, token, Number(jobMeta.run_id || 0));
      if (!belongs) {
        return jsonResponse(404, { ok: false, error: 'Render job not found.' });
      }

      const res = await fetch(`https://api.github.com/repos/${repo}/actions/jobs/${logJobId}/logs`, {
        headers: ghHeaders(token),
        redirect: 'follow',
      });
      if (res.status === 404 || res.status === 410) {
        return jsonResponse(200, {
          ok: true,
          pending: true,
          lines: [],
          message:
            'Console logs become available once the cloud runner finishes this job. Live step progress is shown above.',
        });
      }
      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        console.error(`highlights-jobs: logs fetch failed (${res.status}):`, txt.slice(0, 300));
        return jsonResponse(502, { ok: false, error: `Could not load logs (HTTP ${res.status}).` });
      }
      const rawTail = await readResponseTailUtf8(res, MAX_LOG_BYTES);
      return jsonResponse(200, { ok: true, pending: false, lines: formatLogLines(rawTail, 160) });
    } catch (err) {
      console.error('highlights-jobs: logs error:', err);
      return jsonResponse(500, { ok: false, error: 'Could not load console logs.' });
    }
  }

  // 3. Recent workflow runs + step progress + active artifacts (short 15s TTL cache to protect GitHub PAT rate limits)
  const cacheKey = `${repo}:${workflow}`;
  const forceFresh = query.fresh === '1';
  if (!forceFresh && runsCache && runsCache.cacheKey === cacheKey && Date.now() - runsCache.at < RUNS_CACHE_TTL_MS) {
    return jsonResponse(200, runsCache.payload);
  }

  try {
    const res = await fetch(
      `https://api.github.com/repos/${repo}/actions/workflows/${workflow}/runs?per_page=8`,
      { headers: ghHeaders(token) }
    );
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      console.error(`highlights-jobs: runs list failed (${res.status}):`, txt.slice(0, 300));
      return jsonResponse(200, {
        configured: true,
        repo,
        workflow,
        ref,
        actions_url: actionsUrl,
        runs: [],
        error: `GitHub API returned HTTP ${res.status}. Verify GITHUB_HIGHLIGHTS_TOKEN permissions.`,
      });
    }

    const data = (await res.json()) as { workflow_runs?: Array<Record<string, unknown>> };
    const rawRuns = data.workflow_runs || [];
    const runIds = new Set<number>();
    const now = Date.now();

    const runs = await Promise.all(
      rawRuns.map(async (r, idx) => {
        const runId = Number(r.id || 0);
        if (runId) runIds.add(runId);

        const isCompleted = r.status === 'completed';
        const runCacheKey = `${repo}:${runId}`;
        let artifacts: ArtifactSummary[] = [];
        let jobId: number | null = null;
        let currentStep = '';
        let completedSteps = 0;
        let totalSteps = 0;
        let progressPct = isCompleted ? 100 : r.status === 'queued' ? 4 : 10;
        let steps: StepSummary[] = [];

        // Artifacts expire in 3 days; skip API lookup for older completed runs or warm-cached runs.
        const updatedAtMs = r.updated_at ? Date.parse(String(r.updated_at)) : NaN;
        const withinRetention = !Number.isFinite(updatedAtMs) || now - updatedAtMs <= ARTIFACT_RETENTION_CUTOFF_MS;
        const cachedArtifacts =
          !forceFresh && isCompleted ? completedArtifactsCache.get(runCacheKey) : undefined;
        const hasFreshArtifactsCache = Boolean(
          cachedArtifacts && now - cachedArtifacts.at < COMPLETED_ARTIFACTS_TTL_MS
        );
        const shouldFetchArtifacts =
          Boolean(runId) &&
          isCompleted &&
          r.conclusion === 'success' &&
          withinRetention &&
          !hasFreshArtifactsCache;

        // Completed runs have immutable jobs/steps — cache them for 1h so polls only fetch active runs.
        const cachedJob = isCompleted ? completedJobsCache.get(runCacheKey) : undefined;
        const hasFreshJobCache = Boolean(cachedJob && now - cachedJob.at < COMPLETED_JOBS_TTL_MS);
        const shouldFetchJobs = Boolean(runId) && (!isCompleted || (idx < 3 && !hasFreshJobCache));

        const [artData, jobsData] = await Promise.all([
          shouldFetchArtifacts
            ? fetch(`https://api.github.com/repos/${repo}/actions/runs/${runId}/artifacts`, {
                headers: ghHeaders(token),
              })
                .then((resA) => (resA.ok ? resA.json() : null))
                .catch(() => null)
            : Promise.resolve(null),
          shouldFetchJobs
            ? fetch(`https://api.github.com/repos/${repo}/actions/runs/${runId}/jobs`, {
                headers: ghHeaders(token),
              })
                .then((resJ) => (resJ.ok ? resJ.json() : null))
                .catch(() => null)
            : Promise.resolve(null),
        ]);

        if (hasFreshArtifactsCache && cachedArtifacts) {
          artifacts = cachedArtifacts.artifacts;
        } else if (artData && Array.isArray(artData.artifacts)) {
          artifacts = artData.artifacts
            .filter((a: Record<string, unknown>) => !a.expired)
            .map((a: Record<string, unknown>) => ({
              id: Number(a.id),
              name: String(a.name || 'artifact'),
              size_mb: Math.round((Number(a.size_in_bytes || 0) / (1024 * 1024)) * 10) / 10,
              expired: Boolean(a.expired),
            }));
          if (isCompleted) {
            completedArtifactsCache.set(runCacheKey, { at: now, artifacts });
            pruneMapSize(completedArtifactsCache, MAX_PER_RUN_CACHE_ENTRIES);
          }
        }

        if (hasFreshJobCache && cachedJob) {
          jobId = cachedJob.jobId;
          steps = cachedJob.steps;
        } else {
          const primaryJob = Array.isArray(jobsData?.jobs) ? jobsData.jobs[0] : null;
          if (primaryJob) {
            jobId = Number(primaryJob.id) || null;
            const rawSteps: Array<Record<string, unknown>> = Array.isArray(primaryJob.steps) ? primaryJob.steps : [];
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
            if (isCompleted) {
              completedJobsCache.set(runCacheKey, { at: now, jobId, steps });
              pruneMapSize(completedJobsCache, MAX_PER_RUN_CACHE_ENTRIES);
            }
          }
        }

        if (jobId !== null || steps.length > 0) {
          totalSteps = steps.length;
          completedSteps = steps.filter((s) => s.status === 'completed').length;
          const active = steps.find((s) => s.status === 'in_progress');
          const failed = steps.find((s) => s.conclusion === 'failure');
          if (active) {
            currentStep = active.name;
            progressPct =
              totalSteps > 0 ? Math.min(95, Math.max(8, Math.round(((completedSteps + 0.5) / totalSteps) * 100))) : 25;
          } else if (failed) {
            currentStep = `Failed at: ${failed.name}`;
            progressPct = totalSteps > 0 ? Math.round((completedSteps / totalSteps) * 100) : 100;
          } else if (isCompleted) {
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
          id: runId,
          job_id: jobId,
          status: r.status,
          conclusion: r.conclusion,
          created_at: r.created_at,
          updated_at: r.updated_at,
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

    const payload = { configured: true, repo, workflow, ref, actions_url: actionsUrl, runs };
    runsCache = { at: Date.now(), cacheKey, runIds, payload };
    return jsonResponse(200, payload);
  } catch (err) {
    console.error('highlights-jobs: list error:', err);
    return jsonResponse(200, {
      configured: true,
      repo,
      workflow,
      ref,
      actions_url: actionsUrl,
      runs: [],
      error: 'Could not reach GitHub Actions API.',
    });
  }
}

async function handlePost(event: HandlerEvent, requesterName: string, actor: string) {
  if (!isSameOriginRequest(event)) {
    return jsonResponse(403, { error: 'Forbidden: cross-origin request rejected.' });
  }

  const contentType = getHeader(event.headers, 'content-type').toLowerCase();
  if (!contentType.includes('application/json')) {
    return jsonResponse(415, { error: 'Content-Type must be application/json.' });
  }

  const { token, repo, workflow, ref } = getConfig();
  if (!token) {
    return jsonResponse(400, {
      error:
        'GITHUB_HIGHLIGHTS_TOKEN is not configured in Netlify environment variables (or local .env). Create a fine-grained GitHub PAT with Actions: Read & Write on kchetan/cricket-highlights.',
    });
  }

  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(event.body || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return jsonResponse(400, { error: 'Invalid JSON request body.' });
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return jsonResponse(400, { error: 'Invalid JSON request body.' });
  }

  if (body.action === 'cancel') {
    const rawRunId = String(body.run_id ?? '').trim();
    if (!/^\d+$/.test(rawRunId)) {
      return jsonResponse(400, { error: 'A numeric run_id is required to cancel a render.' });
    }
    const runId = Number(rawRunId);
    try {
      const belongs = await verifyRunBelongsToWorkflow(repo, workflow, token, runId);
      if (!belongs) {
        return jsonResponse(404, { error: 'Render run not found.' });
      }
      const res = await fetch(`https://api.github.com/repos/${repo}/actions/runs/${runId}/cancel`, {
        method: 'POST',
        headers: ghHeaders(token),
      });
      if (res.status === 202 || res.ok) {
        runsCache = null;
        const cancelJobId = String(body.job_id ?? '').trim();
        if (cancelJobId) {
          for (let i = recentDispatches.length - 1; i >= 0; i--) {
            if (recentDispatches[i].jobId === cancelJobId) recentDispatches.splice(i, 1);
          }
        }
        await addAuditLog(
          actor,
          'highlights_render_cancel',
          `Cancelled highlights render run #${runId}`,
          String(runId),
          { run_id: runId }
        );
        return jsonResponse(200, { ok: true, cancelled_run_id: runId });
      }
      if (res.status === 409) {
        runsCache = null;
        return jsonResponse(409, { error: 'This render has already completed and cannot be cancelled.' });
      }
      const txt = await res.text().catch(() => '');
      console.error(`highlights-jobs: cancel run failed (${res.status}):`, txt.slice(0, 300));
      return jsonResponse(502, { error: `Could not cancel render (GitHub HTTP ${res.status}).` });
    } catch (err) {
      console.error('highlights-jobs: cancel error:', err);
      return jsonResponse(500, { error: 'Could not reach GitHub Actions to cancel render.' });
    }
  }

  const ytCheck = validateYouTubeUrl(body.youtube_url);
  if (!ytCheck.ok) return jsonResponse(400, { error: ytCheck.error });

  const rawYtPart2 = String(body.youtube_url_part2 ?? '').trim();
  let ytPart2Value = '';
  if (rawYtPart2) {
    const yt2Check = validateYouTubeUrl(rawYtPart2);
    if (!yt2Check.ok) {
      return jsonResponse(400, { error: `Part 2 ${yt2Check.error}` });
    }
    if (yt2Check.value === ytCheck.value) {
      return jsonResponse(400, { error: 'Part 2 YouTube URL must be different from Part 1.' });
    }
    ytPart2Value = yt2Check.value;
  }

  const nccaCheck = validateNccaUrl(body.ncca_url);
  if (!nccaCheck.ok) return jsonResponse(400, { error: nccaCheck.error });

  const musicCheck = validateMusic(body.music);
  if (!musicCheck.ok) return jsonResponse(400, { error: musicCheck.error });

  const playerCheck = validatePlayerName(body.player);
  if (!playerCheck.ok) return jsonResponse(400, { error: playerCheck.error });

  const rawMode = String(body.mode ?? 'gscc-only').trim() || 'gscc-only';
  if (!ALLOWED_MODES.has(rawMode)) {
    return jsonResponse(400, { error: 'Invalid highlight scope.' });
  }

  const rawInnings = String(body.innings ?? '').trim();
  if (!ALLOWED_INNINGS.has(rawInnings)) {
    return jsonResponse(400, { error: 'Invalid innings filter (must be empty, 1, or 2).' });
  }

  const rawFraming = String(body.framing ?? 'standard').trim() || 'standard';
  if (!ALLOWED_FRAMING.has(rawFraming)) {
    return jsonResponse(400, { error: 'Invalid video framing (must be standard or pitch).' });
  }

  const scorecardCheck = validateScorecardUpload(body.scorecard_b64, body.scorecard_name);
  if (!scorecardCheck.ok) {
    return jsonResponse(400, { error: scorecardCheck.error });
  }

  // Concurrency guard (fail-closed): prevent accidental double-submits or runner exhaustion,
  // including recent in-instance dispatches that GitHub Actions hasn't listed yet.
  let activeRuns: Array<Record<string, unknown>> = [];
  try {
    const activeRes = await fetch(
      `https://api.github.com/repos/${repo}/actions/workflows/${workflow}/runs?per_page=10`,
      { headers: ghHeaders(token) }
    );
    if (!activeRes.ok) {
      const txt = await activeRes.text().catch(() => '');
      console.error(`highlights-jobs: active-run check failed (${activeRes.status}):`, txt.slice(0, 300));
      return jsonResponse(503, {
        error: `Could not verify active render queue (GitHub HTTP ${activeRes.status}). Please try again shortly.`,
      });
    }
    const activeData = (await activeRes.json()) as { workflow_runs?: Array<Record<string, unknown>> };
    activeRuns = activeData.workflow_runs || [];
  } catch (err) {
    console.error('highlights-jobs: active-run check error:', err);
    return jsonResponse(503, {
      error: 'Could not verify active render queue right now. Please try again shortly.',
    });
  }

  const now = Date.now();
  pruneRecentDispatches(now);
  const activeCount = activeRuns.filter((r) => r.status !== 'completed').length;
  const recentUnseenCount = recentDispatches.filter(
    (d) => !activeRuns.some((r) => String(r.display_title || '').includes(`#${d.jobId}`))
  ).length;
  const effectiveActive = activeCount + recentUnseenCount;
  if (effectiveActive >= MAX_CONCURRENT_RUNS) {
    return jsonResponse(429, {
      error: `${effectiveActive} renders are already queued or running. Please wait for one to finish before starting another.`,
    });
  }

  const jobId = randomBytes(5).toString('hex');
  const dispatchReservation = { at: now, jobId };
  recentDispatches.push(dispatchReservation);
  const releaseReservation = () => {
    const idx = recentDispatches.indexOf(dispatchReservation);
    if (idx !== -1) recentDispatches.splice(idx, 1);
  };

  // Hybrid scorecard transfer:
  // - <= 45 KB gzipped+base64 -> pass inline in workflow_dispatch (zero Blobs writes, works on localhost)
  // - > 45 KB -> stage in ephemeral Netlify Blobs with a 60-min HMAC-signed HTTPS download URL
  let scorecardGzB64 = '';
  let scorecardUrl = '';
  let scorecardExt = '';
  let scorecardTransfer: 'none' | 'inline' | 'blob' = 'none';
  let stagedBlobKey = '';

  if (!scorecardCheck.empty && scorecardCheck.gzB64 && scorecardCheck.ext) {
    scorecardExt = scorecardCheck.ext;
    if (scorecardCheck.gzB64.length <= INLINE_SCORECARD_MAX_B64_CHARS) {
      scorecardGzB64 = scorecardCheck.gzB64;
      scorecardTransfer = 'inline';
    } else {
      const reqHost = (getHeader(event.headers, 'x-forwarded-host') || getHeader(event.headers, 'host'))
        .split(',')[0]
        .trim()
        .toLowerCase();
      if (!PUBLIC_SCORECARD_HOST_RE.test(reqHost)) {
        releaseReservation();
        return jsonResponse(400, {
          error:
            'Scorecard file is too large for inline dispatch from localhost (>45 KB compressed). Use a deployed Netlify preview/prod URL or export a smaller .xls/.xlsx/.csv scorecard.',
        });
      }
      if (!(process.env.SESSION_SECRET || '').trim()) {
        releaseReservation();
        return jsonResponse(500, { error: 'SESSION_SECRET is required to stage large scorecard uploads.' });
      }
      const expMs = now + SCORECARD_URL_TTL_MS;
      const sig = signScorecardDownload(jobId, expMs, scorecardExt);
      stagedBlobKey = `scorecard-${jobId}`;
      try {
        const store = getScorecardUploadsStore();
        await store.setJSON(stagedBlobKey, {
          gzB64: scorecardCheck.gzB64,
          ext: scorecardExt,
          expiresAt: expMs,
          remainingDownloads: SCORECARD_MAX_DOWNLOADS,
        } satisfies StoredScorecardBlob);
        void pruneExpiredScorecards(now);
      } catch (err) {
        releaseReservation();
        console.error('highlights-jobs: failed to stage scorecard blob:', err);
        return jsonResponse(500, { error: 'Could not stage uploaded scorecard file.' });
      }
      scorecardUrl = `https://${reqHost}/.netlify/functions/highlights-jobs?scorecardJobId=${jobId}&exp=${expMs}&ext=${scorecardExt}&sig=${sig}`;
      scorecardTransfer = 'blob';
    }
  }

  const cleanupStagedBlob = async () => {
    if (!stagedBlobKey) return;
    try {
      const store = getScorecardUploadsStore();
      if (typeof store.delete === 'function') await store.delete(stagedBlobKey);
    } catch {
      // Best-effort rollback
    }
  };

  const inputs: Record<string, string> = {
    job_id: jobId,
    youtube_url: ytCheck.value,
    ncca_url: nccaCheck.value,
    mode: rawMode,
    music: musicCheck.value,
    no_ground_audio: String(Boolean(body.no_ground_audio)).toLowerCase(),
    neutral: String(Boolean(body.neutral)).toLowerCase(),
    player: playerCheck.value,
    innings: rawInnings,
    requested_by: requesterName,
  };
  if (ytPart2Value) {
    inputs.youtube_url_part2 = ytPart2Value;
  }
  if (rawFraming === 'pitch') {
    inputs.framing = 'pitch';
  }
  if (scorecardGzB64) {
    inputs.scorecard_gz_b64 = scorecardGzB64;
    inputs.scorecard_ext = scorecardExt;
  } else if (scorecardUrl) {
    inputs.scorecard_url = scorecardUrl;
    inputs.scorecard_ext = scorecardExt;
  }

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
      releaseReservation();
      await cleanupStagedBlob();
      const txt = await res.text().catch(() => '');
      console.error(`highlights-jobs: dispatch failed (${res.status}):`, txt.slice(0, 300));
      return jsonResponse(502, { error: `Could not start cloud render (GitHub HTTP ${res.status}).` });
    }

    runsCache = null;
    await addAuditLog(
      actor,
      'highlights_render_dispatch',
      `Dispatched highlights render #${jobId} (${rawMode}${rawFraming === 'pitch' ? ', framing: pitch' : ''}${playerCheck.value ? `, player: ${playerCheck.value}` : ''}${scorecardTransfer !== 'none' ? `, scorecard: .${scorecardExt}` : ''}${ytPart2Value ? ', 2-part stream' : ''})`,
      jobId,
      {
        job_id: jobId,
        youtube_url: ytCheck.value,
        youtube_url_part2: ytPart2Value || undefined,
        ncca_url: nccaCheck.value || undefined,
        has_scorecard: scorecardTransfer !== 'none',
        scorecard_ext: scorecardExt || undefined,
        scorecard_transfer: scorecardTransfer,
        mode: rawMode,
        framing: rawFraming,
        neutral: Boolean(body.neutral),
        music: musicCheck.value,
        player: playerCheck.value || undefined,
        innings: rawInnings || undefined,
        requested_by: requesterName,
      }
    );

    return jsonResponse(201, {
      id: jobId,
      status: 'dispatched',
      stage: `Render started by ${requesterName}`,
      requested_by: requesterName,
      scorecard_attached: scorecardTransfer !== 'none',
      logs: [`Dispatched by ${requesterName} (${workflow}, job #${jobId}).`],
    });
  } catch (err) {
    releaseReservation();
    await cleanupStagedBlob();
    console.error('highlights-jobs: dispatch error:', err);
    return jsonResponse(500, { error: 'Could not reach GitHub Actions to start render.' });
  }
}

async function handleDelete(event: HandlerEvent, actor: string) {
  if (!isSameOriginRequest(event)) {
    return jsonResponse(403, { error: 'Forbidden: cross-origin request rejected.' });
  }

  const { token, repo, workflow } = getConfig();
  if (!token) {
    return jsonResponse(400, { error: 'GITHUB_HIGHLIGHTS_TOKEN is not configured.' });
  }

  const artifactId = (event.queryStringParameters?.artifactId || '').trim();
  if (!/^\d+$/.test(artifactId)) {
    return jsonResponse(400, { error: 'A numeric artifactId query parameter is required.' });
  }

  try {
    const ownership = await verifyArtifactBelongsToWorkflow(repo, workflow, token, artifactId);
    if (ownership.status === 'not_found') {
      runsCache = null;
      completedArtifactsCache.clear();
      return jsonResponse(200, { ok: true, deleted_artifact_id: Number(artifactId), already_deleted: true });
    }
    if (ownership.status === 'forbidden') {
      return jsonResponse(404, { error: 'Artifact not found.' });
    }

    const res = await fetch(`https://api.github.com/repos/${repo}/actions/artifacts/${artifactId}`, {
      method: 'DELETE',
      headers: ghHeaders(token),
    });
    if (res.status === 204 || res.ok) {
      runsCache = null;
      if (ownership.runId) completedArtifactsCache.delete(`${repo}:${ownership.runId}`);
      await addAuditLog(
        actor,
        'highlights_artifact_delete',
        `Deleted highlights artifact ${ownership.name || artifactId} (#${artifactId})`,
        artifactId,
        {
          artifact_id: Number(artifactId),
          artifact_name: ownership.name,
          run_id: ownership.runId,
        }
      );
      return jsonResponse(200, { ok: true, deleted_artifact_id: Number(artifactId) });
    }
    if (res.status === 404) {
      runsCache = null;
      if (ownership.runId) completedArtifactsCache.delete(`${repo}:${ownership.runId}`);
      return jsonResponse(200, { ok: true, deleted_artifact_id: Number(artifactId), already_deleted: true });
    }
    const txt = await res.text().catch(() => '');
    console.error(`highlights-jobs: delete artifact failed (${res.status}):`, txt.slice(0, 300));
    return jsonResponse(502, { error: `Could not delete artifact (GitHub HTTP ${res.status}).` });
  } catch (err) {
    console.error('highlights-jobs: delete error:', err);
    return jsonResponse(500, { error: 'Could not delete artifact.' });
  }
}

/**
 * Highlights Studio Cloud Render API (Super Admins & Social Media Managers only).
 * - GET    /.netlify/functions/highlights-jobs[?jobId=<id>&logs=1 | ?artifactId=<id>&download=1]
 * - POST   /.netlify/functions/highlights-jobs
 * - DELETE /.netlify/functions/highlights-jobs?artifactId=<id>
 */
export const handler: Handler = async (event: HandlerEvent, _context: HandlerContext) => {
  const method = (event.httpMethod || '').toUpperCase();
  if (method !== 'GET' && method !== 'POST' && method !== 'DELETE') {
    return jsonResponse(405, { error: 'Method not allowed.' });
  }

  // Short-lived HMAC-signed scorecard fetch used exclusively by GitHub Actions for >45 KB uploads
  if (
    method === 'GET' &&
    event.queryStringParameters?.scorecardJobId &&
    event.queryStringParameters?.sig
  ) {
    return handleSignedScorecardDownload(event);
  }

  const session = sessionFromHeaders(event.headers);
  if (!session) {
    return jsonResponse(401, { error: 'Authentication required.' });
  }

  const { allowed, requesterName } = await getHighlightsAccess(session);
  if (!allowed) {
    return jsonResponse(403, {
      error: 'Forbidden: Highlights Studio is restricted to Super Admins and Social Media Managers.',
    });
  }

  const actor = session.username || session.email || requesterName || 'admin';
  if (method === 'GET') return handleGet(event);
  if (method === 'POST') return handlePost(event, requesterName, actor);
  return handleDelete(event, actor);
};

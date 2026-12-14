/**
 * Browser side of telemetry: records page views, time on page and tracked
 * clicks, and sends them in one small batch when the page is hidden or closed
 * (sendBeacon), so it costs about one request per page visit.
 *
 * The layouts call startTelemetry() once. The page's route pattern and URL
 * params come from <html data-route data-route-params>, set by the layout.
 * To track a click, add data-track="<control>" (listed in catalog.ts).
 *
 * Nothing is recorded for automated browsers (navigator.webdriver: e2e tests,
 * crawlers that run scripts). Who is signed in is decided by the server from
 * the session cookie; this file never sends a name or id.
 */
import type { ClientBatch, ClientEventInput } from '../envelope';

const ENDPOINT = '/.netlify/functions/telemetry-ingest';
const SESSION_KEY = 'gscc_tel_session';
const ANON_KEY = 'gscc_tel_anon';
const SESSION_IDLE_MS = 30 * 60 * 1000;
const MAX_QUEUE = 40;

const randomId = () =>
  (crypto.randomUUID?.() ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`).replace(/-/g, '');

function store(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Same session across tabs; a new one after 30 minutes without activity */
function sessionId(now: number): string {
  const ls = store();
  try {
    const saved = JSON.parse(ls?.getItem(SESSION_KEY) || 'null');
    if (saved && typeof saved.id === 'string' && now - saved.last < SESSION_IDLE_MS) {
      ls?.setItem(SESSION_KEY, JSON.stringify({ id: saved.id, last: now }));
      return saved.id;
    }
  } catch { /* start a new one */ }
  const id = randomId();
  ls?.setItem(SESSION_KEY, JSON.stringify({ id, last: now }));
  return id;
}

/** A visitor id that changes every (local) day; the server ignores it for signed-in members */
function anonId(): string {
  const ls = store();
  const day = new Date().toDateString();
  try {
    const saved = JSON.parse(ls?.getItem(ANON_KEY) || 'null');
    if (saved && saved.day === day && typeof saved.id === 'string') return saved.id;
  } catch { /* make a new one */ }
  const id = randomId();
  ls?.setItem(ANON_KEY, JSON.stringify({ day, id }));
  return id;
}

function channel(): 'web' | 'pwa-player' | 'pwa-admin' {
  const standalone =
    window.matchMedia?.('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true;
  if (!standalone) return 'web';
  const admin = location.pathname.startsWith('/admin') || location.hostname.startsWith('admin.');
  return admin ? 'pwa-admin' : 'pwa-player';
}

function externalReferrer(): string | undefined {
  try {
    if (!document.referrer) return undefined;
    const host = new URL(document.referrer).hostname.replace(/^www\./, '');
    const ours = location.hostname.replace(/^(www|admin)\./, '');
    return host && host !== ours && !host.endsWith(`.${ours}`) ? host : undefined;
  } catch {
    return undefined;
  }
}

function scrollPct(): number {
  const doc = document.documentElement;
  const scrollable = doc.scrollHeight - window.innerHeight;
  if (scrollable <= 0) return 100;
  return Math.min(100, Math.max(0, Math.round((window.scrollY / scrollable) * 100)));
}

let started = false;

export function startTelemetry(): void {
  if (started || typeof window === 'undefined' || navigator.webdriver) return;
  started = true;

  const html = document.documentElement;
  const page = html.dataset.route || location.pathname;
  let params: Record<string, string> | undefined;
  try {
    params = html.dataset.routeParams ? JSON.parse(html.dataset.routeParams) : undefined;
  } catch { /* no params */ }

  // Lets the server tell web / installed web app apart on ordinary fetches too (audit events)
  try {
    const secure = location.protocol === 'https:' ? '; Secure' : '';
    document.cookie = `gscc_client=${channel()}; path=/; max-age=31536000; SameSite=Lax${secure}`;
  } catch { /* cookies blocked */ }

  const pageViewId = randomId();
  const queue: ClientEventInput[] = [];
  let visibleSince = document.visibilityState === 'visible' ? Date.now() : 0;
  let visibleMs = 0;
  let maxScroll = scrollPct();

  const push = (event: string, props?: Record<string, unknown>) => {
    if (queue.length >= MAX_QUEUE) queue.shift();
    queue.push({ event, ts: Date.now(), page, params, pageViewId, ...(props ? { props } : {}) });
  };

  const flush = () => {
    if (queue.length === 0) return;
    const now = Date.now();
    const batch: ClientBatch = {
      v: 1,
      sentAt: now,
      sessionId: sessionId(now),
      anonId: anonId(),
      channel: channel(),
      events: queue.splice(0, queue.length),
    };
    const body = JSON.stringify(batch);
    // text/plain keeps sendBeacon a "simple" request; the endpoint reads the raw text
    const sent = navigator.sendBeacon?.(ENDPOINT, new Blob([body], { type: 'text/plain' }));
    if (!sent) {
      fetch(ENDPOINT, { method: 'POST', body, keepalive: true, credentials: 'same-origin' }).catch(() => {});
    }
  };

  push('page.viewed', { ref: externalReferrer() });

  window.addEventListener('scroll', () => { maxScroll = Math.max(maxScroll, scrollPct()); }, { passive: true });

  document.addEventListener('click', (e) => {
    const el = (e.target as Element | null)?.closest?.('[data-track]') as HTMLElement | null;
    const control = el?.dataset.track;
    if (!control) return;
    push('ui.clicked', { control });
    // A click that leaves the site (or opens a new tab) may be the last chance to send
    if (el instanceof HTMLAnchorElement && (el.target === '_blank' || el.host !== location.host)) flush();
  }, { capture: true });

  // Report time on screen each time the page is hidden; on mobile, "hidden" is
  // the last event a page reliably gets before it's closed
  const onHidden = () => {
    if (visibleSince) {
      visibleMs += Date.now() - visibleSince;
      visibleSince = 0;
    }
    if (visibleMs > 0) push('page.left', { visibleMs, scrollPct: maxScroll });
    visibleMs = 0;
    flush();
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') onHidden();
    else visibleSince = Date.now();
  });
  window.addEventListener('pagehide', onHidden);
}

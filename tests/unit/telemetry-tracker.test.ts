/**
 * Unit Tests: the browser tracker (src/telemetry/client/tracker.ts), run
 * against small stand-ins for window/document/navigator: what it sends, when,
 * and that automated browsers send nothing.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ClientBatch } from '../../src/telemetry/envelope';

class FakeAnchor {
  target = '';
  host = 'goldenstatecc.org';
  dataset: Record<string, string>;
  constructor(track: string, opts: { target?: string; host?: string } = {}) {
    this.dataset = { track };
    Object.assign(this, opts);
  }
  closest(selector: string) {
    return selector === '[data-track]' ? this : null;
  }
}

let sent: ClientBatch[];
let doc: EventTarget & Record<string, unknown>;
let win: EventTarget & Record<string, unknown>;

function setup({ webdriver = false, standalone = false, path = '/players/p-123' } = {}) {
  sent = [];
  const storage = new Map<string, string>();
  doc = Object.assign(new EventTarget(), {
    documentElement: {
      dataset: { route: '/players/[id]', routeParams: '{"id":"p-123"}' },
      scrollHeight: 3000,
    },
    visibilityState: 'visible',
    referrer: 'https://www.instagram.com/p/abc',
  });
  win = Object.assign(new EventTarget(), {
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
    },
    matchMedia: () => ({ matches: standalone }),
    innerHeight: 1000,
    scrollY: 0,
  });
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('location', { pathname: path, hostname: 'goldenstatecc.org', host: 'goldenstatecc.org' });
  vi.stubGlobal('HTMLAnchorElement', FakeAnchor);
  vi.stubGlobal('navigator', {
    webdriver,
    sendBeacon: (_url: string, blob: Blob) => {
      blob.text().then((t) => sent.push(JSON.parse(t)));
      return true;
    },
  });
}

async function start() {
  vi.resetModules();
  const { startTelemetry } = await import('../../src/telemetry/client/tracker');
  startTelemetry();
}

function hide() {
  doc.visibilityState = 'hidden';
  doc.dispatchEvent(new Event('visibilitychange'));
}

function click(el: FakeAnchor) {
  const event = new Event('click');
  Object.defineProperty(event, 'target', { value: el });
  doc.dispatchEvent(event);
}

const flushed = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('browser tracker', () => {
  it('sends the page view, time on page and the external referrer in one batch when hidden', async () => {
    setup();
    await start();
    vi.advanceTimersByTime(4000);
    win.scrollY = 1000; // halfway down
    win.dispatchEvent(new Event('scroll'));
    hide();
    await flushed();

    expect(sent).toHaveLength(1);
    const [batch] = sent;
    expect(batch.channel).toBe('web');
    expect(batch.sessionId).toMatch(/^[a-z0-9]{6,}$/);
    expect(batch.events.map((e) => e.event)).toEqual(['page.viewed', 'page.left']);
    expect(batch.events[0]).toMatchObject({ page: '/players/[id]', params: { id: 'p-123' }, props: { ref: 'instagram.com' } });
    expect(batch.events[1].props).toEqual({ visibleMs: 4000, scrollPct: 50 });
    expect(batch.events[0].pageViewId).toBe(batch.events[1].pageViewId);
  });

  it('records tracked clicks and sends straight away when a link leaves the site', async () => {
    setup();
    await start();
    click(new FakeAnchor('feed.scorecard.opened', { target: '_blank', host: 'cricclubs.com' }));
    await flushed();
    expect(sent).toHaveLength(1);
    expect(sent[0].events.at(-1)).toMatchObject({ event: 'ui.clicked', props: { control: 'feed.scorecard.opened' } });
  });

  it('reports only the new time on screen after the page comes back', async () => {
    setup();
    await start();
    vi.advanceTimersByTime(1000);
    hide();
    doc.visibilityState = 'visible';
    doc.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(2500);
    hide();
    await flushed();
    expect(sent).toHaveLength(2);
    expect(sent[1].events).toEqual([expect.objectContaining({ event: 'page.left', props: { visibleMs: 2500, scrollPct: 0 } })]);
    expect(sent[1].sessionId).toBe(sent[0].sessionId);
  });

  it('says which installed app it is running in', async () => {
    setup({ standalone: true, path: '/admin/availability' });
    await start();
    hide();
    await flushed();
    expect(sent[0].channel).toBe('pwa-admin');
  });

  it('sends nothing from automated browsers', async () => {
    setup({ webdriver: true });
    await start();
    hide();
    await flushed();
    expect(sent).toHaveLength(0);
  });
});

/**
 * Unit Tests: /get-app, the install page for the native app, and the links
 * the "Get the new app" banner in the installed web apps uses.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { detectStorePlatform } from '../../src/utils/device';
import { hostRedirect, mainSiteHref } from '../../src/middleware/hosts';
import { SITE_CONFIG } from '../../src/config';

const UA = {
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
  ipad: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  android: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  windows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
};

describe('detectStorePlatform', () => {
  it('sends iPhones and iPads to the App Store', () => {
    expect(detectStorePlatform(UA.iphone)).toBe('ios');
    expect(detectStorePlatform(UA.ipad)).toBe('ios');
  });

  it('sends Android phones to Google Play', () => {
    expect(detectStorePlatform(UA.android)).toBe('android');
  });

  it('shows both stores on computers and when there is no user agent', () => {
    expect(detectStorePlatform(UA.mac)).toBe('other');
    expect(detectStorePlatform(UA.windows)).toBe('other');
    expect(detectStorePlatform(null)).toBe('other');
    expect(detectStorePlatform('')).toBe('other');
  });
});

describe('/get-app links', () => {
  it('is served from the main site, and the admin app links there', () => {
    expect(hostRedirect(new URL('https://goldenstatecc.org/get-app'))).toBeNull();
    expect(hostRedirect(new URL('https://admin.goldenstatecc.org/get-app'))).toBe('https://goldenstatecc.org/get-app');
    expect(mainSiteHref(new URL('https://admin.goldenstatecc.org/admin/stream'), '/get-app')).toBe('https://goldenstatecc.org/get-app');
    expect(mainSiteHref(new URL('https://goldenstatecc.org/feed'), '/get-app')).toBe('/get-app');
  });

  it('points at this app in both stores', () => {
    const app = SITE_CONFIG.app;
    expect(app.appStoreUrl).toBe(`https://apps.apple.com/app/golden-state-cricket-club/id${app.appStoreId}`);
    expect(app.playStoreUrl).toContain('id=dev.jinxxlabs.gscc');
    expect(app.playOptInUrl).toContain('/apps/testing/dev.jinxxlabs.gscc');
    expect(app.bannerDismissDays).toBeGreaterThan(0);
  });

  it('keeps /app as the installed web app start page (not the install page)', () => {
    const manifest = JSON.parse(readFileSync('public/manifest.json', 'utf8'));
    expect(manifest.start_url).toBe('/app');
    expect(readFileSync('src/pages/app.astro', 'utf8')).toContain("Astro.redirect('/feed')");
  });

  it('redirects the old web app install guide to /get-app', () => {
    const toml = readFileSync('netlify.toml', 'utf8');
    expect(toml).toMatch(/from = "\/install-guide"\s+to = "\/get-app"\s+status = 301\s+force = true/);
    expect(toml).toMatch(/from = "\/install-guide\/\*"\s+to = "\/get-app"\s+status = 301\s+force = true/);
  });
});

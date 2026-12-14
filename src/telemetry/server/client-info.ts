/**
 * Where a request came from: native app, installed web app or browser, and
 * on what kind of device. The native app says so in `X-GSCC-Client`
 * (`ios/1.4.2`, `android/1.4.2`); browsers say web / pwa-player / pwa-admin
 * in the batch body, because sendBeacon can't set headers. The User-Agent
 * fills in the device type and OS. IP addresses are never read.
 */
import { BROWSER_CHANNELS, type Channel, type Form, type OperatingSystem } from '../catalog';
import type { ClientInfo } from '../envelope';

type HeaderSource = Headers | Record<string, string | undefined> | undefined | null;

export function header(headers: HeaderSource, name: string): string | undefined {
  if (!headers) return undefined;
  if (typeof (headers as Headers).get === 'function') return (headers as Headers).get(name) ?? undefined;
  const record = headers as Record<string, string | undefined>;
  const key = Object.keys(record).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? record[key] : undefined;
}

const BOT_UA = /bot\b|bot\/|crawl|spider|slurp|headless|lighthouse|pagespeed|preview|facebookexternalhit|whatsapp|curl\/|wget\/|python-requests|node-fetch|axios\//i;

/** Crawlers, link previews and scripts: never counted */
export function isBot(userAgent: string | undefined): boolean {
  return !userAgent || BOT_UA.test(userAgent);
}

export function osFromUserAgent(ua = ''): OperatingSystem {
  if (/iPhone|iPad|iPod/i.test(ua)) return 'ios';
  if (/Android/i.test(ua)) return 'android';
  // iPadOS reports itself as a Mac; the client's touch check can't reach here, so it stays 'mac'
  if (/Macintosh|Mac OS X/i.test(ua)) return 'mac';
  if (/Windows/i.test(ua)) return 'windows';
  if (/Linux|CrOS/i.test(ua)) return 'linux';
  return 'other';
}

export function formFromUserAgent(ua = ''): Form {
  if (!ua) return 'unknown';
  if (/iPad|Tablet/i.test(ua) || (/Android/i.test(ua) && !/Mobile/i.test(ua))) return 'tablet';
  if (/Mobi|iPhone|iPod|Android/i.test(ua)) return 'mobile';
  return 'desktop';
}

/**
 * Was the request sent by a page on this site? Compares the Origin (or
 * Referer) host with the host the request came in on, so it works on the
 * main site, admin.goldenstatecc.org, deploy previews and localhost alike.
 */
export function isSameSite(source: string | undefined, requestUrl: string): boolean {
  if (!source) return false;
  try {
    return new URL(source).host === new URL(requestUrl).host;
  } catch {
    return false;
  }
}

/** `ios/1.4.2` → { channel: 'ios', appVersion: '1.4.2' } */
export function parseClientHeader(value: string | undefined): { channel: Channel; appVersion?: string } | null {
  const match = value?.trim().match(/^(ios|android)(?:\/([0-9A-Za-z.\-+]{1,20}))?$/i);
  if (!match) return null;
  return { channel: match[1].toLowerCase() as Channel, ...(match[2] ? { appVersion: match[2] } : {}) };
}

/** Value of one cookie from the Cookie header */
export function cookieValue(headers: HeaderSource, name: string): string | undefined {
  const cookies = header(headers, 'cookie');
  if (!cookies) return undefined;
  for (const part of cookies.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return decodeURIComponent(rest.join('='));
  }
  return undefined;
}

/**
 * The browser's channel for ordinary fetches (not the beacon): the tracker
 * keeps it in the `gscc_client` cookie, which every same-site request carries.
 */
export const CLIENT_COOKIE = 'gscc_client';

export function clientInfo(headers: HeaderSource, browserChannel = cookieValue(headers, CLIENT_COOKIE)): ClientInfo {
  const ua = header(headers, 'user-agent') || '';
  const app = parseClientHeader(header(headers, 'x-gscc-client'));
  const os = app ? (app.channel as OperatingSystem) : osFromUserAgent(ua);
  const form = app ? (formFromUserAgent(ua) === 'tablet' ? 'tablet' : 'mobile') : formFromUserAgent(ua);
  if (app) return { channel: app.channel, form, os, ...(app.appVersion ? { appVersion: app.appVersion } : {}) };

  const claimed = BROWSER_CHANNELS.find((c) => c === browserChannel);
  // A Bearer token with no client header is still the native app (older builds)
  const bearer = /^Bearer\s/i.test(header(headers, 'authorization') || '');
  const channel: Channel = claimed ?? (bearer ? (os === 'android' ? 'android' : os === 'ios' ? 'ios' : 'unknown') : 'web');
  return { channel, form, os };
}

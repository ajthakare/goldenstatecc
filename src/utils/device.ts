/**
 * Which app store a visitor's phone uses, from its user agent.
 * Only a hint for ordering /get-app: both stores stay reachable on the page,
 * so a wrong guess (iPads report themselves as Macs) never strands anyone.
 */
export type StorePlatform = 'ios' | 'android' | 'other';

export function detectStorePlatform(userAgent: string | null | undefined): StorePlatform {
  const ua = userAgent || '';
  if (/android/i.test(ua)) return 'android';
  if (/iphone|ipad|ipod/i.test(ua)) return 'ios';
  return 'other';
}

export interface InstalledAppSignals {
  userAgent: string;
  /** navigator.platform: iPadOS reports 'MacIntel' */
  platform?: string;
  maxTouchPoints?: number;
  /** display-mode: standalone, or Safari's navigator.standalone */
  standalone: boolean;
}

/**
 * True for the installed (home-screen) web app on an iPhone or iPad, which is
 * retired: IosWebAppRetired.astro runs the same check inline before paint.
 * A touch-screen "Mac" is an iPad; a real Mac has no touch points.
 */
export function isIosInstalledWebApp(s: InstalledAppSignals): boolean {
  if (!s.standalone) return false;
  return /iphone|ipad|ipod/i.test(s.userAgent || '')
    || (s.platform === 'MacIntel' && (s.maxTouchPoints || 0) > 1);
}

/**
 * The "new GSCC app" banner (GetAppBanner.astro): where its button goes, or
 * null for no banner.
 * - Installed web app: iPhone/iPad never (retired, full-screen block instead);
 *   Android always.
 * - Browser tab: only for signed-in members (guests never), and only on a
 *   phone or tablet (computers can't install the app).
 * iPhone/iPad go straight to the App Store; Android to /get-app (Play's
 * closed-test steps).
 */
export type GetAppBannerTarget = 'app-store' | 'get-app' | null;

export function getAppBannerTarget(s: InstalledAppSignals & { signedIn: boolean }): GetAppBannerTarget {
  const ios = /iphone|ipad|ipod/i.test(s.userAgent || '')
    || (s.platform === 'MacIntel' && (s.maxTouchPoints || 0) > 1);
  const android = /android/i.test(s.userAgent || '');
  if (s.standalone) {
    if (ios) return null;
    return 'get-app';
  }
  if (!s.signedIn || !(ios || android)) return null;
  return ios ? 'app-store' : 'get-app';
}

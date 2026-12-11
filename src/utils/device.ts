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

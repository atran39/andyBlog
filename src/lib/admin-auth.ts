import type { AstroCookies } from 'astro';
import { createHmac, timingSafeEqual } from 'node:crypto';

export const ADMIN_COOKIE_NAME = 'andyblog_admin';

function getEnv(key: string): string | undefined {
  return import.meta.env[key] ?? process.env[key];
}

export function getAdminSecret(): string | undefined {
  return getEnv('ADMIN_SECRET')?.trim() || undefined;
}

export function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function computeAdminCookieToken(secret: string): string {
  return createHmac('sha256', secret).update('andyblog-admin-v1').digest('hex');
}

/**
 * Verifies that cookie-authenticated state-changing requests originate from the same host
 * (works across localhost, Vercel preview aliases, and custom domains).
 */
function isSameOriginMutation(request: Request): boolean {
  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return true;
  }

  // Modern browsers send Sec-Fetch-Site on every fetch & form submission
  const fetchSite = request.headers.get('sec-fetch-site')?.toLowerCase();
  if (fetchSite) {
    return fetchSite === 'same-origin' || fetchSite === 'none';
  }

  // Fallback for clients without Sec-Fetch-Site: compare Origin host against Host / X-Forwarded-Host
  const origin = request.headers.get('origin');
  if (!origin) return false;
  try {
    const originHost = new URL(origin).host.toLowerCase();
    const expectedHosts = new Set(
      [
        request.headers.get('x-forwarded-host'),
        request.headers.get('host'),
        new URL(request.url).host,
      ]
        .filter((h): h is string => Boolean(h))
        .map((h) => h.split(',')[0].trim().toLowerCase()),
    );
    return expectedHosts.has(originHost);
  } catch {
    return false;
  }
}

export function isAdminAuthorized(
  request: Request,
  cookies: AstroCookies,
): boolean {
  const secret = getAdminSecret();
  if (!secret) return false;

  // 1. Check Authorization: Bearer <ADMIN_SECRET> (stateless — safe from CSRF, great for iOS Shortcuts)
  const auth = request.headers.get('authorization') ?? '';
  if (auth.startsWith('Bearer ')) {
    const token = auth.slice(7).trim();
    if (token && safeEqual(token, secret)) return true;
  }

  // 2. Check HttpOnly session cookie (used by /admin web UI) + enforce same-origin on mutations
  const cookieVal = cookies.get(ADMIN_COOKIE_NAME)?.value;
  if (cookieVal) {
    const expected = computeAdminCookieToken(secret);
    if (safeEqual(cookieVal, expected)) {
      return isSameOriginMutation(request);
    }
  }

  return false;
}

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

export function isAdminAuthorized(
  request: Request,
  cookies: AstroCookies,
): boolean {
  const secret = getAdminSecret();
  if (!secret) return false;

  // 1. Check Authorization: Bearer <ADMIN_SECRET> (great for iOS Shortcuts)
  const auth = request.headers.get('authorization') ?? '';
  if (auth.startsWith('Bearer ')) {
    const token = auth.slice(7).trim();
    if (token && safeEqual(token, secret)) return true;
  }

  // 2. Check HttpOnly session cookie (used by /admin web UI)
  const cookieVal = cookies.get(ADMIN_COOKIE_NAME)?.value;
  if (cookieVal) {
    const expected = computeAdminCookieToken(secret);
    if (safeEqual(cookieVal, expected)) return true;
  }

  return false;
}

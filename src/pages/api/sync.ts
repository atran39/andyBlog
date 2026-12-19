import type { APIRoute } from 'astro';
import { timingSafeEqual } from 'node:crypto';
import { runFullSync } from '../../lib/feeds/sync-all';

function getEnv(key: string): string | undefined {
  return import.meta.env[key] ?? process.env[key];
}

function safeCompare(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export const POST: APIRoute = async ({ request }) => {
  const expectedSecret = getEnv('CRON_SECRET');
  if (!expectedSecret) {
    return new Response(
      JSON.stringify({
        ok: false,
        error: 'CRON_SECRET is not configured on the server.',
      }),
      { status: 500, headers: { 'Content-Type': 'application/json' } },
    );
  }

  const authHeader = request.headers.get('authorization') ?? '';
  const bearerToken = authHeader.startsWith('Bearer ')
    ? authHeader.slice(7).trim()
    : '';

  if (!bearerToken || !safeCompare(bearerToken, expectedSecret)) {
    return new Response(JSON.stringify({ ok: false, error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const summary = await runFullSync();
  return new Response(JSON.stringify(summary, null, 2), {
    status: summary.ok ? 200 : 207,
    headers: { 'Content-Type': 'application/json' },
  });
};

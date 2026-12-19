import type { APIRoute } from 'astro';
import { isAdminAuthorized } from '../../../lib/admin-auth';
import { runFullSync } from '../../../lib/feeds/sync-all';

export const POST: APIRoute = async ({ request, cookies }) => {
  if (!isAdminAuthorized(request, cookies)) {
    return new Response(JSON.stringify({ ok: false, error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const summary = await runFullSync();
  return new Response(JSON.stringify(summary), {
    status: summary.ok ? 200 : 207,
    headers: { 'Content-Type': 'application/json' },
  });
};

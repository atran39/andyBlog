import type { APIRoute } from 'astro';
import {
  ADMIN_COOKIE_NAME,
  computeAdminCookieToken,
  getAdminSecret,
  safeEqual,
} from '../../../lib/admin-auth';

export const POST: APIRoute = async ({ request, cookies, url }) => {
  const expected = getAdminSecret();
  if (!expected) {
    return new Response(
      JSON.stringify({ ok: false, error: 'ADMIN_SECRET is not configured.' }),
      { status: 500, headers: { 'Content-Type': 'application/json' } },
    );
  }

  let secret = '';
  const contentType = request.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    const body = (await request.json()) as { secret?: string };
    secret = (body.secret ?? '').trim();
  } else {
    const form = await request.formData();
    secret = String(form.get('secret') ?? '').trim();
  }

  if (!secret || !safeEqual(secret, expected)) {
    // Small constant delay on failed attempts to slow brute-force guessing
    await new Promise((resolve) => setTimeout(resolve, 400));
    return new Response(
      JSON.stringify({ ok: false, error: 'Invalid admin password.' }),
      {
        status: 401,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        },
      },
    );
  }

  const isHttps =
    url.protocol === 'https:' ||
    request.headers.get('x-forwarded-proto') === 'https';

  cookies.set(ADMIN_COOKIE_NAME, computeAdminCookieToken(expected), {
    httpOnly: true,
    sameSite: 'strict',
    secure: isHttps,
    path: '/',
    maxAge: 60 * 60 * 24 * 30, // 30 days
  });

  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
  });
};

export const DELETE: APIRoute = async ({ cookies }) => {
  cookies.delete(ADMIN_COOKIE_NAME, { path: '/' });
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
};

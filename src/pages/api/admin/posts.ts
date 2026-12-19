import type { APIRoute } from 'astro';
import { isAdminAuthorized } from '../../../lib/admin-auth';
import { slugifyPostTitle } from '../../../lib/posts-service';
import { getSupabaseAdminClient } from '../../../lib/supabase';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function parseTags(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return [
      ...new Set(
        raw
          .map((t) => String(t).trim().replace(/^#/, '').toLowerCase())
          .filter(Boolean),
      ),
    ].slice(0, 12);
  }
  if (typeof raw === 'string') {
    return [
      ...new Set(
        raw
          .split(',')
          .map((t) => t.trim().replace(/^#/, '').toLowerCase())
          .filter(Boolean),
      ),
    ].slice(0, 12);
  }
  return [];
}

function parsePublishedAt(raw: unknown): string {
  if (typeof raw === 'string' && raw.trim()) {
    const dt = new Date(raw.trim());
    if (!Number.isNaN(dt.getTime())) {
      return dt.toISOString();
    }
  }
  return new Date().toISOString();
}

export const GET: APIRoute = async ({ request, cookies }) => {
  if (!isAdminAuthorized(request, cookies)) {
    return json({ ok: false, error: 'Unauthorized' }, 401);
  }

  const supabase = getSupabaseAdminClient();
  if (!supabase) {
    return json({ ok: false, error: 'Supabase admin client unavailable' }, 500);
  }

  const { data, error } = await supabase
    .from('posts')
    .select(
      'id, slug, title, description, body, tags, draft, published_at, created_at, updated_at',
    )
    .order('published_at', { ascending: false })
    .order('id', { ascending: false });

  if (error) {
    return json({ ok: false, error: error.message }, 500);
  }

  return json({ ok: true, posts: data ?? [] });
};

export const POST: APIRoute = async ({ request, cookies }) => {
  if (!isAdminAuthorized(request, cookies)) {
    return json({ ok: false, error: 'Unauthorized' }, 401);
  }

  const supabase = getSupabaseAdminClient();
  if (!supabase) {
    return json({ ok: false, error: 'Supabase admin client unavailable' }, 500);
  }

  let payload: Record<string, unknown>;
  try {
    payload = (await request.json()) as Record<string, unknown>;
  } catch {
    return json({ ok: false, error: 'Invalid JSON request body.' }, 400);
  }

  const title = String(payload.title ?? '').trim();
  if (!title) {
    return json({ ok: false, error: 'Post title is required.' }, 400);
  }

  const rawSlug = String(payload.slug ?? '').trim();
  const slug = slugifyPostTitle(rawSlug || title);
  if (!slug) {
    return json(
      { ok: false, error: 'Could not generate a valid URL slug.' },
      400,
    );
  }

  const description = String(payload.description ?? '').trim();
  const body = String(payload.body ?? '');
  const tags = parseTags(payload.tags);
  const draft = Boolean(payload.draft);
  const published_at = parsePublishedAt(payload.publishedAt);

  const { data, error } = await supabase
    .from('posts')
    .insert({
      slug,
      title,
      description,
      body,
      tags,
      draft,
      published_at,
    })
    .select(
      'id, slug, title, description, body, tags, draft, published_at, created_at, updated_at',
    )
    .single();

  if (error) {
    const isDuplicate = error.code === '23505';
    return json(
      {
        ok: false,
        error: isDuplicate
          ? `A post with slug "${slug}" already exists.`
          : error.message,
      },
      isDuplicate ? 409 : 500,
    );
  }

  return json({ ok: true, post: data }, 201);
};

export const PATCH: APIRoute = async ({ request, cookies }) => {
  if (!isAdminAuthorized(request, cookies)) {
    return json({ ok: false, error: 'Unauthorized' }, 401);
  }

  const supabase = getSupabaseAdminClient();
  if (!supabase) {
    return json({ ok: false, error: 'Supabase admin client unavailable' }, 500);
  }

  let payload: Record<string, unknown>;
  try {
    payload = (await request.json()) as Record<string, unknown>;
  } catch {
    return json({ ok: false, error: 'Invalid JSON request body.' }, 400);
  }

  const id = Number(payload.id);
  if (!Number.isInteger(id) || id <= 0) {
    return json({ ok: false, error: 'Valid post id is required.' }, 400);
  }

  const title = String(payload.title ?? '').trim();
  if (!title) {
    return json({ ok: false, error: 'Post title is required.' }, 400);
  }

  const rawSlug = String(payload.slug ?? '').trim();
  const slug = slugifyPostTitle(rawSlug || title);
  if (!slug) {
    return json(
      { ok: false, error: 'Could not generate a valid URL slug.' },
      400,
    );
  }

  const description = String(payload.description ?? '').trim();
  const body = String(payload.body ?? '');
  const tags = parseTags(payload.tags);
  const draft = Boolean(payload.draft);
  const published_at = parsePublishedAt(payload.publishedAt);

  const { data, error } = await supabase
    .from('posts')
    .update({
      slug,
      title,
      description,
      body,
      tags,
      draft,
      published_at,
    })
    .eq('id', id)
    .select(
      'id, slug, title, description, body, tags, draft, published_at, created_at, updated_at',
    )
    .single();

  if (error) {
    const isDuplicate = error.code === '23505';
    return json(
      {
        ok: false,
        error: isDuplicate
          ? `Another post already uses slug "${slug}".`
          : error.message,
      },
      isDuplicate ? 409 : 500,
    );
  }

  return json({ ok: true, post: data });
};

export const DELETE: APIRoute = async ({ request, cookies }) => {
  if (!isAdminAuthorized(request, cookies)) {
    return json({ ok: false, error: 'Unauthorized' }, 401);
  }

  const supabase = getSupabaseAdminClient();
  if (!supabase) {
    return json({ ok: false, error: 'Supabase admin client unavailable' }, 500);
  }

  let id = 0;
  try {
    const payload = (await request.json()) as Record<string, unknown>;
    id = Number(payload.id);
  } catch {
    id = 0;
  }

  if (!Number.isInteger(id) || id <= 0) {
    return json({ ok: false, error: 'Valid post id is required.' }, 400);
  }

  const { error } = await supabase.from('posts').delete().eq('id', id);
  if (error) {
    return json({ ok: false, error: error.message }, 500);
  }

  return json({ ok: true });
};

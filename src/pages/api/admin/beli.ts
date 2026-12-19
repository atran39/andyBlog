import type { APIRoute } from 'astro';
import { randomBytes } from 'node:crypto';
import { isAdminAuthorized } from '../../../lib/admin-auth';
import { getSupabaseAdminClient } from '../../../lib/supabase';

const ALLOWED_TYPES = new Map<string, string>([
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
  ['image/gif', 'gif'],
  ['image/avif', 'avif'],
]);

/**
 * Adds a Beli restaurant recommendation into `feed_items` (category = 'food').
 * Supports both multipart/form-data (from /admin UI) and JSON (from Apple Shortcuts).
 */
export const POST: APIRoute = async ({ request, cookies }) => {
  if (!isAdminAuthorized(request, cookies)) {
    return new Response(JSON.stringify({ ok: false, error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const supabase = getSupabaseAdminClient();
  if (!supabase) {
    return new Response(
      JSON.stringify({ ok: false, error: 'Supabase admin client unavailable' }),
      { status: 500, headers: { 'Content-Type': 'application/json' } },
    );
  }

  let name = '';
  let location = '';
  let cuisine = '';
  let ratingRaw = '';
  let notes = '';
  let url = '';
  let occurredAtRaw = '';
  let photoFile: File | null = null;

  const contentType = request.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    const body = (await request.json()) as Record<string, unknown>;
    name = String(body.name ?? '').trim();
    location = String(body.location ?? '').trim();
    cuisine = String(body.cuisine ?? '').trim();
    ratingRaw = body.rating !== undefined && body.rating !== null ? String(body.rating) : '';
    notes = String(body.notes ?? '').trim();
    url = String(body.url ?? '').trim();
    occurredAtRaw = String(body.occurredAt ?? '').trim();
  } else {
    const form = await request.formData();
    name = String(form.get('name') ?? '').trim();
    location = String(form.get('location') ?? '').trim();
    cuisine = String(form.get('cuisine') ?? '').trim();
    ratingRaw = String(form.get('rating') ?? '').trim();
    notes = String(form.get('notes') ?? '').trim();
    url = String(form.get('url') ?? '').trim();
    occurredAtRaw = String(form.get('occurredAt') ?? '').trim();
    const maybeFile = form.get('photo');
    if (maybeFile instanceof File && maybeFile.size > 0) {
      photoFile = maybeFile;
    }
  }

  if (!name) {
    return new Response(
      JSON.stringify({ ok: false, error: 'Restaurant name is required.' }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    );
  }

  const rating = ratingRaw ? Number(ratingRaw) : null;
  if (rating !== null && (Number.isNaN(rating) || rating < 0 || rating > 10)) {
    return new Response(
      JSON.stringify({ ok: false, error: 'Beli rating must be between 0 and 10.' }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    );
  }

  let imageUrl: string | null = null;
  if (photoFile) {
    const ext = ALLOWED_TYPES.get(photoFile.type);
    if (!ext) {
      return new Response(
        JSON.stringify({ ok: false, error: 'Unsupported photo format.' }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );
    }
    const path = `food/${Date.now()}-${randomBytes(6).toString('hex')}.${ext}`;
    const bytes = new Uint8Array(await photoFile.arrayBuffer());
    const { error: upErr } = await supabase.storage
      .from('feed-media')
      .upload(path, bytes, { contentType: photoFile.type });
    if (upErr) {
      return new Response(
        JSON.stringify({ ok: false, error: `Photo upload failed: ${upErr.message}` }),
        { status: 500, headers: { 'Content-Type': 'application/json' } },
      );
    }
    imageUrl = supabase.storage.from('feed-media').getPublicUrl(path).data.publicUrl;
  }

  const occurredAt = occurredAtRaw
    ? new Date(occurredAtRaw).toISOString()
    : new Date().toISOString();

  const subtitleParts = [cuisine, location].filter(Boolean);
  const externalId = `beli:${Date.now()}:${randomBytes(4).toString('hex')}`;

  const { data, error } = await supabase
    .from('feed_items')
    .insert({
      source: 'beli',
      external_id: externalId,
      category: 'food',
      title: name,
      subtitle: subtitleParts.join(' · ') || null,
      rating,
      occurred_at: occurredAt,
      url: url || null,
      image_url: imageUrl,
      notes: notes || null,
      metadata: {
        cuisine: cuisine || undefined,
        location: location || undefined,
      },
    })
    .select('id, title')
    .single();

  if (error) {
    return new Response(JSON.stringify({ ok: false, error: error.message }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  return new Response(JSON.stringify({ ok: true, item: data }), {
    status: 201,
    headers: { 'Content-Type': 'application/json' },
  });
};

import type { APIRoute } from 'astro';
import { randomBytes } from 'node:crypto';
import { isAdminAuthorized } from '../../../lib/admin-auth';
import { buildBeliExternalId, parseBeliText } from '../../../lib/beli-parser';
import { getSupabaseAdminClient } from '../../../lib/supabase';
import type { FeedItemMetadata, StravaPhoto } from '../../../lib/types';

const ALLOWED_TYPES = new Map<string, string>([
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
  ['image/gif', 'gif'],
  ['image/avif', 'avif'],
]);

const MAX_BYTES = 10 * 1024 * 1024;

async function uploadFoodImage(
  supabase: NonNullable<ReturnType<typeof getSupabaseAdminClient>>,
  bytes: Uint8Array,
  mimeType: string,
  caption?: string | null,
): Promise<StravaPhoto> {
  const ext = ALLOWED_TYPES.get(mimeType);
  if (!ext) {
    throw new Error(`Unsupported photo format: ${mimeType || 'unknown'}`);
  }
  if (bytes.byteLength > MAX_BYTES) {
    throw new Error('Photo exceeds 10 MB limit.');
  }

  const photoId = randomBytes(6).toString('hex');
  const path = `food/${Date.now()}-${photoId}.${ext}`;
  const { error } = await supabase.storage
    .from('feed-media')
    .upload(path, bytes, { contentType: mimeType, upsert: false });

  if (error) {
    throw new Error(`Photo upload failed: ${error.message}`);
  }

  const url = supabase.storage.from('feed-media').getPublicUrl(path).data.publicUrl;
  return { id: photoId, url, caption: caption || null, source: 'upload' };
}

/**
 * POST /api/admin/beli
 * Adds or updates a Beli restaurant spot in `feed_items` (category = 'food').
 * Supports:
 * - multipart/form-data (from /admin UI, with up to 4 photos)
 * - application/json (from iOS Shortcuts, including optional `rawOcrText` and `photoBase64`)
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
  let priceTier = '';
  let spotType = '';
  let ratingRaw = '';
  let notes = '';
  let url = '';
  let visitedDateRaw = '';
  let rawOcrText = '';
  let photoBase64 = '';
  let photoMimeType = 'image/jpeg';
  let photoFiles: File[] = [];

  const contentType = request.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    const body = (await request.json()) as Record<string, unknown>;
    name = String(body.name ?? '').trim();
    location = String(body.location ?? '').trim();
    cuisine = String(body.cuisine ?? '').trim();
    priceTier = String(body.priceTier ?? '').trim();
    spotType = String(body.spotType ?? '').trim();
    ratingRaw =
      body.rating !== undefined && body.rating !== null ? String(body.rating) : '';
    notes = String(body.notes ?? '').trim();
    url = String(body.url ?? '').trim();
    visitedDateRaw = String(body.visitedDate ?? body.occurredAt ?? '').trim();
    rawOcrText = String(body.rawOcrText ?? '').trim();
    photoBase64 = String(body.photoBase64 ?? '').trim();
    if (body.photoMimeType) photoMimeType = String(body.photoMimeType).trim();
  } else {
    const form = await request.formData();
    name = String(form.get('name') ?? '').trim();
    location = String(form.get('location') ?? '').trim();
    cuisine = String(form.get('cuisine') ?? '').trim();
    priceTier = String(form.get('priceTier') ?? '').trim();
    spotType = String(form.get('spotType') ?? '').trim();
    ratingRaw = String(form.get('rating') ?? '').trim();
    notes = String(form.get('notes') ?? '').trim();
    url = String(form.get('url') ?? '').trim();
    visitedDateRaw = String(form.get('visitedDate') ?? form.get('occurredAt') ?? '').trim();
    rawOcrText = String(form.get('rawOcrText') ?? '').trim();

    const multi = form.getAll('photos').filter((f): f is File => f instanceof File && f.size > 0);
    const single = form.get('photo');
    photoFiles = [
      ...multi,
      ...(single instanceof File && single.size > 0 ? [single] : []),
    ].slice(0, 4);
  }

  // If sent from an iOS Shortcut with raw Beli screenshot OCR text, fill missing fields automatically
  if (rawOcrText) {
    const parsed = parseBeliText(rawOcrText)[0];
    if (parsed) {
      if (!name) name = parsed.name;
      if (!ratingRaw && parsed.rating !== null) ratingRaw = String(parsed.rating);
      if (!cuisine && parsed.cuisine) cuisine = parsed.cuisine;
      if (!location && parsed.location) location = parsed.location;
      if (!priceTier && parsed.priceTier) priceTier = parsed.priceTier;
      if (!notes && parsed.notes) notes = parsed.notes;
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
      JSON.stringify({ ok: false, error: 'Beli score must be between 0 and 10.' }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    );
  }

  const uploadedPhotos: StravaPhoto[] = [];
  try {
    for (const file of photoFiles) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      uploadedPhotos.push(await uploadFoodImage(supabase, bytes, file.type));
    }

    if (photoBase64) {
      const cleaned = photoBase64.replace(/^data:([^;]+);base64,/, (_, mime) => {
        if (mime) photoMimeType = mime;
        return '';
      });
      const bytes = new Uint8Array(Buffer.from(cleaned, 'base64'));
      if (bytes.byteLength > 0) {
        uploadedPhotos.push(await uploadFoodImage(supabase, bytes, photoMimeType));
      }
    }
  } catch (err) {
    return new Response(
      JSON.stringify({
        ok: false,
        error: err instanceof Error ? err.message : 'Photo upload failed.',
      }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    );
  }

  const occurredAt = visitedDateRaw
    ? new Date(
        /^\d{4}-\d{2}-\d{2}$/.test(visitedDateRaw)
          ? `${visitedDateRaw}T19:00:00Z`
          : visitedDateRaw,
      ).toISOString()
    : new Date().toISOString();

  const subtitleParts = [cuisine, location].filter(Boolean);
  const externalId = buildBeliExternalId(name, location);

  // Preserve any previously attached photos if updating an existing spot
  const { data: existing } = await supabase
    .from('feed_items')
    .select('image_url, metadata')
    .eq('source', 'beli')
    .eq('external_id', externalId)
    .maybeSingle<{ image_url: string | null; metadata: FeedItemMetadata | null }>();

  const prevPhotos = existing?.metadata?.photos ?? [];
  const mergedPhotos = [...prevPhotos, ...uploadedPhotos];

  const metadata: FeedItemMetadata = {
    ...(existing?.metadata ?? {}),
    cuisine: cuisine || undefined,
    location: location || undefined,
    priceTier: priceTier || undefined,
    spotType: spotType || undefined,
    photos: mergedPhotos.length > 0 ? mergedPhotos : undefined,
  };

  const { data, error } = await supabase
    .from('feed_items')
    .upsert(
      {
        source: 'beli',
        external_id: externalId,
        category: 'food',
        title: name,
        subtitle: subtitleParts.join(' · ') || null,
        rating,
        occurred_at: occurredAt,
        url: url || null,
        image_url: mergedPhotos[0]?.url ?? existing?.image_url ?? null,
        notes: notes || null,
        metadata,
      },
      { onConflict: 'source,external_id' },
    )
    .select('id, title, rating')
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

/**
 * PATCH /api/admin/beli
 * Updates an existing Beli spot's score, notes, or metadata (or appends photos).
 */
export const PATCH: APIRoute = async ({ request, cookies }) => {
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

  const body = (await request.json()) as {
    id?: number;
    rating?: number | string | null;
    notes?: string | null;
    priceTier?: string | null;
    cuisine?: string | null;
    location?: string | null;
  };

  const id = Number(body.id);
  if (!Number.isInteger(id) || id <= 0) {
    return new Response(JSON.stringify({ ok: false, error: 'Invalid Beli item ID.' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const { data: row } = await supabase
    .from('feed_items')
    .select('id, subtitle, rating, notes, metadata')
    .eq('id', id)
    .eq('source', 'beli')
    .maybeSingle<{
      id: number;
      subtitle: string | null;
      rating: number | null;
      notes: string | null;
      metadata: FeedItemMetadata | null;
    }>();

  if (!row) {
    return new Response(JSON.stringify({ ok: false, error: 'Beli entry not found.' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const nextRating =
    body.rating === '' || body.rating === null
      ? null
      : body.rating !== undefined
        ? Number(body.rating)
        : row.rating;

  if (nextRating !== null && (Number.isNaN(nextRating) || nextRating < 0 || nextRating > 10)) {
    return new Response(
      JSON.stringify({ ok: false, error: 'Score must be between 0 and 10.' }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    );
  }

  const meta: FeedItemMetadata = { ...(row.metadata ?? {}) };
  if (body.cuisine !== undefined) meta.cuisine = body.cuisine?.trim() || undefined;
  if (body.location !== undefined) meta.location = body.location?.trim() || undefined;
  if (body.priceTier !== undefined) meta.priceTier = body.priceTier?.trim() || undefined;

  const subtitle =
    [meta.cuisine, meta.location].filter(Boolean).join(' · ') || row.subtitle;

  const { error } = await supabase
    .from('feed_items')
    .update({
      rating: nextRating,
      notes: body.notes !== undefined ? body.notes?.trim() || null : row.notes,
      subtitle,
      metadata: meta,
    })
    .eq('id', id);

  if (error) {
    return new Response(JSON.stringify({ ok: false, error: error.message }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
};

/**
 * DELETE /api/admin/beli
 * Removes a Beli entry by ID.
 */
export const DELETE: APIRoute = async ({ request, cookies }) => {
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

  const body = (await request.json()) as { id?: number };
  const id = Number(body.id);
  if (!Number.isInteger(id) || id <= 0) {
    return new Response(JSON.stringify({ ok: false, error: 'Invalid ID.' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const { error } = await supabase
    .from('feed_items')
    .delete()
    .eq('id', id)
    .eq('source', 'beli');

  if (error) {
    return new Response(JSON.stringify({ ok: false, error: error.message }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
};

import type { APIRoute } from 'astro';
import { randomBytes } from 'node:crypto';
import { isAdminAuthorized } from '../../../lib/admin-auth';
import {
  detectImageFromBytes,
  extractFeedMediaStoragePath,
} from '../../../lib/security';
import { getSupabaseAdminClient } from '../../../lib/supabase';
import type { FeedItemMetadata, StravaPhoto } from '../../../lib/types';

const MAX_BYTES = 10 * 1024 * 1024; // 10 MB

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

  const form = await request.formData();
  const feedItemId = Number(form.get('feedItemId'));
  const caption = String(form.get('caption') ?? '').trim() || null;
  const files = form
    .getAll('photos')
    .filter((f): f is File => f instanceof File && f.size > 0);

  if (!Number.isInteger(feedItemId) || feedItemId <= 0) {
    return new Response(
      JSON.stringify({ ok: false, error: 'Please select a workout.' }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    );
  }

  if (files.length === 0) {
    return new Response(
      JSON.stringify({ ok: false, error: 'Please attach at least one image.' }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    );
  }

  const { data: row, error: fetchErr } = await supabase
    .from('feed_items')
    .select('id, image_url, metadata')
    .eq('id', feedItemId)
    .maybeSingle<{
      id: number;
      image_url: string | null;
      metadata: FeedItemMetadata | null;
    }>();

  if (fetchErr || !row) {
    return new Response(
      JSON.stringify({ ok: false, error: 'Workout not found.' }),
      { status: 404, headers: { 'Content-Type': 'application/json' } },
    );
  }

  const existingMeta: FeedItemMetadata = row.metadata ?? {};
  const existingPhotos: StravaPhoto[] = Array.isArray(existingMeta.photos)
    ? [...existingMeta.photos]
    : [];

  const uploaded: StravaPhoto[] = [];

  for (const file of files.slice(0, 6)) {
    if (file.size > MAX_BYTES) {
      return new Response(
        JSON.stringify({
          ok: false,
          error: `${file.name} exceeds the 10 MB limit.`,
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );
    }

    const bytes = new Uint8Array(await file.arrayBuffer());
    const detected = detectImageFromBytes(bytes);
    if (!detected) {
      return new Response(
        JSON.stringify({
          ok: false,
          error: `${file.name} is not a valid JPG, PNG, WebP, GIF, or AVIF image.`,
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );
    }

    const photoId = randomBytes(6).toString('hex');
    const storagePath = `workouts/${feedItemId}/${Date.now()}-${photoId}.${detected.ext}`;

    const { error: uploadErr } = await supabase.storage
      .from('feed-media')
      .upload(storagePath, bytes, {
        contentType: detected.mime,
        upsert: false,
      });

    if (uploadErr) {
      return new Response(
        JSON.stringify({
          ok: false,
          error: `Upload failed: ${uploadErr.message}`,
        }),
        { status: 500, headers: { 'Content-Type': 'application/json' } },
      );
    }

    const { data: pub } = supabase.storage
      .from('feed-media')
      .getPublicUrl(storagePath);

    uploaded.push({
      id: photoId,
      url: pub.publicUrl,
      caption,
      source: 'upload',
    });
  }

  const mergedPhotos = [...existingPhotos, ...uploaded];
  const updatedMeta: FeedItemMetadata = {
    ...existingMeta,
    photos: mergedPhotos,
  };

  const { error: updateErr } = await supabase
    .from('feed_items')
    .update({
      image_url: row.image_url ?? mergedPhotos[0]?.url ?? null,
      metadata: updatedMeta,
    })
    .eq('id', feedItemId);

  if (updateErr) {
    return new Response(
      JSON.stringify({ ok: false, error: updateErr.message }),
      { status: 500, headers: { 'Content-Type': 'application/json' } },
    );
  }

  return new Response(
    JSON.stringify({ ok: true, uploadedCount: uploaded.length, photos: mergedPhotos }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
};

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

  const body = (await request.json()) as {
    feedItemId?: number;
    photoId?: string;
  };
  const feedItemId = Number(body.feedItemId);
  const photoId = String(body.photoId ?? '').trim();

  if (!Number.isInteger(feedItemId) || !photoId) {
    return new Response(
      JSON.stringify({ ok: false, error: 'Missing feedItemId or photoId.' }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    );
  }

  const { data: row } = await supabase
    .from('feed_items')
    .select('id, metadata')
    .eq('id', feedItemId)
    .maybeSingle<{ id: number; metadata: FeedItemMetadata | null }>();

  if (!row) {
    return new Response(JSON.stringify({ ok: false, error: 'Not found' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const meta = row.metadata ?? {};
  const removed = (meta.photos ?? []).find((p) => p.id === photoId);
  const photos = (meta.photos ?? []).filter((p) => p.id !== photoId);

  const { error } = await supabase
    .from('feed_items')
    .update({
      image_url: photos[0]?.url ?? null,
      metadata: { ...meta, photos },
    })
    .eq('id', feedItemId);

  if (error) {
    return new Response(JSON.stringify({ ok: false, error: error.message }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // Clean up orphaned object from Supabase Storage (best-effort)
  const storagePath = extractFeedMediaStoragePath(removed?.url);
  if (storagePath) {
    await supabase.storage.from('feed-media').remove([storagePath]).catch(() => {});
  }

  return new Response(JSON.stringify({ ok: true, remaining: photos.length }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
};

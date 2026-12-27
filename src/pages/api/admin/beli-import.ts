import type { APIRoute } from 'astro';
import { isAdminAuthorized } from '../../../lib/admin-auth';
import {
  buildBeliExternalId,
  parseBeliCsv,
  parseBeliText,
  type ParsedBeliSpot,
} from '../../../lib/beli-parser';
import { sanitizeHttpUrl } from '../../../lib/security';
import { getSupabaseAdminClient } from '../../../lib/supabase';
import type { DbFeedItem } from '../../../lib/types';

/**
 * POST /api/admin/beli-import
 * Supports dry-run preview (`dryRun: true`) and actual upsert (`dryRun: false`)
 * from either a CSV upload, quick-paste lines, Beli OCR text, or pre-edited JSON `items[]`.
 */
export const POST: APIRoute = async ({ request, cookies }) => {
  if (!isAdminAuthorized(request, cookies)) {
    return new Response(JSON.stringify({ ok: false, error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  let parsed: ParsedBeliSpot[] = [];
  let dryRun = false;

  const contentType = request.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    const body = (await request.json()) as {
      dryRun?: boolean;
      rawText?: string;
      items?: ParsedBeliSpot[];
    };
    dryRun = Boolean(body.dryRun);
    if (Array.isArray(body.items)) {
      parsed = body.items.filter((i) => Boolean(i?.name?.trim()));
    } else if (body.rawText) {
      parsed = parseBeliText(body.rawText);
    }
  } else {
    const form = await request.formData();
    dryRun = String(form.get('dryRun') ?? '') === 'true';
    const file = form.get('file');
    const rawText = String(form.get('rawText') ?? '').trim();

    if (file instanceof File && file.size > 0) {
      const text = await file.text();
      parsed = parseBeliCsv(text);
    } else if (rawText) {
      parsed = parseBeliText(rawText);
    }
  }

  if (parsed.length === 0) {
    return new Response(
      JSON.stringify({
        ok: false,
        error:
          'Could not detect any restaurant spots. Try pipe-separated lines like "Tartine | 9.4 | Bakery | Mission, SF" or a CSV with a Name/Restaurant column.',
      }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    );
  }

  if (dryRun) {
    return new Response(
      JSON.stringify({ ok: true, count: parsed.length, items: parsed }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }

  const supabase = getSupabaseAdminClient();
  if (!supabase) {
    return new Response(
      JSON.stringify({ ok: false, error: 'Supabase admin client unavailable' }),
      { status: 500, headers: { 'Content-Type': 'application/json' } },
    );
  }

  // Deduplicate by external_id before upserting so Postgres never rejects duplicate keys in one batch
  const nowMs = Date.now();
  const deduped = new Map<string, DbFeedItem>();

  parsed.forEach((spot, index) => {
    const externalId = buildBeliExternalId(spot.name, spot.location);
    const occurredAt =
      spot.visitedDate ?? new Date(nowMs - index * 60_000).toISOString();
    const subtitle =
      [spot.cuisine, spot.location].filter(Boolean).join(' · ') || null;

    deduped.set(externalId, {
      source: 'beli',
      external_id: externalId,
      category: 'food',
      title: spot.name.trim(),
      subtitle,
      rating:
        spot.rating !== null &&
        spot.rating !== undefined &&
        !Number.isNaN(Number(spot.rating))
          ? Number(spot.rating)
          : null,
      occurred_at: occurredAt,
      url: sanitizeHttpUrl(spot.url),
      image_url: null,
      notes: spot.notes?.trim() || null,
      metadata: {
        cuisine: spot.cuisine?.trim() || undefined,
        location: spot.location?.trim() || undefined,
        priceTier: spot.priceTier?.trim() || undefined,
        spotType: spot.spotType?.trim() || undefined,
      },
    });
  });

  const rows = [...deduped.values()];
  const { error } = await supabase
    .from('feed_items')
    .upsert(rows, { onConflict: 'source,external_id' });

  if (error) {
    return new Response(JSON.stringify({ ok: false, error: error.message }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  return new Response(
    JSON.stringify({ ok: true, importedCount: rows.length }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
};

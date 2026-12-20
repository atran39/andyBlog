import type { APIRoute } from 'astro';
import { isAdminAuthorized } from '../../../lib/admin-auth';
import { getSupabaseAdminClient } from '../../../lib/supabase';
import type { FeedItemMetadata } from '../../../lib/types';

interface FeedRow {
  id: number;
  source: string;
  external_id: string;
  category: string;
  title: string;
  subtitle: string | null;
  rating: number | null;
  occurred_at: string;
  url: string | null;
  image_url: string | null;
  notes: string | null;
  metadata: FeedItemMetadata | null;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function normalizeTitle(s: string | null | undefined): string {
  return String(s ?? '')
    .replace(/&#0*39;|&#x0*27;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function normalizeSportFamily(sport: string | undefined): string {
  const s = String(sport ?? '')
    .toLowerCase()
    .replace(/[^a-z]/g, '');
  if (!s) return 'workout';
  if (s.includes('run')) return 'run';
  if (s.includes('ride') || s.includes('cycl') || s.includes('bike'))
    return 'ride';
  if (s.includes('walk') || s.includes('hike')) return 'walk';
  if (s.includes('swim')) return 'swim';
  if (s.includes('tennis') || s.includes('pickle') || s.includes('badminton'))
    return 'racquet';
  if (s.includes('ski') || s.includes('snowboard')) return 'snow';
  return s;
}

function summarizeRow(r: FeedRow) {
  const m = r.metadata ?? {};
  return {
    id: r.id,
    source: r.source,
    external_id: r.external_id,
    category: r.category,
    title: r.title,
    subtitle: r.subtitle,
    rating: r.rating,
    occurred_at: r.occurred_at,
    url: r.url,
    image_url: r.image_url,
    notes: r.notes ? r.notes.slice(0, 140) : null,
    hasGps: Array.isArray(m.polyline) && m.polyline.length >= 2,
    photoCount: Array.isArray(m.photos) ? m.photos.length : 0,
    liked: Boolean(m.liked),
    distanceMeters: m.distanceMeters ?? null,
    sportType: m.sportType ?? null,
    stravaId: m.stravaId ?? null,
  };
}

function scoreRowForKeeping(r: FeedRow): number {
  const m = r.metadata ?? {};
  let score = 0;
  if (r.category === 'movies') {
    if (r.external_id.startsWith('letterboxd-watch-')) score += 20;
    if (r.image_url?.includes('0-600-0-900-crop')) score += 10;
    else if (r.image_url) score += 5;
    if (r.notes) score += 6;
    if (r.rating !== null) score += 4;
    if (m.liked) score += 3;
  } else if (r.category === 'fitness') {
    if (r.source === 'intervals') score += 15;
    if (Array.isArray(m.polyline) && m.polyline.length >= 2) score += 10;
    if (Array.isArray(m.photos) && m.photos.length > 0) score += 8;
    if (m.weather) score += 4;
    if (r.notes) score += 4;
  } else {
    if (r.image_url) score += 5;
    if (r.notes) score += 5;
    if (r.rating !== null) score += 3;
  }
  return score;
}

async function scanDuplicates(
  supabase: NonNullable<ReturnType<typeof getSupabaseAdminClient>>,
) {
  const rows: FeedRow[] = [];
  const pageSize = 1000;
  let from = 0;

  while (true) {
    const { data, error } = await supabase
      .from('feed_items')
      .select(
        'id, source, external_id, category, title, subtitle, rating, occurred_at, url, image_url, notes, metadata',
      )
      .neq('category', 'music') // Music blocks are grouped per album/day by design
      .order('occurred_at', { ascending: false })
      .range(from, from + pageSize - 1);

    if (error) throw new Error(error.message);
    if (!data || data.length === 0) break;
    rows.push(...(data as FeedRow[]));
    if (data.length < pageSize) break;
    from += pageSize;
  }

  // Build connected duplicate clusters
  const parent = new Map<number, number>();
  const find = (x: number): number => {
    const p = parent.get(x) ?? x;
    if (p === x) return x;
    const root = find(p);
    parent.set(x, root);
    return root;
  };
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };

  const reasons = new Map<string, string>();
  const markDup = (a: FeedRow, b: FeedRow, reason: string) => {
    union(a.id, b.id);
    const k = `${Math.min(a.id, b.id)}:${Math.max(a.id, b.id)}`;
    if (!reasons.has(k)) reasons.set(k, reason);
  };

  // Group by category for fast comparison
  const byCategory = new Map<string, FeedRow[]>();
  for (const r of rows) {
    const arr = byCategory.get(r.category) ?? [];
    arr.push(r);
    byCategory.set(r.category, arr);
  }

  // 1. Movies: same normalized title + year within ±3 days
  const movies = byCategory.get('movies') ?? [];
  const moviesByTitle = new Map<string, FeedRow[]>();
  for (const m of movies) {
    const yr = m.metadata?.filmYear ?? m.subtitle ?? '';
    const key = `${normalizeTitle(m.title)}::${yr}`;
    const arr = moviesByTitle.get(key) ?? [];
    arr.push(m);
    moviesByTitle.set(key, arr);
  }
  for (const bucket of moviesByTitle.values()) {
    if (bucket.length < 2) continue;
    for (let i = 0; i < bucket.length; i++) {
      for (let j = i + 1; j < bucket.length; j++) {
        const a = bucket[i];
        const b = bucket[j];
        const dA = new Date(
          `${(a.metadata?.watchedDate || a.occurred_at.slice(0, 10)).slice(0, 10)}T12:00:00Z`,
        ).getTime();
        const dB = new Date(
          `${(b.metadata?.watchedDate || b.occurred_at.slice(0, 10)).slice(0, 10)}T12:00:00Z`,
        ).getTime();
        if (Math.abs(dA - dB) <= 3 * 24 * 60 * 60 * 1000) {
          markDup(a, b, 'Same movie logged within 3 days');
        }
      }
    }
  }

  // 2. Fitness: same stravaId OR start time within ±5 min + matching distance/sport
  const fitness = byCategory.get('fitness') ?? [];
  const byStravaId = new Map<string, FeedRow[]>();
  for (const f of fitness) {
    const sid =
      f.source === 'strava'
        ? f.external_id
        : f.metadata?.stravaId
          ? String(f.metadata.stravaId)
          : '';
    if (sid) {
      const arr = byStravaId.get(sid) ?? [];
      arr.push(f);
      byStravaId.set(sid, arr);
    }
  }
  for (const bucket of byStravaId.values()) {
    for (let i = 1; i < bucket.length; i++) {
      markDup(bucket[0], bucket[i], 'Same Strava activity ID');
    }
  }
  // Sorted DESC by occurred_at -> only check neighbors within 5 minutes
  for (let i = 0; i < fitness.length; i++) {
    const a = fitness[i];
    const tA = new Date(a.occurred_at).getTime();
    const distA = a.metadata?.distanceMeters ?? 0;
    const famA = normalizeSportFamily(a.metadata?.sportType ?? a.subtitle ?? '');

    for (let j = i + 1; j < fitness.length; j++) {
      const b = fitness[j];
      const tB = new Date(b.occurred_at).getTime();
      if (tA - tB > 5 * 60 * 1000) break;

      const distB = b.metadata?.distanceMeters ?? 0;
      const famB = normalizeSportFamily(
        b.metadata?.sportType ?? b.subtitle ?? '',
      );

      if (distA >= 100 && distB >= 100) {
        const tol = Math.max(150, Math.max(distA, distB) * 0.12);
        if (Math.abs(distA - distB) <= tol) {
          markDup(a, b, 'Overlapping workout time & distance');
        }
      } else if (distA < 100 && distB < 100 && tA - tB <= 2 * 60 * 1000 && famA === famB) {
        markDup(a, b, 'Overlapping indoor workout');
      }
    }
  }

  // 3. Books / Food / Social: same category + normalized title within ±1 day
  for (const cat of ['books', 'food', 'social']) {
    const list = byCategory.get(cat) ?? [];
    const byTitle = new Map<string, FeedRow[]>();
    for (const item of list) {
      const key = normalizeTitle(item.title);
      if (!key) continue;
      const arr = byTitle.get(key) ?? [];
      arr.push(item);
      byTitle.set(key, arr);
    }
    for (const bucket of byTitle.values()) {
      if (bucket.length < 2) continue;
      for (let i = 0; i < bucket.length; i++) {
        for (let j = i + 1; j < bucket.length; j++) {
          const tA = new Date(bucket[i].occurred_at).getTime();
          const tB = new Date(bucket[j].occurred_at).getTime();
          if (Math.abs(tA - tB) <= 24 * 60 * 60 * 1000) {
            markDup(bucket[i], bucket[j], `Duplicate ${cat} entry on same day`);
          }
        }
      }
    }
  }

  // Collect clusters with >= 2 items
  const clusters = new Map<number, FeedRow[]>();
  for (const r of rows) {
    const root = find(r.id);
    const arr = clusters.get(root) ?? [];
    arr.push(r);
    clusters.set(root, arr);
  }

  const groups = [];
  for (const [rootId, items] of clusters.entries()) {
    if (items.length < 2) continue;
    const sorted = [...items].sort((a, b) => {
      const diff = scoreRowForKeeping(b) - scoreRowForKeeping(a);
      if (diff !== 0) return diff;
      return b.id - a.id;
    });

    // Find a representative reason
    let reason = 'Potential duplicate';
    for (let i = 0; i < sorted.length; i++) {
      for (let j = i + 1; j < sorted.length; j++) {
        const k = `${Math.min(sorted[i].id, sorted[j].id)}:${Math.max(sorted[i].id, sorted[j].id)}`;
        if (reasons.has(k)) {
          reason = reasons.get(k)!;
          break;
        }
      }
    }

    groups.push({
      key: `${sorted[0].category}-${rootId}`,
      category: sorted[0].category,
      reason,
      recommendedKeepId: sorted[0].id,
      items: sorted.map(summarizeRow),
    });
  }

  groups.sort(
    (a, b) =>
      new Date(b.items[0].occurred_at).getTime() -
      new Date(a.items[0].occurred_at).getTime(),
  );

  return groups;
}

export const GET: APIRoute = async ({ request, cookies, url }) => {
  if (!isAdminAuthorized(request, cookies)) {
    return json({ ok: false, error: 'Unauthorized' }, 401);
  }

  const supabase = getSupabaseAdminClient();
  if (!supabase) {
    return json({ ok: false, error: 'Supabase admin client unavailable' }, 500);
  }

  const mode = url.searchParams.get('mode') ?? 'list';

  if (mode === 'duplicates') {
    try {
      const groups = await scanDuplicates(supabase);
      return json({ ok: true, groups });
    } catch (err) {
      return json(
        {
          ok: false,
          error: err instanceof Error ? err.message : 'Duplicate scan failed',
        },
        500,
      );
    }
  }

  const category = (url.searchParams.get('category') ?? 'all').toLowerCase();
  const q = (url.searchParams.get('q') ?? '').trim();
  const limitRaw = Number(url.searchParams.get('limit') ?? '40');
  const limit = Number.isFinite(limitRaw)
    ? Math.min(Math.max(Math.floor(limitRaw), 1), 100)
    : 40;

  let query = supabase
    .from('feed_items')
    .select(
      'id, source, external_id, category, title, subtitle, rating, occurred_at, url, image_url, notes, metadata',
    )
    .order('occurred_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(limit);

  if (
    category !== 'all' &&
    ['fitness', 'movies', 'music', 'social', 'food', 'books'].includes(category)
  ) {
    query = query.eq('category', category);
  }

  if (q) {
    const escaped = q.replace(/[%_,]/g, '');
    if (escaped) {
      query = query.or(`title.ilike.%${escaped}%,subtitle.ilike.%${escaped}%`);
    }
  }

  const { data, error } = await query;
  if (error) {
    return json({ ok: false, error: error.message }, 500);
  }

  return json({
    ok: true,
    items: ((data as FeedRow[]) ?? []).map(summarizeRow),
  });
};

export const DELETE: APIRoute = async ({ request, cookies }) => {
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

  const rawIds = Array.isArray(payload.ids)
    ? payload.ids
    : payload.id !== undefined
      ? [payload.id]
      : [];
  const ids = [
    ...new Set(
      rawIds
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n > 0),
    ),
  ];

  if (ids.length === 0) {
    return json({ ok: false, error: 'At least one valid item id is required.' }, 400);
  }

  const mergeIntoId = Number(payload.mergeIntoId ?? 0);

  // Optional smart merge: carry over photos/GPS/weather/liked/notes/rating before deleting duplicate(s)
  if (Number.isInteger(mergeIntoId) && mergeIntoId > 0 && !ids.includes(mergeIntoId)) {
    const { data: rows } = await supabase
      .from('feed_items')
      .select('id, rating, image_url, notes, metadata')
      .in('id', [mergeIntoId, ...ids]);

    const keep = (rows ?? []).find((r) => r.id === mergeIntoId);
    const extras = (rows ?? []).filter((r) => ids.includes(r.id));

    if (keep && extras.length > 0) {
      const mergedMeta: FeedItemMetadata = {
        ...((keep.metadata as FeedItemMetadata) ?? {}),
      };
      let nextRating = keep.rating;
      let nextImage = keep.image_url;
      let nextNotes = keep.notes;

      for (const ex of extras) {
        const em = (ex.metadata as FeedItemMetadata) ?? {};
        if (nextRating === null && ex.rating !== null) nextRating = ex.rating;
        if (!nextImage && ex.image_url) nextImage = ex.image_url;
        if (!nextNotes && ex.notes) nextNotes = ex.notes;
        if (em.liked) mergedMeta.liked = true;
        if (!mergedMeta.weather && em.weather) mergedMeta.weather = em.weather;
        if (
          (!Array.isArray(mergedMeta.polyline) || mergedMeta.polyline.length < 2) &&
          Array.isArray(em.polyline) &&
          em.polyline.length >= 2
        ) {
          mergedMeta.polyline = em.polyline;
        }
        if (Array.isArray(em.photos) && em.photos.length > 0) {
          const existingPhotos = Array.isArray(mergedMeta.photos)
            ? [...mergedMeta.photos]
            : [];
          const seen = new Set(existingPhotos.map((p) => p.id));
          for (const p of em.photos) {
            if (!seen.has(p.id)) {
              existingPhotos.push(p);
              seen.add(p.id);
            }
          }
          mergedMeta.photos = existingPhotos;
        }
      }

      await supabase
        .from('feed_items')
        .update({
          rating: nextRating,
          image_url: nextImage,
          notes: nextNotes,
          metadata: mergedMeta,
        })
        .eq('id', mergeIntoId);
    }
  }

  const { error } = await supabase.from('feed_items').delete().in('id', ids);
  if (error) {
    return json({ ok: false, error: error.message }, 500);
  }

  return json({ ok: true, deletedCount: ids.length });
};

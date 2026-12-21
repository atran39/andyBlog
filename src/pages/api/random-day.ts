import type { APIRoute } from 'astro';
import { parseTimelineJump } from '../../lib/feed-service';
import { getDayKey } from '../../lib/format';
import { MOCK_FEED_ITEMS } from '../../lib/mock-data';
import { getPublishedPosts } from '../../lib/posts-service';
import { getSupabasePublicClient } from '../../lib/supabase';
import type { FeedCategory } from '../../lib/types';

const validCategories = new Set<FeedCategory>([
  'writing',
  'fitness',
  'movies',
  'music',
  'social',
  'food',
  'books',
]);

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
  });
}

export const GET: APIRoute = async ({ url }) => {
  const rawCat = (url.searchParams.get('category') ?? 'all').toLowerCase();
  const normalizedCat = rawCat === 'posts' ? 'writing' : rawCat;
  const activeCategory: FeedCategory | 'all' = validCategories.has(
    normalizedCat as FeedCategory,
  )
    ? (normalizedCat as FeedCategory)
    : 'all';

  const likedOnly =
    activeCategory === 'movies' && url.searchParams.get('liked') === '1';
  const excludeRaw = (url.searchParams.get('exclude') ?? '').trim();
  const excludeDay = /^\d{4}-\d{2}-\d{2}$/.test(excludeRaw) ? excludeRaw : null;

  let dayKey: string | null = null;

  if (activeCategory === 'writing') {
    const posts = await getPublishedPosts();
    const days = [...new Set(posts.map((p) => getDayKey(p.publishedAt)).filter(Boolean))];
    const pool =
      excludeDay && days.length > 1 ? days.filter((d) => d !== excludeDay) : days;
    if (pool.length > 0) {
      dayKey = pool[Math.floor(Math.random() * pool.length)];
    }
  } else {
    const supabase = getSupabasePublicClient();
    if (supabase) {
      const rpcCategory = activeCategory === 'all' ? null : activeCategory;
      const { data, error } = await supabase.rpc('get_random_day', {
        p_category: rpcCategory,
        p_liked_only: likedOnly,
        p_exclude_day: excludeDay,
      });

      if (!error && typeof data === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(data)) {
        dayKey = data;
      } else if (!error && !data && excludeDay) {
        // Fallback if only 1 day exists in this filter
        const retry = await supabase.rpc('get_random_day', {
          p_category: rpcCategory,
          p_liked_only: likedOnly,
          p_exclude_day: null,
        });
        if (typeof retry.data === 'string') dayKey = retry.data;
      }
    } else {
      const pool = MOCK_FEED_ITEMS.filter(
        (i) => activeCategory === 'all' || i.category === activeCategory,
      );
      const days = [...new Set(pool.map((i) => getDayKey(i.occurredAt)).filter(Boolean))];
      if (days.length > 0) {
        dayKey = days[Math.floor(Math.random() * days.length)];
      }
    }
  }

  if (!dayKey) {
    return json({ ok: false, error: 'No populated days found for this filter.' }, 404);
  }

  const parsed = parseTimelineJump(dayKey);
  return json({
    ok: true,
    token: parsed.token ?? dayKey,
    label: parsed.label ?? dayKey,
  });
};

import { getCollection } from 'astro:content';
import { MOCK_DAILY_METRIC, MOCK_FEED_ITEMS } from './mock-data';
import { getSupabasePublicClient } from './supabase';
import type {
  DailyMetric,
  DbFeedItem,
  FeedCategory,
  UnifiedFeedItem,
} from './types';

function estimateReadTime(body: string | undefined): number {
  const words = (body ?? '').trim().split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round(words / 220));
}

function mapDbRowToUnified(row: DbFeedItem): UnifiedFeedItem {
  return {
    id: `${row.source}-${row.id ?? row.external_id}`,
    source: row.source,
    category: row.category,
    title: row.title,
    subtitle: row.subtitle,
    rating: row.rating !== null && row.rating !== undefined ? Number(row.rating) : null,
    occurredAt: row.occurred_at,
    url: row.url,
    imageUrl: row.image_url,
    notes: row.notes,
    metadata: row.metadata ?? {},
  };
}

export interface UnifiedFeedResult {
  items: UnifiedFeedItem[];
  totalCount: number;
  categoryCounts: Record<FeedCategory | 'all', number>;
  latestMetric: DailyMetric | null;
  usingMockData: boolean;
}

export async function getUnifiedFeed(options?: {
  category?: FeedCategory | 'all';
  sort?: 'recent' | 'top';
  offset?: number;
  limit?: number;
}): Promise<UnifiedFeedResult> {
  const activeCategory = options?.category ?? 'all';
  const sort = options?.sort ?? 'recent';
  const offset = Math.max(0, options?.offset ?? 0);
  const limit = options?.limit ?? 40;

  // 1. Load local MDX blog posts from Astro Content Collections
  const posts = await getCollection('blog', ({ data }) => !data.draft);
  const blogItems: UnifiedFeedItem[] = posts.map((post) => ({
    id: `blog-${post.id}`,
    source: 'blog',
    category: 'writing',
    title: post.data.title,
    subtitle: post.data.tags.slice(0, 3).join(' · ') || null,
    occurredAt: post.data.pubDate.toISOString(),
    url: `/blog/${post.id}`,
    imageUrl: null,
    notes: post.data.description,
    metadata: {
      slug: post.id,
      tags: post.data.tags,
      readTimeMinutes: estimateReadTime(post.body),
    },
  }));

  // 2. Load synced external feed items & daily wellness from Supabase (or graceful mock fallback)
  let externalItems: UnifiedFeedItem[] = [];
  let latestMetric: DailyMetric | null = null;
  let usingMockData = false;

  const supabase = getSupabasePublicClient();
  if (supabase) {
    try {
      const [{ data: feedRows, error: feedErr }, { data: metricRow }] =
        await Promise.all([
          supabase
            .from('feed_items')
            .select(
              'id, source, external_id, category, title, subtitle, rating, occurred_at, url, image_url, notes, metadata',
            )
            .order('occurred_at', { ascending: false })
            .limit(250),
          supabase
            .from('daily_metrics')
            .select('date, sleep_secs, resting_hr, hrv, ctl, atl, readiness, metadata')
            .order('date', { ascending: false })
            .limit(1)
            .maybeSingle<DailyMetric>(),
        ]);

      if (!feedErr && feedRows && feedRows.length > 0) {
        externalItems = (feedRows as DbFeedItem[]).map(mapDbRowToUnified);
        latestMetric = metricRow ?? null;
      } else {
        // Supabase configured but empty (before first /api/sync) -> fall back to mock preview
        usingMockData = true;
        externalItems = MOCK_FEED_ITEMS;
        latestMetric = metricRow ?? MOCK_DAILY_METRIC;
      }
    } catch {
      usingMockData = true;
      externalItems = MOCK_FEED_ITEMS;
      latestMetric = MOCK_DAILY_METRIC;
    }
  } else {
    usingMockData = true;
    externalItems = MOCK_FEED_ITEMS;
    latestMetric = MOCK_DAILY_METRIC;
  }

  // 3. Merge and sort everything chronologically (newest first)
  const merged = [...blogItems, ...externalItems].sort(
    (a, b) =>
      new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime(),
  );

  // 4. Compute per-category counts for filter pills
  const categoryCounts: Record<FeedCategory | 'all', number> = {
    all: merged.length,
    writing: 0,
    fitness: 0,
    movies: 0,
    music: 0,
    social: 0,
    food: 0,
    books: 0,
  };

  for (const item of merged) {
    categoryCounts[item.category] = (categoryCounts[item.category] ?? 0) + 1;
  }

  const filtered =
    activeCategory === 'all'
      ? merged
      : merged.filter((item) => item.category === activeCategory);

  if (sort === 'top') {
    filtered.sort((a, b) => {
      const ra = a.rating ?? -1;
      const rb = b.rating ?? -1;
      if (rb !== ra) return rb - ra;
      return new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime();
    });
  }

  return {
    items: filtered.slice(offset, offset + limit),
    totalCount: filtered.length,
    categoryCounts,
    latestMetric,
    usingMockData,
  };
}

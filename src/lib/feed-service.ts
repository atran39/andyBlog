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
    rating:
      row.rating !== null && row.rating !== undefined
        ? Number(row.rating)
        : null,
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

const DB_CATEGORIES: Exclude<FeedCategory, 'writing'>[] = [
  'fitness',
  'movies',
  'music',
  'social',
  'food',
  'books',
];

const SELECT_COLUMNS =
  'id, source, external_id, category, title, subtitle, rating, occurred_at, url, image_url, notes, metadata';

export async function getUnifiedFeed(options?: {
  category?: FeedCategory | 'all';
  sort?: 'recent' | 'top';
  offset?: number;
  limit?: number;
}): Promise<UnifiedFeedResult> {
  const activeCategory = options?.category ?? 'all';
  const sort = options?.sort ?? 'recent';
  const offset = Math.max(0, options?.offset ?? 0);
  const limit = options?.limit ?? 25;

  // 1. Load local MDX blog posts from Astro Content Collections
  const posts = await getCollection('blog', ({ data }) => !data.draft);
  const blogItems: UnifiedFeedItem[] = posts
    .map((post) => ({
      id: `blog-${post.id}`,
      source: 'blog' as const,
      category: 'writing' as const,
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
    }))
    .sort(
      (a, b) =>
        new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime(),
    );

  const supabase = getSupabasePublicClient();

  // 2. Query Supabase with true DB-side pagination & exact indexed category counts
  if (supabase) {
    try {
      const [metricRes, ...countResults] = await Promise.all([
        supabase
          .from('daily_metrics')
          .select(
            'date, sleep_secs, resting_hr, hrv, ctl, atl, readiness, metadata',
          )
          .order('date', { ascending: false })
          .limit(1)
          .maybeSingle<DailyMetric>(),
        ...DB_CATEGORIES.map((cat) =>
          supabase
            .from('feed_items')
            .select('id', { count: 'exact', head: true })
            .eq('category', cat),
        ),
      ]);

      const categoryCounts: Record<FeedCategory | 'all', number> = {
        all: blogItems.length,
        writing: blogItems.length,
        fitness: 0,
        movies: 0,
        music: 0,
        social: 0,
        food: 0,
        books: 0,
      };

      let dbTotal = 0;
      DB_CATEGORIES.forEach((cat, idx) => {
        const cnt = countResults[idx]?.count ?? 0;
        categoryCounts[cat] = cnt;
        dbTotal += cnt;
      });
      categoryCounts.all = blogItems.length + dbTotal;

      // Only use live DB path when Supabase actually has synced rows
      if (dbTotal > 0) {
        const latestMetric = metricRes.data ?? null;

        if (activeCategory === 'writing') {
          return {
            items: blogItems.slice(offset, offset + limit),
            totalCount: blogItems.length,
            categoryCounts,
            latestMetric,
            usingMockData: false,
          };
        }

        if (activeCategory !== 'all') {
          let query = supabase
            .from('feed_items')
            .select(SELECT_COLUMNS)
            .eq('category', activeCategory);

          if (sort === 'top') {
            query = query
              .order('rating', { ascending: false, nullsFirst: false })
              .order('occurred_at', { ascending: false });
          } else {
            query = query.order('occurred_at', { ascending: false });
          }

          const { data: rows, error } = await query.range(
            offset,
            offset + limit - 1,
          );

          if (!error && rows) {
            return {
              items: (rows as DbFeedItem[]).map(mapDbRowToUnified),
              totalCount: categoryCounts[activeCategory],
              categoryCounts,
              latestMetric,
              usingMockData: false,
            };
          }
        } else {
          // Unified 'all' stream: fetch only the prefix needed to merge cleanly with local MDX posts
          const needed = offset + limit;
          const { data: rows, error } = await supabase
            .from('feed_items')
            .select(SELECT_COLUMNS)
            .order('occurred_at', { ascending: false })
            .range(0, Math.max(0, needed - 1));

          if (!error && rows) {
            const merged = [
              ...blogItems,
              ...(rows as DbFeedItem[]).map(mapDbRowToUnified),
            ].sort(
              (a, b) =>
                new Date(b.occurredAt).getTime() -
                new Date(a.occurredAt).getTime(),
            );

            return {
              items: merged.slice(offset, offset + limit),
              totalCount: categoryCounts.all,
              categoryCounts,
              latestMetric,
              usingMockData: false,
            };
          }
        }
      }
    } catch {
      // Fall through to mock preview fallback
    }
  }

  // 3. Graceful preview fallback when Supabase is unconfigured or empty
  const merged = [...blogItems, ...MOCK_FEED_ITEMS].sort(
    (a, b) =>
      new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime(),
  );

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
      return (
        new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime()
      );
    });
  }

  return {
    items: filtered.slice(offset, offset + limit),
    totalCount: filtered.length,
    categoryCounts,
    latestMetric: MOCK_DAILY_METRIC,
    usingMockData: true,
  };
}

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

function collapseConsecutiveMusic(items: UnifiedFeedItem[]): UnifiedFeedItem[] {
  const result: UnifiedFeedItem[] = [];
  let buffer: UnifiedFeedItem[] = [];

  const flush = () => {
    if (buffer.length === 0) return;
    if (buffer.length === 1) {
      result.push(buffer[0]);
      buffer = [];
      return;
    }

    const newest = buffer[0];
    const oldest = buffer[buffer.length - 1];
    const totalPlays = buffer.reduce(
      (sum, b) => sum + (b.metadata.playCount ?? b.metadata.tracks?.length ?? 1),
      0,
    );

    const uniqueArtists = [
      ...new Set(
        buffer
          .map((b) =>
            b.metadata.groupType === 'artist' ? b.title : b.subtitle || b.title,
          )
          .filter(Boolean),
      ),
    ];

    const summaryArtists =
      uniqueArtists.length <= 3
        ? uniqueArtists.join(', ')
        : `${uniqueArtists.slice(0, 3).join(', ')} + ${uniqueArtists.length - 3} more`;

    result.push({
      id: `music-session-${newest.id}-${buffer.length}`,
      source: newest.source,
      category: 'music',
      title: `Listening Session · ${buffer.length} blocks`,
      subtitle: summaryArtists,
      occurredAt: newest.occurredAt,
      url: newest.url,
      imageUrl: buffer.find((b) => b.imageUrl)?.imageUrl ?? null,
      notes: null,
      metadata: {
        isSession: true,
        sessionBlocks: [...buffer],
        sessionStartAt: oldest.occurredAt,
        sessionEndAt: newest.occurredAt,
        totalPlays,
      },
    });
    buffer = [];
  };

  for (const item of items) {
    if (item.category === 'music') {
      buffer.push(item);
    } else {
      flush();
      result.push(item);
    }
  }
  flush();

  return result;
}

export interface UnifiedFeedResult {
  items: UnifiedFeedItem[];
  totalCount: number;
  nextOffset: number;
  hasMore: boolean;
  remainingCount: number;
  availableYears: number[];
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

function buildYearRange(year: number | null): { startIso?: string; endIso?: string } {
  if (!year) return {};
  return {
    startIso: `${year}-01-01T00:00:00.000Z`,
    endIso: `${year + 1}-01-01T00:00:00.000Z`,
  };
}

function buildYearList(minYear: number, maxYear: number): number[] {
  if (!Number.isFinite(minYear) || !Number.isFinite(maxYear) || maxYear < minYear) {
    return [];
  }
  const years: number[] = [];
  for (let y = maxYear; y >= minYear; y--) {
    years.push(y);
  }
  return years;
}

export async function getUnifiedFeed(options?: {
  category?: FeedCategory | 'all';
  sort?: 'recent' | 'top';
  year?: number | null;
  offset?: number;
  limit?: number;
}): Promise<UnifiedFeedResult> {
  const activeCategory = options?.category ?? 'all';
  const sort = options?.sort ?? 'recent';
  const activeYear = options?.year ?? null;
  const offset = Math.max(0, options?.offset ?? 0);
  const limit = options?.limit ?? 20;
  const { startIso, endIso } = buildYearRange(activeYear);

  // 1. Load local MDX blog posts from Astro Content Collections
  const posts = await getCollection('blog', ({ data }) => !data.draft);
  const allBlogItems: UnifiedFeedItem[] = posts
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

  const blogItems = activeYear
    ? allBlogItems.filter(
        (b) => new Date(b.occurredAt).getUTCFullYear() === activeYear,
      )
    : allBlogItems;

  const supabase = getSupabasePublicClient();

  // 2. Query Supabase with indexed year filtering, DB-side pagination & exact counts
  if (supabase) {
    try {
      const makeCountQuery = (cat: Exclude<FeedCategory, 'writing'>) => {
        let q = supabase
          .from('feed_items')
          .select('id', { count: 'exact', head: true })
          .eq('category', cat);
        if (startIso && endIso) {
          q = q.gte('occurred_at', startIso).lt('occurred_at', endIso);
        }
        return q;
      };

      const [metricRes, earliestRes, latestRes, totalAllRes, ...countResults] =
        await Promise.all([
          supabase
            .from('daily_metrics')
            .select(
              'date, sleep_secs, resting_hr, hrv, ctl, atl, readiness, metadata',
            )
            .order('date', { ascending: false })
            .limit(1)
            .maybeSingle<DailyMetric>(),
          supabase
            .from('feed_items')
            .select('occurred_at')
            .order('occurred_at', { ascending: true })
            .limit(1)
            .maybeSingle<{ occurred_at: string }>(),
          supabase
            .from('feed_items')
            .select('occurred_at')
            .order('occurred_at', { ascending: false })
            .limit(1)
            .maybeSingle<{ occurred_at: string }>(),
          supabase
            .from('feed_items')
            .select('id', { count: 'exact', head: true }),
          ...DB_CATEGORIES.map(makeCountQuery),
        ]);

      const anyDbRows = (totalAllRes.count ?? 0) > 0;

      if (anyDbRows) {
        const latestMetric = metricRes.data ?? null;

        // Compute available years across DB + local MDX posts
        const yearCandidates: number[] = [];
        if (earliestRes.data?.occurred_at) {
          yearCandidates.push(new Date(earliestRes.data.occurred_at).getUTCFullYear());
        }
        if (latestRes.data?.occurred_at) {
          yearCandidates.push(new Date(latestRes.data.occurred_at).getUTCFullYear());
        }
        for (const b of allBlogItems) {
          yearCandidates.push(new Date(b.occurredAt).getUTCFullYear());
        }
        const availableYears =
          yearCandidates.length > 0
            ? buildYearList(Math.min(...yearCandidates), Math.max(...yearCandidates))
            : [];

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

        let dbYearTotal = 0;
        DB_CATEGORIES.forEach((cat, idx) => {
          const cnt = countResults[idx]?.count ?? 0;
          categoryCounts[cat] = cnt;
          dbYearTotal += cnt;
        });
        categoryCounts.all = blogItems.length + dbYearTotal;

        if (activeCategory === 'writing') {
          const slice = blogItems.slice(offset, offset + limit);
          const nextOffset = offset + slice.length;
          const remaining = Math.max(0, blogItems.length - nextOffset);
          return {
            items: slice,
            totalCount: blogItems.length,
            nextOffset,
            hasMore: remaining > 0,
            remainingCount: remaining,
            availableYears,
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

          if (startIso && endIso) {
            query = query.gte('occurred_at', startIso).lt('occurred_at', endIso);
          }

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
            const mapped = (rows as DbFeedItem[]).map(mapDbRowToUnified);
            const nextOffset = offset + mapped.length;
            const totalCat = categoryCounts[activeCategory];
            const remaining = Math.max(0, totalCat - nextOffset);
            return {
              items: mapped,
              totalCount: totalCat,
              nextOffset,
              hasMore: remaining > 0,
              remainingCount: remaining,
              availableYears,
              categoryCounts,
              latestMetric,
              usingMockData: false,
            };
          }
        } else {
          // Unified 'All' stream with consecutive music session collapsing
          const rawRows: UnifiedFeedItem[] = [];
          const chunkSize = 150;
          let dbCursor = 0;
          let collapsed: UnifiedFeedItem[] = [];
          let exhausted = false;

          for (let iter = 0; iter < 10; iter++) {
            let chunkQuery = supabase
              .from('feed_items')
              .select(SELECT_COLUMNS)
              .order('occurred_at', { ascending: false });

            if (startIso && endIso) {
              chunkQuery = chunkQuery
                .gte('occurred_at', startIso)
                .lt('occurred_at', endIso);
            }

            const { data: chunk, error } = await chunkQuery.range(
              dbCursor,
              dbCursor + chunkSize - 1,
            );

            if (error || !chunk) break;
            rawRows.push(...(chunk as DbFeedItem[]).map(mapDbRowToUnified));
            dbCursor += chunk.length;
            if (chunk.length < chunkSize) {
              exhausted = true;
            }

            const oldestFetchedMs =
              rawRows.length > 0
                ? new Date(rawRows[rawRows.length - 1].occurredAt).getTime()
                : 0;
            const relevantBlogs = exhausted
              ? blogItems
              : blogItems.filter(
                  (b) => new Date(b.occurredAt).getTime() >= oldestFetchedMs,
                );

            const mergedRaw = [...relevantBlogs, ...rawRows].sort(
              (a, b) =>
                new Date(b.occurredAt).getTime() -
                new Date(a.occurredAt).getTime(),
            );
            collapsed = collapseConsecutiveMusic(mergedRaw);

            if (exhausted || collapsed.length >= offset + limit + 2) {
              break;
            }
          }

          const pageItems = collapsed.slice(offset, offset + limit);
          const nextOffset = offset + pageItems.length;
          const hasMore = !exhausted || nextOffset < collapsed.length;
          const remainingCount = exhausted
            ? Math.max(0, collapsed.length - nextOffset)
            : Math.max(1, dbYearTotal - dbCursor);

          return {
            items: pageItems,
            totalCount: categoryCounts.all,
            nextOffset,
            hasMore,
            remainingCount,
            availableYears,
            categoryCounts,
            latestMetric,
            usingMockData: false,
          };
        }
      }
    } catch {
      // Fall through to mock preview fallback
    }
  }

  // 3. Graceful preview fallback when Supabase is unconfigured or empty
  const allMerged = [...allBlogItems, ...MOCK_FEED_ITEMS];
  const mockYears = [
    ...new Set(allMerged.map((i) => new Date(i.occurredAt).getUTCFullYear())),
  ].sort((a, b) => b - a);

  const merged = (
    activeYear
      ? allMerged.filter(
          (i) => new Date(i.occurredAt).getUTCFullYear() === activeYear,
        )
      : allMerged
  ).sort(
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

  let filtered =
    activeCategory === 'all'
      ? collapseConsecutiveMusic(merged)
      : merged.filter((item) => item.category === activeCategory);

  if (sort === 'top') {
    filtered = [...filtered].sort((a, b) => {
      const ra = a.rating ?? -1;
      const rb = b.rating ?? -1;
      if (rb !== ra) return rb - ra;
      return (
        new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime()
      );
    });
  }

  const slice = filtered.slice(offset, offset + limit);
  const nextOffset = offset + slice.length;
  const remainingCount = Math.max(0, filtered.length - nextOffset);

  return {
    items: slice,
    totalCount: filtered.length,
    nextOffset,
    hasMore: remainingCount > 0,
    remainingCount,
    availableYears: mockYears,
    categoryCounts,
    latestMetric: MOCK_DAILY_METRIC,
    usingMockData: true,
  };
}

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

export interface TimelineRange {
  minIso: string;
  maxIso: string;
  years: number[];
}

export interface UnifiedFeedResult {
  items: UnifiedFeedItem[];
  totalCount: number;
  nextOffset: number;
  hasMore: boolean;
  remainingCount: number;
  timelineRange: TimelineRange | null;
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

/**
 * Parses a timeline jump token (`YYYY-MM` or `YYYY`) into an exclusive upper-bound
 * ISO timestamp so jumping to `2024-09` shows September 2024 and flows seamlessly
 * backward into earlier months.
 */
export function parseTimelineJump(at?: string | null): {
  token: string | null;
  beforeIso: string | null;
  label: string | null;
} {
  if (!at) return { token: null, beforeIso: null, label: null };
  const trimmed = at.trim();

  const ym = trimmed.match(/^(\d{4})-(\d{2})$/);
  if (ym) {
    const year = Number(ym[1]);
    const month = Number(ym[2]);
    if (year >= 1990 && year <= 2100 && month >= 1 && month <= 12) {
      const nextMonth = new Date(Date.UTC(year, month, 1, 0, 0, 0));
      const label = new Intl.DateTimeFormat('en-US', {
        month: 'long',
        year: 'numeric',
        timeZone: 'UTC',
      }).format(new Date(Date.UTC(year, month - 1, 15)));
      return {
        token: `${year}-${String(month).padStart(2, '0')}`,
        beforeIso: nextMonth.toISOString(),
        label,
      };
    }
  }

  const yOnly = trimmed.match(/^(\d{4})$/);
  if (yOnly) {
    const year = Number(yOnly[1]);
    if (year >= 1990 && year <= 2100) {
      return {
        token: String(year),
        beforeIso: new Date(Date.UTC(year + 1, 0, 1, 0, 0, 0)).toISOString(),
        label: String(year),
      };
    }
  }

  return { token: null, beforeIso: null, label: null };
}

function buildTimelineRange(minIso?: string | null, maxIso?: string | null): TimelineRange | null {
  if (!minIso || !maxIso) return null;
  const minYear = new Date(minIso).getUTCFullYear();
  const maxYear = new Date(maxIso).getUTCFullYear();
  if (!Number.isFinite(minYear) || !Number.isFinite(maxYear) || maxYear < minYear) {
    return null;
  }
  const years: number[] = [];
  for (let y = maxYear; y >= minYear; y--) {
    years.push(y);
  }
  return { minIso, maxIso, years };
}

export async function getUnifiedFeed(options?: {
  category?: FeedCategory | 'all';
  sort?: 'recent' | 'top';
  at?: string | null;
  offset?: number;
  limit?: number;
}): Promise<UnifiedFeedResult> {
  const activeCategory = options?.category ?? 'all';
  const sort = options?.sort ?? 'recent';
  const { beforeIso } = parseTimelineJump(options?.at);
  const beforeMs = beforeIso ? new Date(beforeIso).getTime() : null;
  const offset = Math.max(0, options?.offset ?? 0);
  const limit = options?.limit ?? 20;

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

  const blogItems = beforeMs
    ? allBlogItems.filter((b) => new Date(b.occurredAt).getTime() < beforeMs)
    : allBlogItems;

  const supabase = getSupabasePublicClient();

  // 2. Query Supabase with indexed cursor jump, DB-side pagination & exact counts
  if (supabase) {
    try {
      const makeRangeBoundQuery = (ascending: boolean) => {
        let q = supabase
          .from('feed_items')
          .select('occurred_at')
          .order('occurred_at', { ascending })
          .limit(1);
        if (activeCategory !== 'all' && activeCategory !== 'writing') {
          q = q.eq('category', activeCategory);
        }
        return q.maybeSingle<{ occurred_at: string }>();
      };

      const [metricRes, earliestRes, latestRes, ...countResults] =
        await Promise.all([
          supabase
            .from('daily_metrics')
            .select(
              'date, sleep_secs, resting_hr, hrv, ctl, atl, readiness, metadata',
            )
            .order('date', { ascending: false })
            .limit(1)
            .maybeSingle<DailyMetric>(),
          makeRangeBoundQuery(true),
          makeRangeBoundQuery(false),
          ...DB_CATEGORIES.map((cat) =>
            supabase
              .from('feed_items')
              .select('id', { count: 'exact', head: true })
              .eq('category', cat),
          ),
        ]);

      const categoryCounts: Record<FeedCategory | 'all', number> = {
        all: allBlogItems.length,
        writing: allBlogItems.length,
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
      categoryCounts.all = allBlogItems.length + dbTotal;

      if (dbTotal > 0) {
        const latestMetric = metricRes.data ?? null;

        // Determine timeline range for the current view (category-aware!)
        let minIso = earliestRes.data?.occurred_at ?? null;
        let maxIso = latestRes.data?.occurred_at ?? null;
        if (activeCategory === 'all' || activeCategory === 'writing') {
          for (const b of allBlogItems) {
            if (!minIso || b.occurredAt < minIso) minIso = b.occurredAt;
            if (!maxIso || b.occurredAt > maxIso) maxIso = b.occurredAt;
          }
        }
        const timelineRange = buildTimelineRange(minIso, maxIso);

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
            timelineRange,
            categoryCounts,
            latestMetric,
            usingMockData: false,
          };
        }

        if (activeCategory !== 'all') {
          let query = supabase
            .from('feed_items')
            .select(SELECT_COLUMNS, { count: 'exact' })
            .eq('category', activeCategory);

          if (beforeIso) {
            query = query.lt('occurred_at', beforeIso);
          }

          if (sort === 'top') {
            query = query
              .order('rating', { ascending: false, nullsFirst: false })
              .order('occurred_at', { ascending: false });
          } else {
            query = query.order('occurred_at', { ascending: false });
          }

          const { data: rows, count, error } = await query.range(
            offset,
            offset + limit - 1,
          );

          if (!error && rows) {
            const mapped = (rows as DbFeedItem[]).map(mapDbRowToUnified);
            const nextOffset = offset + mapped.length;
            const totalMatched = count ?? categoryCounts[activeCategory];
            const remaining = Math.max(0, totalMatched - nextOffset);
            return {
              items: mapped,
              totalCount: totalMatched,
              nextOffset,
              hasMore: remaining > 0,
              remainingCount: remaining,
              timelineRange,
              categoryCounts,
              latestMetric,
              usingMockData: false,
            };
          }
        } else {
          // Unified 'All' stream starting from `beforeIso` (or latest) with collapsed music sessions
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

            if (beforeIso) {
              chunkQuery = chunkQuery.lt('occurred_at', beforeIso);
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
            : Math.max(1, dbTotal - dbCursor);

          return {
            items: pageItems,
            totalCount: categoryCounts.all,
            nextOffset,
            hasMore,
            remainingCount,
            timelineRange,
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
  const allMerged = [...allBlogItems, ...MOCK_FEED_ITEMS].sort(
    (a, b) =>
      new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime(),
  );
  const timelineRange =
    allMerged.length > 0
      ? buildTimelineRange(
          allMerged[allMerged.length - 1].occurredAt,
          allMerged[0].occurredAt,
        )
      : null;

  const merged = beforeMs
    ? allMerged.filter((i) => new Date(i.occurredAt).getTime() < beforeMs)
    : allMerged;

  const categoryCounts: Record<FeedCategory | 'all', number> = {
    all: allMerged.length,
    writing: 0,
    fitness: 0,
    movies: 0,
    music: 0,
    social: 0,
    food: 0,
    books: 0,
  };

  for (const item of allMerged) {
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
    timelineRange,
    categoryCounts,
    latestMetric: MOCK_DAILY_METRIC,
    usingMockData: true,
  };
}

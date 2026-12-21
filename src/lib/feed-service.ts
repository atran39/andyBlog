import { MOCK_DAILY_METRIC, MOCK_FEED_ITEMS } from './mock-data';
import { estimateReadTimeMinutes, getPublishedPosts } from './posts-service';
import { getSupabasePublicClient } from './supabase';
import type {
  DailyMetric,
  DbFeedItem,
  FeedCategory,
  UnifiedFeedItem,
} from './types';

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

export interface TimelineBucket {
  token: string; // YYYY-MM
  label: string; // e.g., "Nov 2024"
  year: number;
  month: number;
  count: number;
}

export interface UnifiedFeedResult {
  items: UnifiedFeedItem[];
  totalCount: number;
  nextOffset: number;
  hasMore: boolean;
  hasNewer: boolean;
  newestItemIso: string | null;
  remainingCount: number;
  timelineBuckets: TimelineBucket[];
  categoryCounts: Record<FeedCategory | 'all', number>;
  likedMoviesCount?: number;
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

function formatMonthLabel(year: number, month: number): string {
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(year, month - 1, 15)));
}

function getPacificNextDayMidnightIso(
  year: number,
  month: number,
  day: number,
): string {
  // Next calendar date in UTC, then determine Pacific offset (PST = -8h, PDT = -7h) at that wall date
  const nextUtc = new Date(Date.UTC(year, month - 1, day + 1, 12, 0, 0));
  const tzPart = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    timeZoneName: 'shortOffset',
  })
    .formatToParts(nextUtc)
    .find((p) => p.type === 'timeZoneName')?.value;
  const offsetMatch = tzPart?.match(/GMT([+-])(\d+)/);
  const offsetHours = offsetMatch
    ? (offsetMatch[1] === '-' ? -1 : 1) * Number(offsetMatch[2])
    : -8;
  // Local midnight 00:00 in GMT-8 is 08:00 UTC; in GMT-7 is 07:00 UTC
  return new Date(
    Date.UTC(year, month - 1, day + 1, -offsetHours, 0, 0),
  ).toISOString();
}

export function parseTimelineJump(at?: string | null): {
  token: string | null;
  beforeIso: string | null;
  label: string | null;
} {
  if (!at) return { token: null, beforeIso: null, label: null };
  const trimmed = at.trim();

  const ymd = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (ymd) {
    const year = Number(ymd[1]);
    const month = Number(ymd[2]);
    const day = Number(ymd[3]);
    if (
      year >= 1990 &&
      year <= 2100 &&
      month >= 1 &&
      month <= 12 &&
      day >= 1 &&
      day <= 31
    ) {
      const check = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
      if (
        check.getUTCFullYear() === year &&
        check.getUTCMonth() === month - 1 &&
        check.getUTCDate() === day
      ) {
        const token = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        const label = new Intl.DateTimeFormat('en-US', {
          month: 'short',
          day: 'numeric',
          year: 'numeric',
          timeZone: 'UTC',
        }).format(check);
        return {
          token,
          beforeIso: getPacificNextDayMidnightIso(year, month, day),
          label,
        };
      }
    }
  }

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

function mergeTimelineBuckets(
  dbRows: Array<{ ym: string; entry_count: number }>,
  blogItems: UnifiedFeedItem[],
  includeBlogs: boolean,
): TimelineBucket[] {
  const counts = new Map<string, number>();

  for (const r of dbRows) {
    if (!r.ym) continue;
    counts.set(r.ym, (counts.get(r.ym) ?? 0) + Number(r.entry_count ?? 0));
  }

  if (includeBlogs) {
    for (const b of blogItems) {
      const d = new Date(b.occurredAt);
      if (Number.isNaN(d.getTime())) continue;
      const ym = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      counts.set(ym, (counts.get(ym) ?? 0) + 1);
    }
  }

  return [...counts.entries()]
    .filter(([, count]) => count > 0)
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([token, count]) => {
      const [yStr, mStr] = token.split('-');
      const year = Number(yStr);
      const month = Number(mStr);
      return {
        token,
        label: formatMonthLabel(year, month),
        year,
        month,
        count,
      };
    });
}

export async function getUnifiedFeed(options?: {
  category?: FeedCategory | 'all';
  sort?: 'recent' | 'top';
  likedOnly?: boolean;
  at?: string | null;
  after?: string | null;
  offset?: number;
  limit?: number;
}): Promise<UnifiedFeedResult> {
  const activeCategory = options?.category ?? 'all';
  const sort = options?.sort ?? 'recent';
  const likedOnly = activeCategory === 'movies' && Boolean(options?.likedOnly);
  const { beforeIso } = parseTimelineJump(options?.at);
  const beforeMs = beforeIso ? new Date(beforeIso).getTime() : null;
  const afterDate = options?.after ? new Date(options.after) : null;
  const afterIso =
    afterDate && !Number.isNaN(afterDate.getTime())
      ? afterDate.toISOString()
      : null;
  const afterMs = afterIso ? new Date(afterIso).getTime() : null;
  const offset = Math.max(0, options?.offset ?? 0);
  const limit = options?.limit ?? 20;

  // 1. Load published posts (Supabase `public.posts`, with local MDX fallback)
  const posts = await getPublishedPosts();
  const allBlogItems: UnifiedFeedItem[] = posts
    .map((post) => ({
      id: `blog-${post.slug}`,
      source: 'blog' as const,
      category: 'writing' as const,
      title: post.title,
      subtitle: post.tags.slice(0, 3).join(' · ') || null,
      occurredAt: post.publishedAt,
      url: `/blog/${post.slug}`,
      imageUrl: null,
      notes: post.description || null,
      metadata: {
        slug: post.slug,
        tags: post.tags,
        readTimeMinutes: estimateReadTimeMinutes(post.body),
      },
    }))
    .sort(
      (a, b) =>
        new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime(),
    );

  const supabase = getSupabasePublicClient();

  if (supabase) {
    try {
      const rpcCategory =
        activeCategory === 'all' || activeCategory === 'writing'
          ? null
          : activeCategory;

      const [metricRes, bucketsRes, likedMoviesRes, ...countResults] =
        await Promise.all([
          supabase
            .from('daily_metrics')
            .select(
              'date, sleep_secs, resting_hr, hrv, ctl, atl, readiness, metadata',
            )
            .order('date', { ascending: false })
            .limit(1)
            .maybeSingle<DailyMetric>(),
          activeCategory === 'writing'
            ? Promise.resolve({ data: [] as Array<{ ym: string; entry_count: number }> })
            : supabase.rpc('get_timeline_months', { p_category: rpcCategory }),
          activeCategory === 'movies'
            ? supabase
                .from('feed_items')
                .select('id', { count: 'exact', head: true })
                .eq('category', 'movies')
                .eq('metadata->>liked', 'true')
            : Promise.resolve({ count: 0 }),
          ...DB_CATEGORIES.map((cat) =>
            supabase
              .from('feed_items')
              .select('id', { count: 'exact', head: true })
              .eq('category', cat),
          ),
        ]);

      const likedMoviesCount =
        activeCategory === 'movies' ? (likedMoviesRes.count ?? 0) : undefined;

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
        const timelineBuckets = mergeTimelineBuckets(
          (bucketsRes.data as Array<{ ym: string; entry_count: number }>) ?? [],
          allBlogItems,
          activeCategory === 'all' || activeCategory === 'writing',
        );

        const checkHasNewer = async (newestIso: string | null): Promise<boolean> => {
          if (!newestIso) return false;
          const newestMs = new Date(newestIso).getTime();
          if (
            (activeCategory === 'all' || activeCategory === 'writing') &&
            allBlogItems.some((b) => new Date(b.occurredAt).getTime() > newestMs)
          ) {
            return true;
          }
          if (activeCategory === 'writing') return false;
          let q = supabase
            .from('feed_items')
            .select('id', { count: 'exact', head: true })
            .gt('occurred_at', newestIso);
          if (activeCategory !== 'all') q = q.eq('category', activeCategory);
          if (likedOnly) q = q.eq('metadata->>liked', 'true');
          const { count } = await q;
          return (count ?? 0) > 0;
        };

        // --- Mode A: Bi-directional "Load newer entries ↑" (`after` ISO cursor) ---
        if (afterIso && afterMs !== null) {
          if (activeCategory === 'writing') {
            const newerBlogs = allBlogItems
              .filter((b) => new Date(b.occurredAt).getTime() > afterMs)
              .sort(
                (a, b) =>
                  new Date(a.occurredAt).getTime() -
                  new Date(b.occurredAt).getTime(),
              );
            const taken = newerBlogs.slice(0, limit).reverse();
            const hasNewer = newerBlogs.length > taken.length;
            return {
              items: taken,
              totalCount: allBlogItems.length,
              nextOffset: 0,
              hasMore: false,
              hasNewer,
              newestItemIso: taken[0]?.occurredAt ?? afterIso,
              remainingCount: 0,
              timelineBuckets,
              categoryCounts,
              latestMetric,
              usingMockData: false,
            };
          }

          if (activeCategory !== 'all') {
            let upQuery = supabase
              .from('feed_items')
              .select(SELECT_COLUMNS)
              .eq('category', activeCategory)
              .gt('occurred_at', afterIso);
            if (likedOnly) {
              upQuery = upQuery.eq('metadata->>liked', 'true');
            }
            const { data: rows } = await upQuery
              .order('occurred_at', { ascending: true })
              .limit(limit + 1);

            const list = ((rows as DbFeedItem[]) ?? []).map(mapDbRowToUnified);
            const hasNewer = list.length > limit;
            const page = list.slice(0, limit).reverse();
            return {
              items: page,
              totalCount: likedOnly
                ? (likedMoviesCount ?? categoryCounts[activeCategory])
                : categoryCounts[activeCategory],
              nextOffset: 0,
              hasMore: false,
              hasNewer,
              newestItemIso: page[0]?.occurredAt ?? afterIso,
              remainingCount: 0,
              timelineBuckets,
              categoryCounts,
              likedMoviesCount,
              latestMetric,
              usingMockData: false,
            };
          }

          // 'All' stream upward fetch (ASC from `afterIso`, then reverse & collapse music)
          const { data: rows } = await supabase
            .from('feed_items')
            .select(SELECT_COLUMNS)
            .gt('occurred_at', afterIso)
            .order('occurred_at', { ascending: true })
            .limit(180);

          const ascDb = ((rows as DbFeedItem[]) ?? []).map(mapDbRowToUnified);
          const dbExhaustedUpward = ascDb.length < 180;
          const newestFetchedMs =
            ascDb.length > 0
              ? new Date(ascDb[ascDb.length - 1].occurredAt).getTime()
              : Infinity;

          const relevantBlogs = allBlogItems.filter((b) => {
            const t = new Date(b.occurredAt).getTime();
            return t > afterMs && (dbExhaustedUpward || t <= newestFetchedMs);
          });

          const mergedDesc = [...relevantBlogs, ...ascDb].sort(
            (a, b) =>
              new Date(b.occurredAt).getTime() -
              new Date(a.occurredAt).getTime(),
          );
          const collapsedDesc = collapseConsecutiveMusic(mergedDesc);
          // Take the `limit` entries closest to `afterIso` (i.e. tail of desc array)
          const page = collapsedDesc.slice(Math.max(0, collapsedDesc.length - limit));
          const hasNewer = !dbExhaustedUpward || collapsedDesc.length > limit;

          return {
            items: page,
            totalCount: categoryCounts.all,
            nextOffset: 0,
            hasMore: false,
            hasNewer,
            newestItemIso: page[0]?.occurredAt ?? afterIso,
            remainingCount: 0,
            timelineBuckets,
            categoryCounts,
            latestMetric,
            usingMockData: false,
          };
        }

        // --- Mode B: Standard / Timeline-jump downward fetch ---
        const blogItems = beforeMs
          ? allBlogItems.filter((b) => new Date(b.occurredAt).getTime() < beforeMs)
          : allBlogItems;

        if (activeCategory === 'writing') {
          const slice = blogItems.slice(offset, offset + limit);
          const nextOffset = offset + slice.length;
          const remaining = Math.max(0, blogItems.length - nextOffset);
          const newestItemIso = slice[0]?.occurredAt ?? null;
          return {
            items: slice,
            totalCount: blogItems.length,
            nextOffset,
            hasMore: remaining > 0,
            hasNewer: Boolean(beforeIso) && (await checkHasNewer(newestItemIso)),
            newestItemIso,
            remainingCount: remaining,
            timelineBuckets,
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

          if (likedOnly) {
            query = query.eq('metadata->>liked', 'true');
          }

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
            const newestItemIso = mapped[0]?.occurredAt ?? null;
            return {
              items: mapped,
              totalCount: totalMatched,
              nextOffset,
              hasMore: remaining > 0,
              hasNewer:
                offset === 0 &&
                Boolean(beforeIso) &&
                (await checkHasNewer(newestItemIso)),
              newestItemIso,
              remainingCount: remaining,
              timelineBuckets,
              categoryCounts,
              likedMoviesCount,
              latestMetric,
              usingMockData: false,
            };
          }
        } else {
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
          const newestItemIso = pageItems[0]?.occurredAt ?? null;

          return {
            items: pageItems,
            totalCount: categoryCounts.all,
            nextOffset,
            hasMore,
            hasNewer:
              offset === 0 &&
              Boolean(beforeIso) &&
              (await checkHasNewer(newestItemIso)),
            newestItemIso,
            remainingCount,
            timelineBuckets,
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

  // 3. Graceful preview fallback
  const allMerged = [...allBlogItems, ...MOCK_FEED_ITEMS].sort(
    (a, b) =>
      new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime(),
  );
  const timelineBuckets = mergeTimelineBuckets([], allMerged, true);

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
    hasNewer: Boolean(beforeIso),
    newestItemIso: slice[0]?.occurredAt ?? null,
    remainingCount,
    timelineBuckets,
    categoryCounts,
    latestMetric: MOCK_DAILY_METRIC,
    usingMockData: true,
  };
}

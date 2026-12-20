import { getSupabaseAdminClient } from '../supabase';
import type {
  DailyMetric,
  DbFeedItem,
  FeedItemMetadata,
  SyncConnectorResult,
} from '../types';
import { fetchBlueskyItems } from './bluesky';
import { fetchHardcoverBooks } from './hardcover';
import { fetchIntervalsData } from './intervals';
import { fetchListenBrainzMusicBlocks } from './listenbrainz';
import { fetchLetterboxdItems } from './letterboxd';
import { fetchXItems } from './x';

export async function runFullSync(): Promise<{
  ok: boolean;
  results: SyncConnectorResult[];
  syncedAt: string;
}> {
  const supabase = getSupabaseAdminClient();
  if (!supabase) {
    return {
      ok: false,
      syncedAt: new Date().toISOString(),
      results: [
        {
          source: 'supabase',
          status: 'error',
          count: 0,
          message:
            'Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY environment variables.',
        },
      ],
    };
  }

  const results: SyncConnectorResult[] = [];
  const allItems: DbFeedItem[] = [];
  let wellnessRows: DailyMetric[] = [];

  // 1. ListenBrainz (Album / Artist Music Blocks — free, zero API key)
  try {
    const items = await fetchListenBrainzMusicBlocks();
    allItems.push(...items);
    results.push({
      source: 'listenbrainz',
      status: items.length > 0 ? 'ok' : 'skipped',
      count: items.length,
      message:
        items.length === 0
          ? 'LISTENBRAINZ_USERNAME not set or no recent music blocks'
          : undefined,
    });
  } catch (err) {
    results.push({
      source: 'listenbrainz',
      status: 'error',
      count: 0,
      message: err instanceof Error ? err.message : String(err),
    });
  }

  // 2. Letterboxd RSS (deduplicates cleanly against any earlier archive imports)
  try {
    const items = await fetchLetterboxdItems();
    if (items.length > 0) {
      const oldestMs = Math.min(
        ...items.map((i) => new Date(i.occurred_at).getTime()),
      );
      const windowStart = new Date(
        oldestMs - 4 * 24 * 60 * 60 * 1000,
      ).toISOString();

      const { data: recentLb } = await supabase
        .from('feed_items')
        .select('id, external_id, title, rating, notes, metadata, occurred_at')
        .eq('source', 'letterboxd')
        .gte('occurred_at', windowStart);

      const normTitle = (s: string) =>
        s
          .toLowerCase()
          .normalize('NFKD')
          .replace(/[\u0300-\u036f]/g, '')
          .replace(/[^a-z0-9]+/g, ' ')
          .trim();

      const archiveIdsToRemove: number[] = [];

      for (const item of items) {
        const tNorm = normTitle(item.title);
        const itemDate =
          item.metadata.watchedDate || item.occurred_at.slice(0, 10);
        const itemMs = new Date(`${itemDate}T12:00:00Z`).getTime();

        for (const existing of recentLb ?? []) {
          const exId = String(existing.external_id ?? '');
          if (exId === item.external_id) {
            // Preserve liked/tags set by archive importer on existing RSS row
            const exMeta = (existing.metadata as FeedItemMetadata) ?? {};
            if (exMeta.liked && !item.metadata.liked) {
              item.metadata.liked = true;
            }
            continue;
          }
          // Only replace archive-imported rows (not separate RSS rewatch entries)
          const isArchiveRow =
            exId.startsWith('https://boxd.it/') ||
            exId.startsWith('letterboxd-diary:') ||
            exId.startsWith('letterboxd-csv:');
          if (!isArchiveRow) continue;

          if (normTitle(String(existing.title ?? '')) !== tNorm) continue;
          const exMeta = (existing.metadata as FeedItemMetadata) ?? {};
          const exDate =
            exMeta.watchedDate || String(existing.occurred_at).slice(0, 10);
          const exMs = new Date(`${exDate}T12:00:00Z`).getTime();
          if (Math.abs(itemMs - exMs) <= 3 * 24 * 60 * 60 * 1000) {
            // Carry over any liked flag or review from archive row before removing duplicate
            if (exMeta.liked) item.metadata.liked = true;
            if (!item.notes && existing.notes) {
              item.notes = String(existing.notes);
            }
            if (item.rating === null && existing.rating !== null) {
              item.rating = Number(existing.rating);
            }
            archiveIdsToRemove.push(Number(existing.id));
          }
        }
      }

      if (archiveIdsToRemove.length > 0) {
        await supabase
          .from('feed_items')
          .delete()
          .in('id', archiveIdsToRemove);
      }
    }

    allItems.push(...items);
    results.push({
      source: 'letterboxd',
      status: items.length > 0 ? 'ok' : 'skipped',
      count: items.length,
      message:
        items.length === 0
          ? 'LETTERBOXD_USERNAME not set or empty feed'
          : undefined,
    });
  } catch (err) {
    results.push({
      source: 'letterboxd',
      status: 'error',
      count: 0,
      message: err instanceof Error ? err.message : String(err),
    });
  }

  // 3. Intervals.icu (Garmin workouts + GPS routes + wellness)
  try {
    const { activities, wellness } = await fetchIntervalsData(30);
    wellnessRows = wellness;

    // Preserve any photos uploaded manually via /admin so re-syncing never wipes them
    if (activities.length > 0) {
      const extIds = activities.map((a) => a.external_id);
      const { data: existingRows } = await supabase
        .from('feed_items')
        .select('external_id, image_url, metadata')
        .eq('source', 'intervals')
        .in('external_id', extIds);

      const existingMap = new Map<
        string,
        { image_url: string | null; metadata: FeedItemMetadata }
      >();
      for (const row of existingRows ?? []) {
        existingMap.set(row.external_id as string, {
          image_url: (row.image_url as string | null) ?? null,
          metadata: (row.metadata as FeedItemMetadata) ?? {},
        });
      }

      // Also avoid duplicating workouts previously imported from a Strava archive
      const stravaIds = activities
        .map((a) => a.metadata.stravaId)
        .filter((id): id is string => Boolean(id));
      const existingStravaSet = new Set<string>();
      if (stravaIds.length > 0) {
        const { data: stravaRows } = await supabase
          .from('feed_items')
          .select('external_id')
          .eq('source', 'strava')
          .in('external_id', stravaIds);
        for (const r of stravaRows ?? []) {
          existingStravaSet.add(r.external_id as string);
        }
      }

      const dedupedActivities: DbFeedItem[] = [];
      for (const act of activities) {
        if (
          act.metadata.stravaId &&
          existingStravaSet.has(act.metadata.stravaId) &&
          !existingMap.has(act.external_id)
        ) {
          continue;
        }
        const prev = existingMap.get(act.external_id);
        const prevPhotos = prev?.metadata?.photos ?? [];
        if (prevPhotos.length > 0) {
          act.metadata.photos = prevPhotos;
          act.image_url = prev?.image_url ?? prevPhotos[0].url;
        }
        if (!act.metadata.weather && prev?.metadata?.weather) {
          act.metadata.weather = prev.metadata.weather;
        }
        dedupedActivities.push(act);
      }

      allItems.push(...dedupedActivities);
    }

    results.push({
      source: 'intervals',
      status: activities.length > 0 || wellness.length > 0 ? 'ok' : 'skipped',
      count: activities.length,
      message:
        activities.length === 0 && wellness.length === 0
          ? 'INTERVALS_API_KEY not set'
          : `${wellness.length} wellness days synced`,
    });
  } catch (err) {
    results.push({
      source: 'intervals',
      status: 'error',
      count: 0,
      message: err instanceof Error ? err.message : String(err),
    });
  }

  // 4. Bluesky (Free public API)
  try {
    const items = await fetchBlueskyItems(20);
    allItems.push(...items);
    results.push({
      source: 'bluesky',
      status: items.length > 0 ? 'ok' : 'skipped',
      count: items.length,
      message: items.length === 0 ? 'BLUESKY_HANDLE not set' : undefined,
    });
  } catch (err) {
    results.push({
      source: 'bluesky',
      status: 'error',
      count: 0,
      message: err instanceof Error ? err.message : String(err),
    });
  }

  // 5. Hardcover (Free GraphQL API for books)
  try {
    const items = await fetchHardcoverBooks();
    allItems.push(...items);
    results.push({
      source: 'hardcover',
      status: items.length > 0 ? 'ok' : 'skipped',
      count: items.length,
      message:
        items.length === 0
          ? 'HARDCOVER_API_TOKEN not set or no read/currently-reading books'
          : undefined,
    });
  } catch (err) {
    results.push({
      source: 'hardcover',
      status: 'error',
      count: 0,
      message: err instanceof Error ? err.message : String(err),
    });
  }

  // 6. X / Twitter (Optional pay-per-use API v2 with since_id)
  try {
    const items = await fetchXItems(supabase);
    allItems.push(...items);
    results.push({
      source: 'x',
      status: items.length > 0 ? 'ok' : 'skipped',
      count: items.length,
      message:
        items.length === 0
          ? 'X_BEARER_TOKEN not set or no new posts since last sync'
          : undefined,
    });
  } catch (err) {
    results.push({
      source: 'x',
      status: 'error',
      count: 0,
      message: err instanceof Error ? err.message : String(err),
    });
  }

  // Batch upsert normalized feed items
  if (allItems.length > 0) {
    const { error } = await supabase
      .from('feed_items')
      .upsert(allItems, { onConflict: 'source,external_id' });

    if (error) {
      results.push({
        source: 'supabase-feed-upsert',
        status: 'error',
        count: 0,
        message: error.message,
      });
    }
  }

  // Batch upsert daily wellness metrics
  if (wellnessRows.length > 0) {
    const { error } = await supabase
      .from('daily_metrics')
      .upsert(wellnessRows, { onConflict: 'date' });

    if (error) {
      results.push({
        source: 'supabase-wellness-upsert',
        status: 'error',
        count: 0,
        message: error.message,
      });
    }
  }

  const hasErrors = results.some((r) => r.status === 'error');
  return {
    ok: !hasErrors,
    results,
    syncedAt: new Date().toISOString(),
  };
}

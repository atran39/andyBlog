#!/usr/bin/env node
/**
 * All-time historical backfill script for andyBlog.
 * Runs locally using .env and upserts straight into your live Supabase database.
 *
 * Usage:
 *   npm run backfill
 *   npm run backfill -- --sources=intervals,hardcover
 *   npm run backfill -- --sources=intervals --oldest=2023-01-01
 *   npm run backfill -- --letterboxd-csv="C:\path\to\diary.csv"
 */

import { readFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import { XMLParser } from 'fast-xml-parser';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const args = Object.fromEntries(
  process.argv.slice(2).map((arg) => {
    const [k, ...rest] = arg.replace(/^--/, '').split('=');
    return [k, rest.length ? rest.join('=') : 'true'];
  }),
);

const requestedSources = new Set(
  (args.sources || 'intervals,hardcover,listenbrainz,bluesky,letterboxd,weather')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
);

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in .env');
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

function slugify(value) {
  return String(value)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '')
    .slice(0, 64);
}

async function upsertFeedItemsInBatches(items, batchSize = 50) {
  if (items.length === 0) return 0;
  // Deduplicate by (source, external_id) within the batch
  const deduped = new Map();
  for (const item of items) {
    deduped.set(`${item.source}::${item.external_id}`, item);
  }
  const unique = [...deduped.values()];

  for (let i = 0; i < unique.length; i += batchSize) {
    const slice = unique.slice(i, i + batchSize);
    const { error } = await supabase
      .from('feed_items')
      .upsert(slice, { onConflict: 'source,external_id' });
    if (error) {
      throw new Error(`Supabase feed_items upsert error: ${error.message}`);
    }
  }
  return unique.length;
}

async function upsertWellnessInBatches(rows, batchSize = 100) {
  if (rows.length === 0) return 0;
  const deduped = new Map();
  for (const r of rows) deduped.set(r.date, r);
  const unique = [...deduped.values()];

  for (let i = 0; i < unique.length; i += batchSize) {
    const slice = unique.slice(i, i + batchSize);
    const { error } = await supabase
      .from('daily_metrics')
      .upsert(slice, { onConflict: 'date' });
    if (error) {
      throw new Error(`Supabase daily_metrics upsert error: ${error.message}`);
    }
  }
  return unique.length;
}

// --- GPS Helpers (matches src/lib/geo.ts) ---
function haversineMeters(a, b) {
  const R = 6_371_000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b[0] - a[0]);
  const dLng = toRad(b[1] - a[1]);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

function trimPrivacyZones(points, trimMeters = 200) {
  if (points.length < 10 || trimMeters <= 0) return points;
  const start = points[0];
  const end = points[points.length - 1];
  let s = 0;
  while (s < points.length - 1 && haversineMeters(start, points[s]) < trimMeters) s++;
  let e = points.length - 1;
  while (e > s && haversineMeters(end, points[e]) < trimMeters) e--;
  const trimmed = points.slice(s, e + 1);
  return trimmed.length >= 6 ? trimmed : [];
}

function simplifyPath(points, maxPoints = 200) {
  if (points.length <= maxPoints) {
    return points.map(([lat, lng]) => [Number(lat.toFixed(5)), Number(lng.toFixed(5))]);
  }
  const out = [];
  const step = (points.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints; i++) {
    const [lat, lng] = points[Math.min(points.length - 1, Math.round(i * step))];
    out.push([Number(lat.toFixed(5)), Number(lng.toFixed(5))]);
  }
  return out;
}

// ============================================================================
// 1. INTERVALS.ICU (Garmin Workouts, 200-pt GPS Polylines & Wellness)
// ============================================================================
async function backfillIntervals() {
  const apiKey = process.env.INTERVALS_API_KEY?.trim();
  if (!apiKey) {
    console.log('[intervals] Skipped (INTERVALS_API_KEY not set)');
    return;
  }

  const athleteId = process.env.INTERVALS_ATHLETE_ID || '0';
  const trimMeters = Number(process.env.GPS_PRIVACY_TRIM_METERS ?? '200');
  const authHeader = `Basic ${Buffer.from(`API_KEY:${apiKey}`).toString('base64')}`;
  const earliestLimit = new Date(args.oldest || '2014-01-01T00:00:00Z');

  // Preserve any manually uploaded workout photos from /admin
  const { data: existingRows } = await supabase
    .from('feed_items')
    .select('external_id, image_url, metadata')
    .eq('source', 'intervals');

  const preservedPhotos = new Map();
  for (const row of existingRows ?? []) {
    if (row.metadata?.photos?.length) {
      preservedPhotos.set(row.external_id, {
        image_url: row.image_url,
        photos: row.metadata.photos,
      });
    }
  }

  let cursorEnd = new Date();
  let emptyWindows = 0;
  let totalActivities = 0;
  let totalGps = 0;
  let totalWellness = 0;

  console.log(`[intervals] Walking backward in 180-day windows (earliest: ${earliestLimit.toISOString().slice(0, 10)})...`);

  while (cursorEnd > earliestLimit && emptyWindows < 4) {
    const cursorStart = new Date(
      Math.max(earliestLimit.getTime(), cursorEnd.getTime() - 180 * 24 * 60 * 60 * 1000),
    );
    const oldest = cursorStart.toISOString().slice(0, 10);
    const newest = cursorEnd.toISOString().slice(0, 10);

    const [actRes, wellRes] = await Promise.all([
      fetch(
        `https://intervals.icu/api/v1/athlete/${encodeURIComponent(athleteId)}/activities?oldest=${oldest}&newest=${newest}`,
        { headers: { Authorization: authHeader }, signal: AbortSignal.timeout(20000) },
      ),
      fetch(
        `https://intervals.icu/api/v1/athlete/${encodeURIComponent(athleteId)}/wellness?oldest=${oldest}&newest=${newest}`,
        { headers: { Authorization: authHeader }, signal: AbortSignal.timeout(20000) },
      ),
    ]);

    if (!actRes.ok) {
      throw new Error(`Intervals activities HTTP ${actRes.status} for ${oldest}..${newest}`);
    }

    const rawActivities = await actRes.json();
    const valid = rawActivities
      .filter((a) => Boolean(a.id) && Boolean(a.start_date || a.start_date_local))
      .filter((a) => a.source !== 'STRAVA' || Boolean(a.name || a.distance));

    const rawWellness = wellRes.ok ? await wellRes.json() : [];
    const wellnessRows = rawWellness
      .filter((w) => w.id && (w.sleepSecs || w.restingHR || w.hrv || w.ctl || w.atl))
      .map((w) => ({
        date: w.id,
        sleep_secs: w.sleepSecs ?? null,
        resting_hr: w.restingHR ? Math.round(w.restingHR) : null,
        hrv: typeof w.hrv === 'number' ? Number(w.hrv.toFixed(1)) : null,
        ctl: typeof w.ctl === 'number' ? Number(w.ctl.toFixed(1)) : null,
        atl: typeof w.atl === 'number' ? Number(w.atl.toFixed(1)) : null,
        readiness:
          typeof w.readiness === 'number'
            ? w.readiness
            : typeof w.sleepScore === 'number'
              ? w.sleepScore
              : null,
        metadata: { sleepScore: w.sleepScore ?? null },
      }));

    if (valid.length === 0 && wellnessRows.length === 0) {
      emptyWindows++;
      cursorEnd = new Date(cursorStart.getTime() - 24 * 60 * 60 * 1000);
      continue;
    }

    emptyWindows = 0;
    const windowItems = [];

    for (const act of valid) {
      let polyline;
      if (act.distance && act.distance > 100) {
        try {
          const sRes = await fetch(
            `https://intervals.icu/api/v1/activity/${encodeURIComponent(act.id)}/streams.json?types=latlng`,
            { headers: { Authorization: authHeader }, signal: AbortSignal.timeout(10000) },
          );
          if (sRes.ok) {
            const streams = await sRes.json();
            const latlng = streams.find((s) => s.type === 'latlng');
            if (latlng?.data && latlng?.data2) {
              const pts = [];
              const len = Math.min(latlng.data.length, latlng.data2.length);
              for (let i = 0; i < len; i++) {
                const lat = latlng.data[i];
                const lng = latlng.data2[i];
                if (typeof lat === 'number' && typeof lng === 'number' && Number.isFinite(lat) && Number.isFinite(lng) && (lat !== 0 || lng !== 0)) {
                  pts.push([lat, lng]);
                }
              }
              const trimmed = trimPrivacyZones(pts, trimMeters);
              if (trimmed.length >= 4) {
                polyline = simplifyPath(trimmed, 200);
                totalGps++;
              }
            }
          }
          await sleep(80); // polite pacing
        } catch {
          // continue without GPS if a stream times out
        }
      }

      const prev = preservedPhotos.get(act.id);
      const sportType = act.type || 'Workout';
      const stravaId = act.strava_id ? String(act.strava_id) : null;
      const occurredAt = act.start_date
        ? new Date(act.start_date).toISOString()
        : new Date(act.start_date_local).toISOString();

      windowItems.push({
        source: 'intervals',
        external_id: act.id,
        category: 'fitness',
        title: act.name?.trim() || `${sportType} Session`,
        subtitle: sportType,
        rating: null,
        occurred_at: occurredAt,
        url: stravaId
          ? `https://www.strava.com/activities/${stravaId}`
          : `https://intervals.icu/activities/${act.id}`,
        image_url: prev?.image_url ?? null,
        notes: act.description?.trim() || null,
        metadata: {
          sportType,
          distanceMeters: act.distance ?? undefined,
          movingTimeSecs: act.moving_time ?? act.elapsed_time ?? undefined,
          elevationGainMeters: act.total_elevation_gain ?? undefined,
          averageHr: act.average_heartrate ? Math.round(act.average_heartrate) : undefined,
          maxHr: act.max_heartrate ? Math.round(act.max_heartrate) : undefined,
          trainingLoad: act.icu_training_load ? Math.round(act.icu_training_load) : undefined,
          stravaId,
          polyline,
          ...(prev?.photos ? { photos: prev.photos } : {}),
        },
      });
    }

    const savedActs = await upsertFeedItemsInBatches(windowItems);
    const savedWell = await upsertWellnessInBatches(wellnessRows);
    totalActivities += savedActs;
    totalWellness += savedWell;
    console.log(`  [intervals] ${oldest} → ${newest}: ${savedActs} workouts, ${savedWell} wellness days`);

    cursorEnd = new Date(cursorStart.getTime() - 24 * 60 * 60 * 1000);
    await sleep(150);
  }

  console.log(`[intervals] Done! Total: ${totalActivities} workouts (${totalGps} with GPS), ${totalWellness} wellness days.`);
}

// ============================================================================
// 2. HARDCOVER (Full Book Library)
// ============================================================================
async function backfillHardcover() {
  const rawToken = process.env.HARDCOVER_API_TOKEN?.trim();
  if (!rawToken) {
    console.log('[hardcover] Skipped (HARDCOVER_API_TOKEN not set)');
    return;
  }

  const authHeader = /^bearer\s+/i.test(rawToken) ? rawToken : `Bearer ${rawToken}`;
  const query = `
    query BackfillBooks($limit: Int!, $offset: Int!) {
      me {
        user_books(
          where: { status_id: { _in: [2, 3] } }
          order_by: { updated_at: desc }
          limit: $limit
          offset: $offset
        ) {
          id status_id rating review_raw updated_at date_added
          book {
            id title slug pages
            image { url }
            contributions { author { name } }
          }
          user_book_reads(order_by: { finished_at: desc_nulls_first, started_at: desc }) {
            started_at finished_at
          }
        }
      }
    }
  `;

  const toIso = (raw) => {
    if (!raw) return null;
    const norm = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T12:00:00Z` : raw;
    const d = new Date(norm);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  };

  let offset = 0;
  const pageSize = 100;
  let total = 0;

  console.log('[hardcover] Fetching full library...');
  while (true) {
    const res = await fetch('https://api.hardcover.app/v1/graphql', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: authHeader,
        'User-Agent': 'andyBlog/1.0 (+backfill)',
      },
      body: JSON.stringify({ query, variables: { limit: pageSize, offset } }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`Hardcover HTTP ${res.status}`);
    const json = await res.json();
    if (json.errors?.length) throw new Error(json.errors[0].message);

    const me = Array.isArray(json.data?.me) ? json.data.me[0] : json.data?.me;
    const books = me?.user_books ?? [];
    if (books.length === 0) break;

    const items = books
      .filter((e) => Boolean(e.book?.title))
      .map((entry) => {
        const book = entry.book;
        const authors = [
          ...new Set(
            (book.contributions ?? [])
              .map((c) => c.author?.name?.trim())
              .filter(Boolean),
          ),
        ].slice(0, 3);
        const shelf = entry.status_id === 2 ? 'currently-reading' : 'read';
        const latestRead = entry.user_book_reads?.[0];
        const occurredAt =
          (shelf === 'read' ? toIso(latestRead?.finished_at) : null) ??
          toIso(latestRead?.started_at) ??
          toIso(entry.date_added) ??
          toIso(entry.updated_at) ??
          new Date().toISOString();

        return {
          source: 'hardcover',
          external_id: `hardcover:${entry.id}`,
          category: 'books',
          title: book.title.trim(),
          subtitle: authors.join(', ') || null,
          rating: typeof entry.rating === 'number' && entry.rating > 0 ? entry.rating : null,
          occurred_at: occurredAt,
          url: book.slug ? `https://hardcover.app/books/${encodeURIComponent(book.slug)}` : 'https://hardcover.app',
          image_url: book.image?.url ?? null,
          notes: entry.review_raw?.trim() || null,
          metadata: {
            shelf,
            pages: book.pages ?? undefined,
            startedAt: latestRead?.started_at ?? undefined,
            finishedAt: latestRead?.finished_at ?? undefined,
          },
        };
      });

    total += await upsertFeedItemsInBatches(items);
    console.log(`  [hardcover] Page offset=${offset}: ${items.length} books`);
    if (books.length < pageSize) break;
    offset += pageSize;
    await sleep(200);
  }

  console.log(`[hardcover] Done! Total: ${total} books.`);
}

// ============================================================================
// 3. BLUESKY (Full Post History)
// ============================================================================
async function backfillBluesky() {
  let handle = process.env.BLUESKY_HANDLE?.replace(/^@/, '').trim();
  if (!handle) {
    console.log('[bluesky] Skipped (BLUESKY_HANDLE not set)');
    return;
  }
  if (!handle.includes('.') && !handle.startsWith('did:')) {
    handle = `${handle}.bsky.social`;
  }

  let cursor;
  let total = 0;
  let page = 0;

  console.log(`[bluesky] Fetching full post history for @${handle}...`);
  while (page < 50) {
    page++;
    const params = new URLSearchParams({
      actor: handle,
      filter: 'posts_no_replies',
      limit: '100',
    });
    if (cursor) params.set('cursor', cursor);

    const res = await fetch(
      `https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?${params.toString()}`,
      { signal: AbortSignal.timeout(15000) },
    );
    if (!res.ok) throw new Error(`Bluesky HTTP ${res.status}`);
    const data = await res.json();
    const feed = data.feed ?? [];
    if (feed.length === 0) break;

    const items = [];
    for (const entry of feed) {
      if (entry.reason?.$type?.includes('reasonRepost')) continue;
      const { post } = entry;
      const text = post.record?.text?.trim() ?? '';
      const embedImages = post.embed?.images ?? post.embed?.media?.images ?? [];
      const external = post.embed?.external ?? post.embed?.media?.external;
      if (!text && embedImages.length === 0 && !external) continue;

      const images = embedImages
        .map((img) => ({ url: img.fullsize ?? img.thumb ?? '', alt: img.alt ?? '' }))
        .filter((img) => Boolean(img.url));
      const rkey = post.uri.split('/').pop();

      items.push({
        source: 'bluesky',
        external_id: post.uri,
        category: 'social',
        title: post.author.displayName || `@${post.author.handle}`,
        subtitle: `@${post.author.handle}`,
        rating: null,
        occurred_at: post.record.createdAt
          ? new Date(post.record.createdAt).toISOString()
          : new Date().toISOString(),
        url: `https://bsky.app/profile/${encodeURIComponent(post.author.handle)}/post/${encodeURIComponent(rkey)}`,
        image_url: images[0]?.url ?? external?.thumb ?? null,
        notes: text || external?.title || null,
        metadata: {
          handle: `@${post.author.handle}`,
          authorName: post.author.displayName || post.author.handle,
          avatarUrl: post.author.avatar,
          images: images.length > 0 ? images : undefined,
          linkCard: external?.uri
            ? {
                url: external.uri,
                title: external.title,
                description: external.description,
                thumb: external.thumb,
              }
            : undefined,
          likeCount: post.likeCount ?? 0,
          repostCount: post.repostCount ?? 0,
          replyCount: post.replyCount ?? 0,
        },
      });
    }

    total += await upsertFeedItemsInBatches(items);
    console.log(`  [bluesky] Page ${page}: ${items.length} original posts`);
    if (!data.cursor) break;
    cursor = data.cursor;
    await sleep(150);
  }

  console.log(`[bluesky] Done! Total: ${total} posts.`);
}

// ============================================================================
// 4. LISTENBRAINZ (All-Time Music Blocks via max_ts Pagination)
// ============================================================================
async function backfillListenBrainz() {
  const username = process.env.LISTENBRAINZ_USERNAME?.trim();
  if (!username) {
    console.log('[listenbrainz] Skipped (LISTENBRAINZ_USERNAME not set)');
    return;
  }

  const minTracks = Math.max(1, Number(process.env.LISTENBRAINZ_MIN_TRACKS ?? '2'));
  const encodedUser = encodeURIComponent(username);
  const profileUrl = `https://listenbrainz.org/user/${encodedUser}/`;

  const allListens = [];
  let maxTs;
  let page = 0;
  const maxPages = Number(args['lb-pages'] || '200'); // up to 20,000 listens

  console.log(`[listenbrainz] Paginating listening history for ${username} (up to ${maxPages * 100} listens)...`);
  while (page < maxPages) {
    page++;
    const params = new URLSearchParams({ count: '100' });
    if (maxTs) params.set('max_ts', String(maxTs));

    let data = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetch(
          `https://api.listenbrainz.org/1/user/${encodedUser}/listens?${params.toString()}`,
          {
            headers: {
              'User-Agent': 'andyBlog/1.0 (+backfill)',
              Accept: 'application/json',
            },
            signal: AbortSignal.timeout(20000),
          },
        );

        const remaining = Number(res.headers.get('x-ratelimit-remaining') ?? '10');
        const resetIn = Number(res.headers.get('x-ratelimit-reset-in') ?? '2');
        if (res.status === 429 || (Number.isFinite(remaining) && remaining <= 1)) {
          const waitMs = Math.min(10000, Math.max(1000, (resetIn + 1) * 1000));
          await sleep(waitMs);
          if (res.status === 429) continue;
        }

        const ct = res.headers.get('content-type') || '';
        if (!res.ok || !ct.includes('json')) {
          if (attempt < 3) {
            await sleep(1500 * attempt);
            continue;
          }
          console.warn(`  [listenbrainz] Page ${page} returned HTTP ${res.status} (${ct}), saving collected listens so far.`);
          break;
        }

        data = await res.json();
        break;
      } catch (err) {
        if (attempt < 3) {
          await sleep(1500 * attempt);
          continue;
        }
        console.warn(`  [listenbrainz] Page ${page} error (${err.message}), saving collected listens so far.`);
      }
    }

    if (!data) break;
    const listens = (data.payload?.listens ?? []).filter(
      (l) => Boolean(l.listened_at) && Boolean(l.track_metadata?.track_name),
    );
    if (listens.length === 0) break;

    allListens.push(...listens);
    const oldestInPage = Math.min(...listens.map((l) => l.listened_at));
    if (maxTs && oldestInPage >= maxTs) break;
    maxTs = oldestInPage;

    if (page % 5 === 0 || listens.length < 100) {
      const oldestDate = new Date(oldestInPage * 1000).toISOString().slice(0, 10);
      console.log(`  [listenbrainz] Fetched ${allListens.length} listens (back to ${oldestDate})`);
    }
    if (listens.length < 100) break;
    await sleep(450);
  }

  // Group into per-day, per-album / per-artist Music Blocks
  const byDayArtist = new Map();
  for (const l of allListens) {
    const uts = l.listened_at;
    const dayKey = new Date(uts * 1000).toISOString().slice(0, 10);
    const meta = l.track_metadata;
    const artist = (meta.artist_name ?? 'Unknown Artist').trim();
    const album = (meta.release_name ?? '').trim();
    const caaRelease =
      meta.mbid_mapping?.caa_release_mbid ??
      meta.mbid_mapping?.release_mbid ??
      meta.additional_info?.release_mbid;
    const fallbackArt = caaRelease
      ? `https://coverartarchive.org/release/${encodeURIComponent(caaRelease)}/front-500`
      : null;

    const key = `${dayKey}::${slugify(artist)}`;
    const list = byDayArtist.get(key) ?? [];
    list.push({ name: meta.track_name.trim(), artist, album, fallbackArt, uts, dayKey });
    byDayArtist.set(key, list);
  }

  const blocks = [];
  for (const [, artistListens] of byDayArtist) {
    const dayKey = artistListens[0].dayKey;
    const artistName = artistListens[0].artist;
    const byAlbum = new Map();
    for (const s of artistListens) {
      const albumKey = s.album ? slugify(s.album) : '__no_album__';
      const list = byAlbum.get(albumKey) ?? [];
      list.push(s);
      byAlbum.set(albumKey, list);
    }

    const loose = [];
    for (const [albumKey, albumListens] of byAlbum) {
      if (albumKey !== '__no_album__' && albumListens.length >= minTracks) {
        blocks.push({
          externalId: `listenbrainz:${dayKey}:${slugify(artistName)}:album:${albumKey}`,
          groupType: 'album',
          title: albumListens[0].album,
          subtitle: artistName,
          listens: albumListens,
          artist: artistName,
          albumForLookup: albumListens[0].album,
        });
      } else {
        loose.push(...albumListens);
      }
    }

    if (loose.length >= minTracks) {
      const uniqueAlbums = new Set(loose.map((s) => s.album).filter(Boolean));
      blocks.push({
        externalId: `listenbrainz:${dayKey}:${slugify(artistName)}:artist`,
        groupType: uniqueAlbums.size === 1 ? 'album' : 'artist',
        title: uniqueAlbums.size === 1 ? [...uniqueAlbums][0] : artistName,
        subtitle:
          uniqueAlbums.size === 1
            ? artistName
            : `${uniqueAlbums.size || 1} albums · ${loose.length} plays`,
        listens: loose,
        artist: artistName,
        albumForLookup: uniqueAlbums.size === 1 ? [...uniqueAlbums][0] : loose[0].album || loose[0].name,
      });
    }
  }

  blocks.sort(
    (a, b) =>
      Math.max(...b.listens.map((s) => s.uts)) - Math.max(...a.listens.map((s) => s.uts)),
  );

  // Enrich the newest 25 blocks via iTunes Search API (polite rate limit), older ones use Cover Art Archive
  const itunesCache = new Map();
  let itunesCount = 0;
  const items = [];

  for (const block of blocks) {
    const sorted = [...block.listens].sort((a, b) => a.uts - b.uts);
    const latestUts = sorted[sorted.length - 1].uts;
    let imageUrl = sorted.find((s) => s.fallbackArt)?.fallbackArt ?? null;
    let appleMusicUrl = null;

    const cacheKey = `${block.artist.toLowerCase()}::${block.albumForLookup.toLowerCase()}`;
    if (itunesCache.has(cacheKey)) {
      const hit = itunesCache.get(cacheKey);
      if (hit.artworkUrl) imageUrl = hit.artworkUrl;
      appleMusicUrl = hit.appleMusicUrl;
    } else if (itunesCount < 25) {
      itunesCount++;
      try {
        const term = encodeURIComponent(`${block.artist} ${block.albumForLookup}`.trim());
        const entity = block.groupType === 'album' ? 'album' : 'song';
        const r = await fetch(`https://itunes.apple.com/search?term=${term}&entity=${entity}&limit=1`, {
          signal: AbortSignal.timeout(4000),
        });
        if (r.ok) {
          const d = await r.json();
          const hit = d.results?.[0];
          const resObj = {
            artworkUrl: hit?.artworkUrl100 ? hit.artworkUrl100.replace('100x100bb', '600x600bb') : null,
            appleMusicUrl: hit?.collectionViewUrl ?? hit?.trackViewUrl ?? null,
          };
          itunesCache.set(cacheKey, resObj);
          if (resObj.artworkUrl) imageUrl = resObj.artworkUrl;
          appleMusicUrl = resObj.appleMusicUrl;
        }
        await sleep(180);
      } catch {
        // skip iTunes enrichment on timeout
      }
    }

    const seen = new Set();
    const tracks = [];
    for (const s of sorted) {
      const k = s.name.toLowerCase();
      if (!seen.has(k)) {
        seen.add(k);
        tracks.push({
          name: s.name,
          album: s.album || undefined,
          playedAt: new Date(s.uts * 1000).toISOString(),
        });
      }
    }

    items.push({
      source: 'listenbrainz',
      external_id: block.externalId,
      category: 'music',
      title: block.title,
      subtitle: block.subtitle,
      rating: null,
      occurred_at: new Date(latestUts * 1000).toISOString(),
      url: appleMusicUrl ?? profileUrl,
      image_url: imageUrl,
      notes: null,
      metadata: {
        groupType: block.groupType,
        playCount: block.listens.length,
        tracks: tracks.slice(0, 12),
        appleMusicUrl: appleMusicUrl ?? undefined,
      },
    });
  }

  const saved = await upsertFeedItemsInBatches(items);
  console.log(`[listenbrainz] Done! Grouped ${allListens.length} listens into ${saved} Music Blocks.`);
}

// ============================================================================
// 5. LETTERBOXD (RSS + Optional Full CSV Backfill)
// ============================================================================
async function backfillLetterboxd() {
  const csvPath = args['letterboxd-csv'];
  if (csvPath) {
    console.log(`[letterboxd] Importing Letterboxd CSV from ${csvPath}...`);
    const text = readFileSync(csvPath, 'utf8');
    const lines = text.split(/\r?\n/).filter(Boolean);
    const parseLine = (line) => {
      const cols = [];
      let cur = '';
      let q = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (q) {
          if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
          else if (ch === '"') q = false;
          else cur += ch;
        } else if (ch === '"') q = true;
        else if (ch === ',') { cols.push(cur); cur = ''; }
        else cur += ch;
      }
      cols.push(cur);
      return cols;
    };
    const headers = parseLine(lines[0]).map((h) => h.trim().toLowerCase());
    const idx = (name) => headers.indexOf(name);
    const items = [];
    for (const line of lines.slice(1)) {
      const c = parseLine(line);
      const name = c[idx('name')]?.trim();
      if (!name) continue;
      const year = Number(c[idx('year')] || 0) || undefined;
      const rating = Number(c[idx('rating')] || 0) || null;
      const uri = c[idx('letterboxd uri')]?.trim() || null;
      const watchedDate = c[idx('watched date')]?.trim() || c[idx('date')]?.trim();
      const rewatch = (c[idx('rewatch')] || '').toLowerCase() === 'yes';
      const review = idx('review') >= 0 ? c[idx('review')]?.trim() || null : null;
      const occurredAt = watchedDate ? new Date(`${watchedDate}T12:00:00Z`).toISOString() : new Date().toISOString();

      items.push({
        source: 'letterboxd',
        external_id: uri || `letterboxd-csv:${slugify(name)}:${watchedDate || year || 'na'}`,
        category: 'movies',
        title: name,
        subtitle: year ? String(year) : null,
        rating,
        occurred_at: occurredAt,
        url: uri,
        image_url: null,
        notes: review,
        metadata: { filmYear: year, rewatch, watchedDate },
      });
    }
    const saved = await upsertFeedItemsInBatches(items);
    console.log(`[letterboxd] Imported ${saved} films from CSV.`);
    return;
  }

  const username = process.env.LETTERBOXD_USERNAME?.trim();
  if (!username) {
    console.log('[letterboxd] Skipped (LETTERBOXD_USERNAME not set)');
    return;
  }

  const res = await fetch(`https://letterboxd.com/${encodeURIComponent(username)}/rss/`, {
    headers: { 'User-Agent': 'andyBlog/1.0 (+backfill)' },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`Letterboxd RSS HTTP ${res.status}`);
  const xml = await res.text();
  const parser = new XMLParser({ ignoreAttributes: false, trimValues: true });
  const parsed = parser.parse(xml);
  const raw = parsed.rss?.channel?.item;
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const items = [];

  for (const item of list) {
    const filmTitle = item['letterboxd:filmTitle'];
    if (!filmTitle) continue;
    const guid = typeof item.guid === 'string' ? item.guid : item.guid?.['#text'] ?? item.link;
    const html = item.description ?? '';
    const imgMatch = html.match(/<img[^>]+src="([^"]+)"/i);
    const plain = html
      .replace(/<p>\s*<img[^>]*>\s*<\/p>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n\n')
      .replace(/<[^>]+>/g, '')
      .trim();

    items.push({
      source: 'letterboxd',
      external_id: guid,
      category: 'movies',
      title: String(filmTitle),
      subtitle: item['letterboxd:filmYear'] ? String(item['letterboxd:filmYear']) : null,
      rating: item['letterboxd:memberRating'] ? Number(item['letterboxd:memberRating']) : null,
      occurred_at: item.pubDate ? new Date(item.pubDate).toISOString() : new Date().toISOString(),
      url: item.link ?? null,
      image_url: imgMatch?.[1] ?? null,
      notes: !plain || /^Watched on /i.test(plain) ? null : plain,
      metadata: {
        filmYear: item['letterboxd:filmYear'] ? Number(item['letterboxd:filmYear']) : undefined,
        rewatch: String(item['letterboxd:rewatch'] ?? '').toLowerCase() === 'yes',
        watchedDate: item['letterboxd:watchedDate'],
      },
    });
  }

  const saved = await upsertFeedItemsInBatches(items);
  console.log(`[letterboxd] Done! Synced ${saved} RSS entries. (For older films beyond RSS, pass --letterboxd-csv=path/to/diary.csv)`);
}

// ============================================================================
// 6. WORKOUT WEATHER BACKFILL (Open-Meteo — 100% Free, Zero API Key)
// ============================================================================
function wmoLabel(code) {
  if (code === 0) return 'Clear';
  if (code === 1 || code === 2) return 'Partly cloudy';
  if (code === 3) return 'Overcast';
  if (code === 45 || code === 48) return 'Fog';
  if (code >= 51 && code <= 57) return 'Drizzle';
  if (code >= 61 && code <= 67) return 'Rain';
  if (code >= 71 && code <= 77) return 'Snow';
  if (code >= 80 && code <= 82) return 'Showers';
  if (code >= 85 && code <= 86) return 'Snow showers';
  if (code >= 95) return 'Thunderstorm';
  return 'Mixed';
}

async function backfillWorkoutWeather() {
  console.log('[weather] Finding GPS workouts missing weather data...');
  const rows = [];
  const pageSize = 1000;
  let from = 0;
  while (true) {
    const { data, error } = await supabase
      .from('feed_items')
      .select('id, title, occurred_at, metadata')
      .eq('category', 'fitness')
      .order('occurred_at', { ascending: false })
      .range(from, from + pageSize - 1);

    if (error) throw new Error(`Supabase query failed: ${error.message}`);
    if (!data || data.length === 0) break;
    rows.push(...data);
    if (data.length < pageSize) break;
    from += pageSize;
  }

  const targets = rows.filter(
    (r) =>
      Array.isArray(r.metadata?.polyline) &&
      r.metadata.polyline.length > 0 &&
      !r.metadata?.weather,
  );

  if (targets.length === 0) {
    console.log('[weather] All GPS workouts already have weather data!');
    return;
  }

  console.log(`[weather] Fetching historical Open-Meteo weather for ${targets.length} workouts...`);
  let enriched = 0;
  let failed = 0;
  const dayCache = new Map();

  for (let i = 0; i < targets.length; i++) {
    const row = targets[i];
    const [lat, lng] = row.metadata.polyline[0];
    const dt = new Date(row.occurred_at);
    const dateStr = dt.toISOString().slice(0, 10);
    const hourIdx = dt.getUTCHours();
    const cacheKey = `${Number(lat).toFixed(2)},${Number(lng).toFixed(2)},${dateStr}`;

    try {
      let hourly = dayCache.get(cacheKey);
      if (!hourly) {
        const ageDays = (Date.now() - dt.getTime()) / (24 * 60 * 60 * 1000);
        const base =
          ageDays <= 5
            ? 'https://api.open-meteo.com/v1/forecast'
            : 'https://archive-api.open-meteo.com/v1/archive';

        const params = new URLSearchParams({
          latitude: Number(lat).toFixed(4),
          longitude: Number(lng).toFixed(4),
          start_date: dateStr,
          end_date: dateStr,
          hourly: 'temperature_2m,apparent_temperature,relative_humidity_2m,wind_speed_10m,weather_code',
          temperature_unit: 'fahrenheit',
          wind_speed_unit: 'mph',
          timezone: 'UTC',
        });

        let res = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          res = await fetch(`${base}?${params.toString()}`, {
            signal: AbortSignal.timeout(12000),
          });
          if (res.status === 429 || res.status >= 500) {
            await sleep(2500 * (attempt + 1));
            continue;
          }
          break;
        }
        if (!res || !res.ok) {
          failed++;
          continue;
        }
        const json = await res.json();
        hourly = json.hourly;
        if (hourly?.temperature_2m?.length) {
          dayCache.set(cacheKey, hourly);
        }
        await sleep(180);
      }

      if (!hourly?.temperature_2m?.length) {
        failed++;
        continue;
      }
      const idx = Math.min(Math.max(0, hourIdx), hourly.temperature_2m.length - 1);
      const temp = hourly.temperature_2m[idx];
      if (typeof temp !== 'number' || !Number.isFinite(temp)) {
        failed++;
        continue;
      }

      const weather = {
        tempF: Math.round(temp),
        feelsLikeF: typeof hourly.apparent_temperature?.[idx] === 'number' ? Math.round(hourly.apparent_temperature[idx]) : undefined,
        humidity: typeof hourly.relative_humidity_2m?.[idx] === 'number' ? Math.round(hourly.relative_humidity_2m[idx]) : undefined,
        windMph: typeof hourly.wind_speed_10m?.[idx] === 'number' ? Math.round(hourly.wind_speed_10m[idx]) : undefined,
        weatherCode: typeof hourly.weather_code?.[idx] === 'number' ? hourly.weather_code[idx] : undefined,
        condition: wmoLabel(hourly.weather_code?.[idx]),
      };

      const { error: upErr } = await supabase
        .from('feed_items')
        .update({ metadata: { ...row.metadata, weather } })
        .eq('id', row.id);

      if (!upErr) enriched++;
      else failed++;
    } catch {
      failed++;
    }

    if ((i + 1) % 50 === 0 || i + 1 === targets.length) {
      console.log(`  [weather] Progress: ${i + 1} / ${targets.length} (enriched: ${enriched}, skipped: ${failed})`);
    }
  }

  console.log(`[weather] Done! Enriched ${enriched} / ${targets.length} workouts with historical weather.`);
}

// ============================================================================
// RUNNER
// ============================================================================
async function main() {
  console.log(`Starting all-time backfill for: ${[...requestedSources].join(', ')}\n`);
  if (requestedSources.has('intervals')) await backfillIntervals();
  if (requestedSources.has('hardcover')) await backfillHardcover();
  if (requestedSources.has('bluesky')) await backfillBluesky();
  if (requestedSources.has('listenbrainz')) await backfillListenBrainz();
  if (requestedSources.has('letterboxd')) await backfillLetterboxd();
  if (requestedSources.has('weather')) await backfillWorkoutWeather();
  console.log('\nAll-time backfill complete!');
}

main().catch((err) => {
  console.error('Backfill failed:', err);
  process.exit(1);
});

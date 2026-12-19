#!/usr/bin/env node
/**
 * Letterboxd data export archive importer & deduplicator for andyBlog.
 *
 * Parses Letterboxd's exported folder (`diary.csv`, `reviews.csv`, `ratings.csv`,
 * and optionally `watched.csv`), joins written reviews & star ratings cleanly,
 * deduplicates against existing RSS entries in Supabase, fetches crisp poster art
 * (Letterboxd / iTunes Movie Search fallback), and upserts into `feed_items`.
 *
 * Usage:
 *   npm run import:letterboxd -- --dir="C:\path\to\letterboxd-export" --dry-run
 *   npm run import:letterboxd -- --dir="C:\path\to\letterboxd-export"
 *   npm run import:letterboxd -- --dir="C:\path\to\letterboxd-export" --include-watched
 *   npm run import:letterboxd -- --dir="C:\path\to\letterboxd-export" --skip-posters
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createClient } from '@supabase/supabase-js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ============================================================================
// CLI ARGS
// ============================================================================
const rawArgs = process.argv.slice(2);
const flags = {};
let positionalDir = '';

for (const arg of rawArgs) {
  if (arg.startsWith('--')) {
    const [k, ...rest] = arg.slice(2).split('=');
    flags[k] = rest.length > 0 ? rest.join('=') : 'true';
  } else if (!positionalDir) {
    positionalDir = arg;
  }
}

const archiveDir = flags.dir || positionalDir;
const dryRun = flags['dry-run'] === 'true';
const includeWatched = flags['include-watched'] === 'true';
const skipPosters = flags['skip-posters'] === 'true';

if (!archiveDir) {
  console.error(
    'Usage: npm run import:letterboxd -- --dir="C:\\path\\to\\letterboxd-export" [--dry-run] [--include-watched] [--skip-posters]',
  );
  process.exit(1);
}

const resolvedDir = resolve(archiveDir);
if (!existsSync(join(resolvedDir, 'diary.csv'))) {
  console.error(`Could not find diary.csv in: ${resolvedDir}`);
  process.exit(1);
}

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in .env');
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

// ============================================================================
// CSV & TEXT HELPERS
// ============================================================================
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const start = text.charCodeAt(0) === 0xfeff ? 1 : 0;

  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(field);
        field = '';
      } else if (ch === '\n') {
        row.push(field.endsWith('\r') ? field.slice(0, -1) : field);
        rows.push(row);
        row = [];
        field = '';
      } else {
        field += ch;
      }
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field.endsWith('\r') ? field.slice(0, -1) : field);
    rows.push(row);
  }

  return rows;
}

function readCsvObjects(filePath) {
  if (!existsSync(filePath)) return [];
  const rows = parseCsv(readFileSync(filePath, 'utf8'));
  if (rows.length < 2) return [];
  const headers = rows[0].map((h) => h.trim());
  const out = [];
  for (const r of rows.slice(1)) {
    if (r.every((c) => !c || !c.trim())) continue;
    const obj = {};
    for (let i = 0; i < headers.length; i++) {
      obj[headers[i]] = r[i] ?? '';
    }
    out.push(obj);
  }
  return out;
}

function decodeHtmlEntities(str) {
  return String(str ?? '')
    .replace(/&#0*39;|&#x0*27;|&apos;/gi, "'")
    .replace(/&quot;|&#0*34;/gi, '"')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ');
}

function normalizeTitle(title) {
  return decodeHtmlEntities(title)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function filmKey(title, year) {
  return `${normalizeTitle(title)}::${year || ''}`;
}

function parseRating(raw) {
  if (raw === undefined || raw === null) return null;
  const n = Number(String(raw).trim());
  return Number.isFinite(n) && n > 0 ? Number(n.toFixed(2)) : null;
}

function parseYear(raw) {
  const n = Number(String(raw || '').trim());
  return Number.isInteger(n) && n >= 1880 && n <= 2100 ? n : undefined;
}

function parseTags(raw) {
  if (!raw) return [];
  return [
    ...new Set(
      String(raw)
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean),
    ),
  ];
}

function slugify(value) {
  return normalizeTitle(value).replace(/\s+/g, '-').slice(0, 64);
}

// ============================================================================
// POSTER LOOKUP (iTunes Movie Search API + Letterboxd boxd.it fallback)
// ============================================================================
const posterCache = new Map();

async function fetchPosterFromItunes(title, year) {
  try {
    const url = `https://itunes.apple.com/search?media=movie&entity=movie&limit=8&term=${encodeURIComponent(
      title,
    )}`;
    let res = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (res.status === 429 || res.status === 403 || res.status >= 500) {
        await sleep(1200 * (attempt + 1));
        continue;
      }
      break;
    }
    if (!res || !res.ok) return null;
    const json = await res.json();
    const results = Array.isArray(json.results) ? json.results : [];
    if (results.length === 0) return null;

    const targetNorm = normalizeTitle(title);

    // Score best match by exact/prefix title match + release year proximity
    let best = null;
    let bestScore = -1;

    for (const r of results) {
      const rName = normalizeTitle(r.trackName || '');
      const rYear = r.releaseDate ? Number(String(r.releaseDate).slice(0, 4)) : 0;
      const art = r.artworkUrl100;
      if (!art) continue;

      let score = 0;
      if (rName === targetNorm) score += 10;
      else if (rName.startsWith(targetNorm) || targetNorm.startsWith(rName))
        score += 5;
      else continue;

      if (year && rYear) {
        const diff = Math.abs(year - rYear);
        if (diff === 0) score += 8;
        else if (diff === 1) score += 5;
        else if (diff === 2) score += 1;
        else score -= 6;
      }

      if (score > bestScore) {
        bestScore = score;
        best = art.replace(/100x100bb(?:\.[a-z]+)?$/i, '600x900bb.jpg');
      }
    }

    return bestScore >= 10 ? best : null;
  } catch {
    return null;
  }
}

async function fetchPosterFromLetterboxdUri(uri) {
  if (!uri) return null;
  try {
    const res = await fetch(uri, {
      redirect: 'follow',
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml',
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const html = await res.text();
    // Letterboxd JSON-LD or og:image poster
    const jsonLdPoster = html.match(
      /"image"\s*:\s*"(https:\/\/a\.ltrbxd\.com\/resized\/[^"]+)"/i,
    )?.[1];
    if (jsonLdPoster) return jsonLdPoster;

    const ogImg = html.match(
      /<meta[^>]+property=["']og:image["'][^>]+content=["'](https:\/\/a\.ltrbxd\.com\/[^"']+)["']/i,
    )?.[1];
    return ogImg ?? null;
  } catch {
    return null;
  }
}

async function lookupPoster(title, year, uri) {
  const key = filmKey(title, year);
  if (posterCache.has(key)) return posterCache.get(key);

  let url = await fetchPosterFromItunes(title, year);
  if (!url && uri) {
    url = await fetchPosterFromLetterboxdUri(uri);
  }
  posterCache.set(key, url ?? null);
  return url ?? null;
}

// ============================================================================
// EXISTING DB FETCH & DEDUP
// ============================================================================
async function fetchExistingLetterboxdRows() {
  const rows = [];
  const pageSize = 1000;
  let from = 0;
  while (true) {
    const { data, error } = await supabase
      .from('feed_items')
      .select(
        'id, external_id, title, subtitle, rating, occurred_at, url, image_url, notes, metadata',
      )
      .eq('source', 'letterboxd')
      .order('id', { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) throw new Error(`Supabase read failed: ${error.message}`);
    if (!data || data.length === 0) break;
    rows.push(...data);
    if (data.length < pageSize) break;
    from += pageSize;
  }
  return rows;
}

function daysBetween(dateA, dateB) {
  if (!dateA || !dateB) return Infinity;
  const a = new Date(`${dateA.slice(0, 10)}T12:00:00Z`).getTime();
  const b = new Date(`${dateB.slice(0, 10)}T12:00:00Z`).getTime();
  if (Number.isNaN(a) || Number.isNaN(b)) return Infinity;
  return Math.abs(a - b) / (24 * 60 * 60 * 1000);
}

// ============================================================================
// MAIN
// ============================================================================
async function main() {
  console.log(
    `Letterboxd archive import ${dryRun ? '(DRY RUN) ' : ''}from: ${resolvedDir}\n`,
  );

  const diaryRows = readCsvObjects(join(resolvedDir, 'diary.csv'));
  const reviewRows = readCsvObjects(join(resolvedDir, 'reviews.csv'));
  const ratingRows = readCsvObjects(join(resolvedDir, 'ratings.csv'));
  const likedFilmRows = readCsvObjects(join(resolvedDir, 'likes', 'films.csv'));
  const watchedRows = includeWatched
    ? readCsvObjects(join(resolvedDir, 'watched.csv'))
    : [];

  const likedFilmKeys = new Set(
    likedFilmRows
      .filter((r) => (r.Name || '').trim())
      .map((r) => filmKey(r.Name, parseYear(r.Year))),
  );

  // Index reviews by Letterboxd URI and by (title, year, watchedDate/date)
  const reviewByUri = new Map();
  const reviewByKeyDate = new Map();
  const reviewMatched = new Set();

  reviewRows.forEach((r, idx) => {
    const text = (r.Review || '').trim();
    if (!text) return;
    const uri = (r['Letterboxd URI'] || '').trim();
    const wDate = (r['Watched Date'] || r.Date || '').trim();
    const key = `${filmKey(r.Name, parseYear(r.Year))}::${wDate}`;
    if (uri) reviewByUri.set(uri, { text, idx });
    reviewByKeyDate.set(key, { text, idx });
  });

  // Index ratings by (title, year) so diary entries without an inline rating can still pick it up
  const ratingByFilm = new Map();
  for (const r of ratingRows) {
    const val = parseRating(r.Rating);
    if (val !== null) {
      ratingByFilm.set(filmKey(r.Name, parseYear(r.Year)), {
        rating: val,
        date: (r.Date || '').trim(),
        uri: (r['Letterboxd URI'] || '').trim(),
        name: (r.Name || '').trim(),
        year: parseYear(r.Year),
      });
    }
  }

  // Build unified candidate list from diary.csv + unattached reviews.csv + unlogged ratings.csv
  const candidates = [];
  const seenFilmKeys = new Set();

  for (const d of diaryRows) {
    const title = (d.Name || '').trim();
    if (!title) continue;
    const year = parseYear(d.Year);
    const uri = (d['Letterboxd URI'] || '').trim() || null;
    const watchedDate = (d['Watched Date'] || d.Date || '').trim() || null;
    const loggedDate = (d.Date || '').trim() || watchedDate;
    const fKey = filmKey(title, year);
    seenFilmKeys.add(fKey);

    let reviewText = null;
    if (uri && reviewByUri.has(uri)) {
      const hit = reviewByUri.get(uri);
      reviewText = hit.text;
      reviewMatched.add(hit.idx);
    } else if (watchedDate && reviewByKeyDate.has(`${fKey}::${watchedDate}`)) {
      const hit = reviewByKeyDate.get(`${fKey}::${watchedDate}`);
      reviewText = hit.text;
      reviewMatched.add(hit.idx);
    }

    const rating = parseRating(d.Rating);
    const rewatch = (d.Rewatch || '').trim().toLowerCase() === 'yes';
    const liked = likedFilmKeys.has(fKey);
    const tags = parseTags(d.Tags);

    candidates.push({
      origin: 'diary',
      title,
      year,
      uri,
      watchedDate,
      loggedDate,
      rating,
      rewatch,
      liked,
      tags,
      review: reviewText,
      externalId:
        uri || `letterboxd-diary:${slugify(title)}:${year || 'na'}:${watchedDate || 'na'}`,
    });
  }

  // Add any written reviews that didn't have a corresponding diary.csv row
  reviewRows.forEach((r, idx) => {
    if (reviewMatched.has(idx)) return;
    const title = (r.Name || '').trim();
    if (!title) return;
    const year = parseYear(r.Year);
    const uri = (r['Letterboxd URI'] || '').trim() || null;
    const watchedDate = (r['Watched Date'] || r.Date || '').trim() || null;
    const loggedDate = (r.Date || '').trim() || watchedDate;
    const fKey = filmKey(title, year);
    seenFilmKeys.add(fKey);

    candidates.push({
      origin: 'review',
      title,
      year,
      uri,
      watchedDate,
      loggedDate,
      rating: parseRating(r.Rating),
      rewatch: (r.Rewatch || '').trim().toLowerCase() === 'yes',
      liked: likedFilmKeys.has(fKey),
      tags: parseTags(r.Tags),
      review: (r.Review || '').trim() || null,
      externalId:
        uri || `letterboxd-review:${slugify(title)}:${year || 'na'}:${watchedDate || 'na'}`,
    });
  });

  // Add rated films that were never logged in diary.csv (so Top Rated includes all your 5-star favorites!)
  let addedFromRatings = 0;
  for (const [fKey, r] of ratingByFilm.entries()) {
    if (seenFilmKeys.has(fKey)) continue;
    seenFilmKeys.add(fKey);
    addedFromRatings++;
    candidates.push({
      origin: 'rating',
      title: r.name,
      year: r.year,
      uri: r.uri || null,
      watchedDate: r.date || null,
      loggedDate: r.date || null,
      rating: r.rating,
      rewatch: false,
      liked: likedFilmKeys.has(fKey),
      tags: [],
      review: null,
      externalId:
        r.uri || `letterboxd-rating:${slugify(r.name)}:${r.year || 'na'}`,
    });
  }

  // Optional: bulk watched.csv backlog (off by default to avoid flooding signup date)
  let addedFromWatched = 0;
  for (const w of watchedRows) {
    const title = (w.Name || '').trim();
    if (!title) continue;
    const year = parseYear(w.Year);
    const fKey = filmKey(title, year);
    if (seenFilmKeys.has(fKey)) continue;
    seenFilmKeys.add(fKey);
    addedFromWatched++;
    const date = (w.Date || '').trim() || null;
    const uri = (w['Letterboxd URI'] || '').trim() || null;
    candidates.push({
      origin: 'watched',
      title,
      year,
      uri,
      watchedDate: date,
      loggedDate: date,
      rating: null,
      rewatch: false,
      liked: likedFilmKeys.has(fKey),
      tags: [],
      review: null,
      externalId:
        uri || `letterboxd-watched:${slugify(title)}:${year || 'na'}`,
    });
  }

  const existingRows = await fetchExistingLetterboxdRows();
  console.log(
    `Loaded ${existingRows.length} existing Letterboxd entries from Supabase for deduplication.`,
  );

  // Deduplicate candidates against existing DB rows
  const existingByExtId = new Map(existingRows.map((r) => [r.external_id, r]));
  const toUpsert = [];
  const toEnrich = [];

  let matchedExisting = 0;
  let enrichedExisting = 0;
  let newCount = 0;
  let postersFound = 0;
  let postersMissing = 0;
  let earliestDate = null;
  let latestDate = null;

  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    const dateStr = c.watchedDate || c.loggedDate;
    if (dateStr) {
      if (!earliestDate || dateStr < earliestDate) earliestDate = dateStr;
      if (!latestDate || dateStr > latestDate) latestDate = dateStr;
    }

    // Tier 1: exact external_id match (re-run of archive importer)
    let matchedRow = existingByExtId.get(c.externalId) || null;
    let isRssMatch = false;

    // Tier 2: match against existing RSS entries by normalized title + year + watchedDate (±3 days)
    if (!matchedRow) {
      const cNorm = normalizeTitle(c.title);
      matchedRow =
        existingRows.find((ex) => {
          if (normalizeTitle(ex.title) !== cNorm) return false;
          const exYear = ex.metadata?.filmYear ?? parseYear(ex.subtitle);
          if (c.year && exYear && c.year !== exYear) return false;
          const exWatched =
            ex.metadata?.watchedDate || String(ex.occurred_at).slice(0, 10);
          return daysBetween(dateStr, exWatched) <= 3;
        }) || null;
      if (matchedRow) isRssMatch = true;
    }

    if (matchedRow && isRssMatch) {
      matchedExisting++;
      const cleanTitle = decodeHtmlEntities(matchedRow.title);
      const nextRating = matchedRow.rating ?? c.rating;
      const nextNotes = matchedRow.notes || c.review;
      const nextMeta = {
        ...(matchedRow.metadata || {}),
        filmYear: matchedRow.metadata?.filmYear ?? c.year,
        rewatch: matchedRow.metadata?.rewatch ?? c.rewatch,
        ...(c.liked ? { liked: true } : {}),
        watchedDate: matchedRow.metadata?.watchedDate ?? c.watchedDate ?? undefined,
        ...(c.tags.length > 0 ? { tags: c.tags } : {}),
      };

      const changed =
        cleanTitle !== matchedRow.title ||
        nextRating !== matchedRow.rating ||
        nextNotes !== matchedRow.notes ||
        (c.liked && !matchedRow.metadata?.liked) ||
        (c.tags.length > 0 && !matchedRow.metadata?.tags);

      if (changed) {
        enrichedExisting++;
        toEnrich.push({
          id: matchedRow.id,
          title: cleanTitle,
          rating: nextRating,
          notes: nextNotes,
          metadata: nextMeta,
        });
      }
      continue;
    }

    if (matchedRow) {
      matchedExisting++;
    } else {
      newCount++;
    }

    let imageUrl = matchedRow?.image_url ?? null;
    if (!imageUrl && !dryRun && !skipPosters) {
      imageUrl = await lookupPoster(c.title, c.year, c.uri);
      if (imageUrl) postersFound++;
      else postersMissing++;
      await sleep(120);
    }

    const occurredAt = dateStr
      ? new Date(`${dateStr}T20:00:00Z`).toISOString()
      : new Date().toISOString();

    toUpsert.push({
      source: 'letterboxd',
      external_id: c.externalId,
      category: 'movies',
      title: c.title,
      subtitle: c.year ? String(c.year) : null,
      rating: c.rating,
      occurred_at: occurredAt,
      url: c.uri,
      image_url: imageUrl,
      notes: c.review,
      metadata: {
        filmYear: c.year,
        rewatch: c.rewatch,
        ...(c.liked ? { liked: true } : {}),
        watchedDate: c.watchedDate ?? undefined,
        ...(c.tags.length > 0 ? { tags: c.tags } : {}),
        origin: c.origin,
      },
    });

    if (!dryRun && ((i + 1) % 50 === 0 || i + 1 === candidates.length)) {
      console.log(
        `  Processed ${i + 1} / ${candidates.length} films (posters found: ${postersFound}, missing: ${postersMissing})...`,
      );
    }
  }

  console.log('\n--- Summary ---');
  console.log(`Diary logs parsed:          ${diaryRows.length}`);
  console.log(`Written reviews parsed:     ${reviewRows.length}`);
  console.log(`Rated-only films added:     ${addedFromRatings}`);
  if (includeWatched) {
    console.log(`Watched-only films added:   ${addedFromWatched}`);
  }
  console.log(`Total candidate films:      ${candidates.length}`);
  console.log(`Date span:                  ${earliestDate ?? 'n/a'} -> ${latestDate ?? 'n/a'}`);
  console.log(`Matched existing (deduped): ${matchedExisting} (enriching ${enrichedExisting})`);
  console.log(`New films to insert:        ${newCount}`);
  if (!dryRun && !skipPosters) {
    console.log(`Posters fetched:            ${postersFound} (missing: ${postersMissing})`);
  }

  if (dryRun) {
    console.log('\nDry run complete — no database writes were performed.');
    return;
  }

  for (const upd of toEnrich) {
    const { error } = await supabase
      .from('feed_items')
      .update({
        title: upd.title,
        rating: upd.rating,
        notes: upd.notes,
        metadata: upd.metadata,
      })
      .eq('id', upd.id);
    if (error) {
      throw new Error(`Failed enriching movie #${upd.id}: ${error.message}`);
    }
  }

  // Deduplicate batch by external_id just in case
  const uniqueMap = new Map();
  for (const item of toUpsert) {
    uniqueMap.set(item.external_id, item);
  }
  const uniqueItems = [...uniqueMap.values()];

  const batchSize = 50;
  for (let i = 0; i < uniqueItems.length; i += batchSize) {
    const slice = uniqueItems.slice(i, i + batchSize);
    const { error } = await supabase
      .from('feed_items')
      .upsert(slice, { onConflict: 'source,external_id' });
    if (error) {
      throw new Error(`Supabase upsert error at batch ${i}: ${error.message}`);
    }
  }

  console.log(
    `\nLetterboxd archive backfill complete! Upserted ${uniqueItems.length} films and enriched ${toEnrich.length} existing entries.`,
  );
}

main().catch((err) => {
  console.error('Letterboxd import failed:', err);
  process.exit(1);
});

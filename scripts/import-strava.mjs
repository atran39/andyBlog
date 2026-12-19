#!/usr/bin/env node
/**
 * Strava bulk export archive importer & deduplicator for andyBlog.
 *
 * Parses Strava's `activities.csv`, `media.csv`, and GPS route files
 * (`.fit.gz`, `.fit`, `.gpx.gz`, `.gpx`, `.tcx.gz`, `.tcx`), trims GPS privacy
 * zones, uploads workout photos to Supabase Storage (`feed-media`), deduplicates
 * against existing workouts (e.g., Intervals.icu / Garmin), enriches matched
 * workouts with missing photos/routes/notes, and backfills the rest into Supabase.
 *
 * Usage:
 *   npm run import:strava -- --dir="C:\Users\andre\Downloads\export_108808582" --dry-run
 *   npm run import:strava -- --dir="C:\Users\andre\Downloads\export_108808582"
 *   npm run import:strava -- --dir="C:\Users\andre\Downloads\export_108808582" --skip-photos
 */

import { existsSync, readFileSync } from 'node:fs';
import { basename, extname, isAbsolute, join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { Decoder, Profile, Stream } from '@garmin/fitsdk';
import { createClient } from '@supabase/supabase-js';

const SEMICIRCLES_TO_DEG = 180 / 2147483648; // 180 / 2^31

const IMAGE_MIME_BY_EXT = new Map([
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.avif', 'image/avif'],
]);

// ============================================================================
// CLI ARGUMENT PARSING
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
const skipPhotos = flags['skip-photos'] === 'true';
const maxLimit = flags.limit ? Math.max(1, Number(flags.limit)) : 0;
const trimMeters = Number(process.env.GPS_PRIVACY_TRIM_METERS ?? '200');

if (!archiveDir) {
  console.error(
    'Usage: npm run import:strava -- --dir="C:\\path\\to\\export_folder" [--dry-run] [--skip-photos]',
  );
  process.exit(1);
}

const resolvedDir = resolve(archiveDir);
const activitiesCsvPath = join(resolvedDir, 'activities.csv');
const mediaCsvPath = join(resolvedDir, 'media.csv');

if (!existsSync(activitiesCsvPath)) {
  console.error(`Could not find activities.csv at: ${activitiesCsvPath}`);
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
// RFC-4180 CSV PARSER (handles quoted newlines, escaped quotes, duplicate headers)
// ============================================================================
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  // Strip UTF-8 BOM if present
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

function findColumnIndex(headers, name, occurrence = 0) {
  let seen = 0;
  for (let i = 0; i < headers.length; i++) {
    if (headers[i].trim() === name) {
      if (seen === occurrence) return i;
      seen++;
    }
  }
  return -1;
}

function parseFiniteNumber(value) {
  if (value === undefined || value === null) return undefined;
  const trimmed = String(value).trim();
  if (!trimmed) return undefined;
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : undefined;
}

/**
 * Strava's `Activity Date` column in bulk exports is formatted in UTC, e.g.:
 *   "Dec 18, 2026, 10:43:41 PM"
 * Verified against Intervals.icu UTC timestamps (`2026-12-18T22:43:41.000Z`).
 */
function parseStravaUtcDate(raw) {
  if (!raw) return null;
  const cleaned = String(raw).trim();
  if (!cleaned) return null;
  const hasTz = /(?:Z|[+-]\d{2}:?\d{2}|GMT|UTC)$/i.test(cleaned);
  const dt = new Date(hasTz ? cleaned : `${cleaned} UTC`);
  return Number.isNaN(dt.getTime()) ? null : dt;
}

// ============================================================================
// GPS HELPERS (matches src/lib/geo.ts)
// ============================================================================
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

function trimPrivacyZones(points, meters = 200) {
  if (points.length < 10 || meters <= 0) return points;
  const start = points[0];
  const end = points[points.length - 1];
  let s = 0;
  while (s < points.length - 1 && haversineMeters(start, points[s]) < meters) {
    s++;
  }
  let e = points.length - 1;
  while (e > s && haversineMeters(end, points[e]) < meters) {
    e--;
  }
  const trimmed = points.slice(s, e + 1);
  return trimmed.length >= 6 ? trimmed : [];
}

function simplifyPath(points, maxPoints = 200) {
  if (points.length <= maxPoints) {
    return points.map(([lat, lng]) => [
      Number(lat.toFixed(5)),
      Number(lng.toFixed(5)),
    ]);
  }
  const result = [];
  const step = (points.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints; i++) {
    const idx = Math.min(points.length - 1, Math.round(i * step));
    const [lat, lng] = points[idx];
    result.push([Number(lat.toFixed(5)), Number(lng.toFixed(5))]);
  }
  return result;
}

function isValidCoord(lat, lng) {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lng) <= 180 &&
    (Math.abs(lat) > 0.0001 || Math.abs(lng) > 0.0001)
  );
}

function extractPointsFromFit(buffer) {
  const stream = Stream.fromBuffer(buffer);
  if (!Decoder.isFIT(stream)) return [];
  const decoder = new Decoder(stream);
  const points = [];
  const RECORD_MESG = Profile.MesgNum.RECORD;

  decoder.read({
    expandSubFields: false,
    expandComponents: false,
    applyScaleAndOffset: false,
    convertTypesToStrings: false,
    convertDateTimesToDates: false,
    mergeHeartRates: false,
    mesgListener: (mesgNum, mesg) => {
      if (mesgNum !== RECORD_MESG) return;
      const rawLat = mesg.positionLat;
      const rawLng = mesg.positionLong;
      if (typeof rawLat !== 'number' || typeof rawLng !== 'number') return;
      // 0x7fffffff is FIT's invalid sint32 sentinel
      if (rawLat === 0x7fffffff || rawLng === 0x7fffffff) return;
      const lat = rawLat * SEMICIRCLES_TO_DEG;
      const lng = rawLng * SEMICIRCLES_TO_DEG;
      if (isValidCoord(lat, lng)) {
        points.push([lat, lng]);
      }
    },
  });

  return points;
}

function extractPointsFromGpx(text) {
  const points = [];
  // Matches both <trkpt lat="..." lon="..."> and lon before lat
  const tagRegex = /<trkpt\b([^>]+)>/gi;
  let match;
  while ((match = tagRegex.exec(text)) !== null) {
    const attrs = match[1];
    const latMatch = attrs.match(/\blat=["']([^"']+)["']/i);
    const lonMatch = attrs.match(/\blon=["']([^"']+)["']/i);
    if (!latMatch || !lonMatch) continue;
    const lat = Number(latMatch[1]);
    const lng = Number(lonMatch[1]);
    if (isValidCoord(lat, lng)) {
      points.push([lat, lng]);
    }
  }
  return points;
}

function extractPointsFromTcx(text) {
  const points = [];
  const posRegex =
    /<LatitudeDegrees>\s*([^<\s]+)\s*<\/LatitudeDegrees>\s*<LongitudeDegrees>\s*([^<\s]+)\s*<\/LongitudeDegrees>/gi;
  let match;
  while ((match = posRegex.exec(text)) !== null) {
    const lat = Number(match[1]);
    const lng = Number(match[2]);
    if (isValidCoord(lat, lng)) {
      points.push([lat, lng]);
    }
  }
  return points;
}

function parseActivityPolyline(relPath) {
  if (!relPath) return { polyline: undefined, status: 'none' };
  const fullPath = isAbsolute(relPath) ? relPath : join(resolvedDir, relPath);
  if (!existsSync(fullPath)) return { polyline: undefined, status: 'missing' };

  try {
    const rawBuf = readFileSync(fullPath);
    const lower = relPath.toLowerCase();
    const isGz = lower.endsWith('.gz');
    const dataBuf = isGz ? gunzipSync(rawBuf) : rawBuf;
    const innerName = isGz ? lower.slice(0, -3) : lower;

    let rawPoints = [];
    if (innerName.endsWith('.fit')) {
      rawPoints = extractPointsFromFit(dataBuf);
    } else if (innerName.endsWith('.gpx')) {
      rawPoints = extractPointsFromGpx(dataBuf.toString('utf8'));
    } else if (innerName.endsWith('.tcx')) {
      rawPoints = extractPointsFromTcx(dataBuf.toString('utf8'));
    } else {
      return { polyline: undefined, status: 'unsupported' };
    }

    if (rawPoints.length < 6) {
      return { polyline: undefined, status: 'no-gps' };
    }
    const trimmed = trimPrivacyZones(rawPoints, trimMeters);
    if (trimmed.length < 4) {
      return { polyline: undefined, status: 'trimmed-empty' };
    }
    return { polyline: simplifyPath(trimmed, 200), status: 'ok' };
  } catch {
    return { polyline: undefined, status: 'error' };
  }
}

// ============================================================================
// DEDUPLICATION HELPERS
// ============================================================================
function normalizeSportFamily(sport) {
  const s = String(sport || '')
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
  if (s.includes('weight') || s.includes('strength') || s.includes('workout'))
    return 'strength';
  return s;
}

function isFuzzyWorkoutMatch(candidate, existing) {
  const diffMs = Math.abs(candidate.occurredMs - existing.occurredMs);
  if (diffMs > 5 * 60 * 1000) return false; // Must start within 5 minutes

  const dA = candidate.distanceMeters ?? 0;
  const dB = existing.distanceMeters ?? 0;

  if (dA >= 100 && dB >= 100) {
    const maxD = Math.max(dA, dB);
    const tol = Math.max(150, maxD * 0.12);
    return Math.abs(dA - dB) <= tol;
  }

  // Zero/low-distance indoor workouts: require matching sport family & tight timestamp (<= 2 min)
  if (dA < 100 && dB < 100) {
    return (
      diffMs <= 2 * 60 * 1000 &&
      normalizeSportFamily(candidate.sportType) ===
        normalizeSportFamily(existing.sportType)
    );
  }

  return false;
}

async function fetchAllExistingFitnessRows() {
  const rows = [];
  const pageSize = 1000;
  let from = 0;

  while (true) {
    const { data, error } = await supabase
      .from('feed_items')
      .select(
        'id, source, external_id, title, subtitle, occurred_at, url, image_url, notes, metadata',
      )
      .eq('category', 'fitness')
      .order('id', { ascending: true })
      .range(from, from + pageSize - 1);

    if (error) {
      throw new Error(`Failed reading existing fitness rows: ${error.message}`);
    }
    if (!data || data.length === 0) break;
    rows.push(...data);
    if (data.length < pageSize) break;
    from += pageSize;
  }

  return rows;
}

// ============================================================================
// MEDIA PARSING & UPLOAD
// ============================================================================
function loadMediaCaptions() {
  const map = new Map();
  if (!existsSync(mediaCsvPath)) return map;
  const rows = parseCsv(readFileSync(mediaCsvPath, 'utf8'));
  if (rows.length < 2) return map;
  const headers = rows[0];
  const iFile = findColumnIndex(headers, 'Media Filename');
  const iCap = findColumnIndex(headers, 'Media Caption');
  if (iFile < 0) return map;

  for (const r of rows.slice(1)) {
    const file = (r[iFile] || '').trim();
    const cap = iCap >= 0 ? (r[iCap] || '').trim() : '';
    if (file && cap) {
      map.set(file.replace(/\\/g, '/'), cap);
    }
  }
  return map;
}

async function resolveActivityPhotos(
  activityId,
  rawMediaField,
  captionMap,
  existingPhotos = [],
) {
  if (!rawMediaField) return { photos: [], skippedVideos: 0, uploadedNow: 0 };
  const relPaths = rawMediaField
    .split('|')
    .map((p) => p.trim())
    .filter(Boolean);

  if (relPaths.length === 0) {
    return { photos: [], skippedVideos: 0, uploadedNow: 0 };
  }

  const existingById = new Map(existingPhotos.map((p) => [p.id, p]));
  const resolved = [];
  let skippedVideos = 0;
  let uploadedNow = 0;

  for (const rel of relPaths) {
    const normRel = rel.replace(/\\/g, '/');
    const ext = extname(normRel).toLowerCase();
    const mime = IMAGE_MIME_BY_EXT.get(ext);
    if (!mime) {
      skippedVideos++;
      continue;
    }

    const fullPath = isAbsolute(normRel)
      ? normRel
      : join(resolvedDir, normRel);
    if (!existsSync(fullPath)) continue;

    const fileName = basename(normRel);
    const photoId = `strava-${fileName}`;
    const caption = captionMap.get(normRel) ?? null;

    if (existingById.has(photoId)) {
      resolved.push(existingById.get(photoId));
      continue;
    }

    if (dryRun || skipPhotos) {
      resolved.push({
        id: photoId,
        url: `(pending upload) ${normRel}`,
        caption,
        source: 'strava',
      });
      continue;
    }

    const storagePath = `strava/${activityId}/${fileName}`;
    const bytes = readFileSync(fullPath);

    const { error: uploadErr } = await supabase.storage
      .from('feed-media')
      .upload(storagePath, bytes, {
        contentType: mime,
        cacheControl: '31536000',
        upsert: true,
      });

    if (uploadErr) {
      console.warn(
        `  [photo] Failed uploading ${normRel} for activity ${activityId}: ${uploadErr.message}`,
      );
      continue;
    }

    const { data: pub } = supabase.storage
      .from('feed-media')
      .getPublicUrl(storagePath);

    uploadedNow++;
    resolved.push({
      id: photoId,
      url: pub.publicUrl,
      caption,
      source: 'strava',
    });
  }

  return { photos: resolved, skippedVideos, uploadedNow };
}

// ============================================================================
// MAIN
// ============================================================================
async function main() {
  console.log(
    `Strava archive import ${dryRun ? '(DRY RUN) ' : ''}from: ${resolvedDir}\n`,
  );

  const csvRows = parseCsv(readFileSync(activitiesCsvPath, 'utf8'));
  if (csvRows.length < 2) {
    console.log('activities.csv contains no activity rows.');
    return;
  }

  const headers = csvRows[0];
  const col = {
    id: findColumnIndex(headers, 'Activity ID', 0),
    date: findColumnIndex(headers, 'Activity Date', 0),
    name: findColumnIndex(headers, 'Activity Name', 0),
    type: findColumnIndex(headers, 'Activity Type', 0),
    desc: findColumnIndex(headers, 'Activity Description', 0),
    elapsedSec0: findColumnIndex(headers, 'Elapsed Time', 0),
    elapsedSec1: findColumnIndex(headers, 'Elapsed Time', 1),
    movingSec: findColumnIndex(headers, 'Moving Time', 0),
    distKm: findColumnIndex(headers, 'Distance', 0),
    distMeters: findColumnIndex(headers, 'Distance', 1),
    elevGain: findColumnIndex(headers, 'Elevation Gain', 0),
    avgHr: findColumnIndex(headers, 'Average Heart Rate', 0),
    maxHr0: findColumnIndex(headers, 'Max Heart Rate', 0),
    maxHr1: findColumnIndex(headers, 'Max Heart Rate', 1),
    relEffort0: findColumnIndex(headers, 'Relative Effort', 0),
    relEffort1: findColumnIndex(headers, 'Relative Effort', 1),
    trainingLoad: findColumnIndex(headers, 'Training Load', 0),
    filename: findColumnIndex(headers, 'Filename', 0),
    media: findColumnIndex(headers, 'Media', 0),
    gear: findColumnIndex(headers, 'Activity Gear', 0),
    calories: findColumnIndex(headers, 'Calories', 0),
    avgWatts: findColumnIndex(headers, 'Average Watts', 0),
  };

  if (col.id < 0 || col.date < 0) {
    throw new Error(
      'Unexpected activities.csv format: missing Activity ID or Activity Date columns.',
    );
  }

  const captionMap = loadMediaCaptions();
  const existingRows = await fetchAllExistingFitnessRows();
  console.log(
    `Loaded ${existingRows.length} existing fitness entries from Supabase for deduplication.`,
  );

  // Build deduplication lookup indexes
  const existingByStravaId = new Map();
  const existingOtherWorkouts = [];

  for (const row of existingRows) {
    const meta = row.metadata || {};
    const stravaId =
      row.source === 'strava'
        ? String(row.external_id)
        : meta.stravaId
          ? String(meta.stravaId)
          : null;

    const entry = {
      row,
      occurredMs: new Date(row.occurred_at).getTime(),
      distanceMeters:
        typeof meta.distanceMeters === 'number' ? meta.distanceMeters : 0,
      sportType: meta.sportType || row.subtitle || 'Workout',
    };

    if (stravaId) {
      // Prefer keeping non-strava (e.g. intervals) as canonical if both exist
      const prev = existingByStravaId.get(stravaId);
      if (!prev || (prev.row.source === 'strava' && row.source !== 'strava')) {
        existingByStravaId.set(stravaId, entry);
      }
    }

    if (row.source !== 'strava') {
      existingOtherWorkouts.push(entry);
    }
  }

  const rawDataRows = csvRows.slice(1).filter((r) => (r[col.id] || '').trim());
  const dataRows = maxLimit > 0 ? rawDataRows.slice(0, maxLimit) : rawDataRows;

  const stats = {
    csvRows: dataRows.length,
    invalidDate: 0,
    csvDuplicateId: 0,
    matchedByStravaId: 0,
    matchedByFuzzy: 0,
    matchedExistingStrava: 0,
    enrichedExisting: 0,
    toInsertNew: 0,
    gpsDecoded: 0,
    gpsNoCoords: 0,
    gpsErrors: 0,
    photosAttached: 0,
    photosUploaded: 0,
    skippedMediaNonImage: 0,
    sportCounts: {},
    earliestIso: null,
    latestIso: null,
  };

  const seenIds = new Set();
  const toUpsertStrava = [];
  const toEnrichExisting = [];
  const fuzzyMatchSamples = [];

  for (let i = 0; i < dataRows.length; i++) {
    const r = dataRows[i];
    const activityId = r[col.id].trim();
    if (seenIds.has(activityId)) {
      stats.csvDuplicateId++;
      continue;
    }
    seenIds.add(activityId);

    const occurredDate = parseStravaUtcDate(r[col.date]);
    if (!occurredDate) {
      stats.invalidDate++;
      continue;
    }
    const occurredAt = occurredDate.toISOString();
    const occurredMs = occurredDate.getTime();

    if (!stats.earliestIso || occurredAt < stats.earliestIso) {
      stats.earliestIso = occurredAt;
    }
    if (!stats.latestIso || occurredAt > stats.latestIso) {
      stats.latestIso = occurredAt;
    }

    let sportType = (r[col.type] || 'Workout').trim() || 'Workout';
    let title = (r[col.name] || '').trim() || `${sportType} Session`;
    const notes = col.desc >= 0 ? (r[col.desc] || '').trim() || null : null;

    // Exact meters column (2nd "Distance" col), falling back to km * 1000
    let distanceMeters =
      col.distMeters >= 0 ? parseFiniteNumber(r[col.distMeters]) : undefined;
    if (distanceMeters === undefined && col.distKm >= 0) {
      const km = parseFiniteNumber(r[col.distKm]);
      if (km !== undefined) distanceMeters = Number((km * 1000).toFixed(1));
    }

    const movingTimeSecs =
      (col.movingSec >= 0 ? parseFiniteNumber(r[col.movingSec]) : undefined) ??
      (col.elapsedSec1 >= 0
        ? parseFiniteNumber(r[col.elapsedSec1])
        : undefined) ??
      (col.elapsedSec0 >= 0 ? parseFiniteNumber(r[col.elapsedSec0]) : undefined);

    // Reclassify generic Strava "Workout" tennis sessions (explicit tennis/USTA titles,
    // or >1hr generic "* Workout" sessions like Night/Evening/Morning Workout) as Tennis.
    if (sportType === 'Workout') {
      const hasTennisTitle = /(tennis|usta|doubles|dubs)/i.test(title);
      const isLongGenericWorkout =
        (movingTimeSecs ?? 0) > 3600 && /\bworkout\b/i.test(title);
      if (hasTennisTitle || isLongGenericWorkout) {
        sportType = 'Tennis';
        if (/\bworkout\b/i.test(title)) {
          title = title.replace(/\bworkout\b/gi, 'Tennis');
        }
      }
    }

    stats.sportCounts[sportType] = (stats.sportCounts[sportType] || 0) + 1;

    const elevationGainMeters =
      col.elevGain >= 0 ? parseFiniteNumber(r[col.elevGain]) : undefined;
    const averageHrRaw =
      col.avgHr >= 0 ? parseFiniteNumber(r[col.avgHr]) : undefined;
    const maxHrRaw =
      (col.maxHr1 >= 0 ? parseFiniteNumber(r[col.maxHr1]) : undefined) ??
      (col.maxHr0 >= 0 ? parseFiniteNumber(r[col.maxHr0]) : undefined);
    const loadRaw =
      (col.trainingLoad >= 0
        ? parseFiniteNumber(r[col.trainingLoad])
        : undefined) ??
      (col.relEffort1 >= 0
        ? parseFiniteNumber(r[col.relEffort1])
        : undefined) ??
      (col.relEffort0 >= 0 ? parseFiniteNumber(r[col.relEffort0]) : undefined);

    const relFile = col.filename >= 0 ? (r[col.filename] || '').trim() : '';
    const rawMedia = col.media >= 0 ? (r[col.media] || '').trim() : '';

    // Check deduplication BEFORE doing expensive GPS/photo work when already matched cleanly
    let matchedEntry = existingByStravaId.get(activityId) || null;
    let matchType = null;

    if (matchedEntry) {
      matchType =
        matchedEntry.row.source === 'strava' ? 'existing-strava' : 'strava-id';
    } else {
      const candidate = { occurredMs, distanceMeters, sportType };
      const fuzzy = existingOtherWorkouts.find((ex) =>
        isFuzzyWorkoutMatch(candidate, ex),
      );
      if (fuzzy) {
        matchedEntry = fuzzy;
        matchType = 'fuzzy';
        fuzzyMatchSamples.push({
          stravaId: activityId,
          stravaTitle: title,
          stravaDate: occurredAt,
          existingSource: fuzzy.row.source,
          existingTitle: fuzzy.row.title,
          existingDate: fuzzy.row.occurred_at,
        });
      }
    }

    // Parse GPS route if we're inserting/updating a Strava row OR enriching an existing row lacking a polyline
    const existingMeta = matchedEntry?.row.metadata || {};
    const needsPolyline =
      !matchedEntry ||
      matchType === 'existing-strava' ||
      !Array.isArray(existingMeta.polyline) ||
      existingMeta.polyline.length < 2;

    let polyline = undefined;
    if (needsPolyline && relFile) {
      const gps = parseActivityPolyline(relFile);
      polyline = gps.polyline;
      if (gps.status === 'ok') stats.gpsDecoded++;
      else if (gps.status === 'no-gps' || gps.status === 'trimmed-empty')
        stats.gpsNoCoords++;
      else if (gps.status === 'error') stats.gpsErrors++;
    }

    // Resolve / upload workout photos
    const existingPhotos = Array.isArray(existingMeta.photos)
      ? existingMeta.photos
      : [];
    const mediaResult = await resolveActivityPhotos(
      activityId,
      rawMedia,
      captionMap,
      existingPhotos,
    );
    stats.skippedMediaNonImage += mediaResult.skippedVideos;
    stats.photosUploaded += mediaResult.uploadedNow;
    if (mediaResult.photos.length > 0) {
      stats.photosAttached += mediaResult.photos.length;
    }

    // --- Case 1: Matched an existing non-strava workout (e.g. Intervals.icu) -> DEDUPLICATE + ENRICH ---
    if (
      matchedEntry &&
      (matchType === 'strava-id' || matchType === 'fuzzy')
    ) {
      if (matchType === 'strava-id') stats.matchedByStravaId++;
      else stats.matchedByFuzzy++;

      const mergedMeta = { ...existingMeta };
      let changed = false;

      if (!mergedMeta.stravaId) {
        mergedMeta.stravaId = activityId;
        changed = true;
      }

      if (
        (!Array.isArray(mergedMeta.polyline) ||
          mergedMeta.polyline.length < 2) &&
        polyline &&
        polyline.length >= 2
      ) {
        mergedMeta.polyline = polyline;
        changed = true;
      }

      let nextImageUrl = matchedEntry.row.image_url;
      if (mediaResult.photos.length > 0) {
        const mergedPhotos = [...existingPhotos];
        const existingPhotoIds = new Set(mergedPhotos.map((p) => p.id));
        for (const p of mediaResult.photos) {
          if (!existingPhotoIds.has(p.id)) {
            mergedPhotos.push(p);
            existingPhotoIds.add(p.id);
            changed = true;
          }
        }
        mergedMeta.photos = mergedPhotos;
        if (!nextImageUrl && mergedPhotos.length > 0) {
          nextImageUrl = mergedPhotos[0].url;
          changed = true;
        }
      }

      let nextNotes = matchedEntry.row.notes;
      if (!nextNotes && notes) {
        nextNotes = notes;
        changed = true;
      }

      if (changed) {
        stats.enrichedExisting++;
        toEnrichExisting.push({
          id: matchedEntry.row.id,
          image_url: nextImageUrl,
          notes: nextNotes,
          metadata: mergedMeta,
        });
      }
      continue;
    }

    // --- Case 2: New Strava workout (or updating an existing `source='strava'` row on re-run) ---
    if (matchType === 'existing-strava') stats.matchedExistingStrava++;
    else stats.toInsertNew++;

    // Preserve any existing weather or manually uploaded photos if re-running
    const mergedPhotos = [...existingPhotos];
    const existingPhotoIds = new Set(mergedPhotos.map((p) => p.id));
    for (const p of mediaResult.photos) {
      if (!existingPhotoIds.has(p.id)) {
        mergedPhotos.push(p);
        existingPhotoIds.add(p.id);
      }
    }

    const metadata = {
      sportType,
      distanceMeters:
        distanceMeters !== undefined && distanceMeters > 0
          ? Number(distanceMeters.toFixed(1))
          : undefined,
      movingTimeSecs:
        movingTimeSecs !== undefined && movingTimeSecs > 0
          ? Math.round(movingTimeSecs)
          : undefined,
      elevationGainMeters:
        elevationGainMeters !== undefined && elevationGainMeters > 0
          ? Number(elevationGainMeters.toFixed(1))
          : undefined,
      averageHr:
        averageHrRaw !== undefined && averageHrRaw > 0
          ? Math.round(averageHrRaw)
          : undefined,
      maxHr:
        maxHrRaw !== undefined && maxHrRaw > 0
          ? Math.round(maxHrRaw)
          : undefined,
      trainingLoad:
        loadRaw !== undefined && loadRaw > 0 ? Math.round(loadRaw) : undefined,
      stravaId: activityId,
      polyline: polyline ?? existingMeta.polyline ?? undefined,
      photos: mergedPhotos.length > 0 ? mergedPhotos : undefined,
      weather: existingMeta.weather ?? undefined,
    };

    toUpsertStrava.push({
      source: 'strava',
      external_id: activityId,
      category: 'fitness',
      title,
      subtitle: sportType,
      rating: null,
      occurred_at: occurredAt,
      url: `https://www.strava.com/activities/${activityId}`,
      image_url:
        matchedEntry?.row.image_url ??
        (mergedPhotos.length > 0 ? mergedPhotos[0].url : null),
      notes,
      metadata,
    });

    if ((i + 1) % 200 === 0 || i + 1 === dataRows.length) {
      console.log(
        `  Processed ${i + 1} / ${dataRows.length} rows (${stats.gpsDecoded} GPS routes decoded, ${stats.photosAttached} photos matched)...`,
      );
    }
  }

  console.log('\n--- Summary ---');
  console.log(`CSV rows scanned:           ${stats.csvRows}`);
  console.log(
    `Date span:                  ${stats.earliestIso?.slice(0, 10) ?? 'n/a'} -> ${stats.latestIso?.slice(0, 10) ?? 'n/a'}`,
  );
  console.log(
    `Deduplicated (Strava ID):   ${stats.matchedByStravaId} (already in Intervals.icu)`,
  );
  console.log(
    `Deduplicated (time+dist):   ${stats.matchedByFuzzy} (fuzzy match with non-Strava)`,
  );
  console.log(
    `Existing Strava rows:       ${stats.matchedExistingStrava} (will upsert cleanly)`,
  );
  console.log(
    `Existing rows to enrich:    ${stats.enrichedExisting} (adding photos/GPS/notes)`,
  );
  console.log(`New Strava workouts:        ${stats.toInsertNew}`);
  console.log(
    `GPS routes decoded:         ${stats.gpsDecoded} (no-gps/indoor: ${stats.gpsNoCoords}, errors: ${stats.gpsErrors})`,
  );
  console.log(
    `Photos matched:             ${stats.photosAttached} (uploaded now: ${stats.photosUploaded}, non-image media skipped: ${stats.skippedMediaNonImage})`,
  );
  console.log('Sport breakdown:', stats.sportCounts);

  if (fuzzyMatchSamples.length > 0) {
    console.log('\nSample fuzzy matches (deduplicated):');
    for (const s of fuzzyMatchSamples.slice(0, 10)) {
      console.log(
        `  Strava #${s.stravaId} "${s.stravaTitle}" (${s.stravaDate}) <-> [${s.existingSource}] "${s.existingTitle}" (${s.existingDate})`,
      );
    }
  }

  if (dryRun) {
    console.log(
      '\nDry run complete — no database writes or storage uploads were performed.',
    );
    return;
  }

  // 1. Apply enrichments to existing matched workouts (e.g. Intervals.icu)
  if (toEnrichExisting.length > 0) {
    console.log(
      `\nEnriching ${toEnrichExisting.length} existing workouts with Strava photos/routes/notes...`,
    );
    for (const upd of toEnrichExisting) {
      const { error } = await supabase
        .from('feed_items')
        .update({
          image_url: upd.image_url,
          notes: upd.notes,
          metadata: upd.metadata,
        })
        .eq('id', upd.id);
      if (error) {
        throw new Error(
          `Failed enriching feed_item #${upd.id}: ${error.message}`,
        );
      }
    }
  }

  // 2. Batch upsert Strava workouts (batch size 40 to keep JSONB polyline payloads compact)
  if (toUpsertStrava.length > 0) {
    console.log(
      `Upserting ${toUpsertStrava.length} Strava workouts into Supabase...`,
    );
    const batchSize = 40;
    for (let i = 0; i < toUpsertStrava.length; i += batchSize) {
      const slice = toUpsertStrava.slice(i, i + batchSize);
      const { error } = await supabase
        .from('feed_items')
        .upsert(slice, { onConflict: 'source,external_id' });
      if (error) {
        throw new Error(
          `Supabase upsert failed at batch ${i}: ${error.message}`,
        );
      }
      if ((i + slice.length) % 200 === 0 || i + slice.length === toUpsertStrava.length) {
        console.log(
          `  Upserted ${i + slice.length} / ${toUpsertStrava.length}...`,
        );
      }
    }
  }

  console.log('\nStrava archive backfill complete!');
  console.log(
    'Tip: Run `npm run backfill -- --sources=weather` to populate historical Open-Meteo weather for newly imported GPS workouts.',
  );
}

main().catch((err) => {
  console.error('Strava import failed:', err);
  process.exit(1);
});

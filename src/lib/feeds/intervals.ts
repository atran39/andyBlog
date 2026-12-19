import { simplifyPath, trimPrivacyZones } from '../geo';
import type { DailyMetric, DbFeedItem } from '../types';
import { fetchWorkoutWeather } from '../weather';

function getEnv(key: string): string | undefined {
  return import.meta.env[key] ?? process.env[key];
}

function getAuthHeader(apiKey: string): string {
  const token = Buffer.from(`API_KEY:${apiKey}`).toString('base64');
  return `Basic ${token}`;
}

interface IntervalsActivity {
  id: string;
  name?: string;
  type?: string;
  start_date?: string;
  start_date_local?: string;
  distance?: number;
  moving_time?: number;
  elapsed_time?: number;
  total_elevation_gain?: number;
  average_heartrate?: number;
  max_heartrate?: number;
  icu_training_load?: number;
  description?: string | null;
  strava_id?: string | number | null;
  source?: string;
}

interface IntervalsStream {
  type: string;
  data?: Array<number | null>;
  data2?: Array<number | null>;
}

interface IntervalsWellness {
  id: string; // YYYY-MM-DD
  sleepSecs?: number | null;
  restingHR?: number | null;
  hrv?: number | null;
  ctl?: number | null;
  atl?: number | null;
  readiness?: number | null;
  sleepScore?: number | null;
}

async function fetchActivityPolyline(
  activityId: string,
  authHeader: string,
  trimMeters: number,
): Promise<[number, number][] | undefined> {
  try {
    const url = `https://intervals.icu/api/v1/activity/${encodeURIComponent(
      activityId,
    )}/streams.json?types=latlng`;
    const res = await fetch(url, {
      headers: { Authorization: authHeader },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return undefined;

    const streams = (await res.json()) as IntervalsStream[];
    const latlng = streams.find((s) => s.type === 'latlng');
    if (!latlng?.data || !latlng?.data2) return undefined;

    const points: [number, number][] = [];
    const len = Math.min(latlng.data.length, latlng.data2.length);
    for (let i = 0; i < len; i++) {
      const lat = latlng.data[i];
      const lng = latlng.data2[i];
      if (
        typeof lat === 'number' &&
        typeof lng === 'number' &&
        Number.isFinite(lat) &&
        Number.isFinite(lng) &&
        (lat !== 0 || lng !== 0)
      ) {
        points.push([lat, lng]);
      }
    }

    if (points.length < 6) return undefined;
    const trimmed = trimPrivacyZones(points, trimMeters);
    if (trimmed.length < 4) return undefined;
    return simplifyPath(trimmed, 200);
  } catch {
    return undefined;
  }
}

export async function fetchIntervalsRange(
  oldest: string,
  newest: string,
  options?: { maxActivities?: number },
): Promise<{
  activities: DbFeedItem[];
  wellness: DailyMetric[];
}> {
  const apiKey = getEnv('INTERVALS_API_KEY');
  if (!apiKey) return { activities: [], wellness: [] };

  const athleteId = getEnv('INTERVALS_ATHLETE_ID') || '0';
  const trimMeters = Number(getEnv('GPS_PRIVACY_TRIM_METERS') ?? '200');
  const authHeader = getAuthHeader(apiKey);
  const maxActivities = options?.maxActivities ?? 20;

  const [actRes, wellRes] = await Promise.all([
    fetch(
      `https://intervals.icu/api/v1/athlete/${encodeURIComponent(
        athleteId,
      )}/activities?oldest=${oldest}&newest=${newest}`,
      {
        headers: { Authorization: authHeader },
        signal: AbortSignal.timeout(15000),
      },
    ),
    fetch(
      `https://intervals.icu/api/v1/athlete/${encodeURIComponent(
        athleteId,
      )}/wellness?oldest=${oldest}&newest=${newest}`,
      {
        headers: { Authorization: authHeader },
        signal: AbortSignal.timeout(15000),
      },
    ),
  ]);

  if (!actRes.ok) {
    throw new Error(`Intervals.icu activities error: HTTP ${actRes.status}`);
  }

  const rawActivities = (await actRes.json()) as IntervalsActivity[];
  const activities: DbFeedItem[] = [];

  // Filter out placeholder activities withheld by Strava API terms
  const filtered = rawActivities
    .filter((a) => Boolean(a.id) && Boolean(a.start_date || a.start_date_local))
    .filter((a) => a.source !== 'STRAVA' || Boolean(a.name || a.distance));

  const validActivities =
    maxActivities > 0 ? filtered.slice(0, maxActivities) : filtered;

  for (const act of validActivities) {
    const polyline =
      act.distance && act.distance > 100
        ? await fetchActivityPolyline(act.id, authHeader, trimMeters)
        : undefined;

    const occurredAt = act.start_date
      ? new Date(act.start_date).toISOString()
      : new Date(act.start_date_local!).toISOString();

    const weather =
      polyline && polyline.length > 0
        ? await fetchWorkoutWeather(polyline[0][0], polyline[0][1], occurredAt)
        : undefined;

    const sportType = act.type || 'Workout';
    const stravaId = act.strava_id ? String(act.strava_id) : null;

    activities.push({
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
      image_url: null,
      notes: act.description?.trim() || null,
      metadata: {
        sportType,
        distanceMeters: act.distance ?? undefined,
        movingTimeSecs: act.moving_time ?? act.elapsed_time ?? undefined,
        elevationGainMeters: act.total_elevation_gain ?? undefined,
        averageHr: act.average_heartrate
          ? Math.round(act.average_heartrate)
          : undefined,
        maxHr: act.max_heartrate ? Math.round(act.max_heartrate) : undefined,
        trainingLoad: act.icu_training_load
          ? Math.round(act.icu_training_load)
          : undefined,
        stravaId,
        polyline,
        weather,
      },
    });
  }

  const wellness: DailyMetric[] = [];
  if (wellRes.ok) {
    const rawWellness = (await wellRes.json()) as IntervalsWellness[];
    for (const w of rawWellness) {
      if (!w.id) continue;
      wellness.push({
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
        metadata: {
          sleepScore: w.sleepScore ?? null,
        },
      });
    }
  }

  return { activities, wellness };
}

export async function fetchIntervalsData(daysBack = 30): Promise<{
  activities: DbFeedItem[];
  wellness: DailyMetric[];
}> {
  const newestDate = new Date();
  const oldestDate = new Date(
    newestDate.getTime() - daysBack * 24 * 60 * 60 * 1000,
  );
  const oldest = oldestDate.toISOString().slice(0, 10);
  const newest = newestDate.toISOString().slice(0, 10);

  return fetchIntervalsRange(oldest, newest, { maxActivities: 20 });
}

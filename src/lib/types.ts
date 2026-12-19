export type FeedSource =
  | 'blog'
  | 'listenbrainz'
  | 'lastfm'
  | 'letterboxd'
  | 'intervals'
  | 'strava'
  | 'bluesky'
  | 'x'
  | 'beli'
  | 'hardcover';

export type FeedCategory =
  | 'writing'
  | 'music'
  | 'movies'
  | 'fitness'
  | 'social'
  | 'food'
  | 'books';

export interface StravaPhoto {
  id: string;
  url: string;
  caption?: string | null;
  source?: 'strava' | 'upload';
}

export interface MusicBlockTrack {
  name: string;
  album?: string;
  playedAt: string;
  url?: string;
}

export interface WorkoutWeather {
  tempF: number;
  feelsLikeF?: number;
  humidity?: number;
  windMph?: number;
  weatherCode?: number;
  condition: string;
}

export interface FeedItemMetadata {
  // Fitness (Intervals.icu + Strava)
  sportType?: string;
  distanceMeters?: number;
  movingTimeSecs?: number;
  elevationGainMeters?: number;
  averageHr?: number;
  maxHr?: number;
  trainingLoad?: number;
  stravaId?: string | null;
  polyline?: [number, number][]; // Simplified [lat, lng] array (privacy-trimmed)
  photos?: StravaPhoto[];
  weather?: WorkoutWeather;

  // Movies (Letterboxd)
  filmYear?: number;
  rewatch?: boolean;
  liked?: boolean;
  watchedDate?: string;

  // Music (Last.fm / ListenBrainz album/artist block or collapsed session)
  groupType?: 'album' | 'artist';
  playCount?: number;
  tracks?: MusicBlockTrack[];
  appleMusicUrl?: string;
  isSession?: boolean;
  sessionBlocks?: UnifiedFeedItem[];
  sessionStartAt?: string;
  sessionEndAt?: string;
  totalPlays?: number;

  // Social (Bluesky / X)
  handle?: string;
  authorName?: string;
  avatarUrl?: string;
  images?: { url: string; alt?: string }[];
  linkCard?: {
    url: string;
    title?: string;
    description?: string;
    thumb?: string;
  };
  likeCount?: number;
  repostCount?: number;
  replyCount?: number;

  // Food (Beli)
  cuisine?: string;
  location?: string;
  priceTier?: string; // $, $$, $$$, $$$$
  spotType?: string; // Restaurant, Cafe, Bar, Bakery

  // Writing (Astro Content Collection)
  slug?: string;
  readTimeMinutes?: number;
  tags?: string[];

  // Generic escape hatch
  [key: string]: unknown;
}

export interface DbFeedItem {
  id?: number;
  source: Exclude<FeedSource, 'blog'>;
  external_id: string;
  category: Exclude<FeedCategory, 'writing'>;
  title: string;
  subtitle: string | null;
  rating: number | null;
  occurred_at: string; // ISO 8601
  url: string | null;
  image_url: string | null;
  notes: string | null;
  metadata: FeedItemMetadata;
}

export interface UnifiedFeedItem {
  id: string;
  source: FeedSource;
  category: FeedCategory;
  title: string;
  subtitle?: string | null;
  rating?: number | null;
  occurredAt: string; // ISO 8601
  url?: string | null;
  imageUrl?: string | null;
  notes?: string | null;
  metadata: FeedItemMetadata;
}

export interface DailyMetric {
  date: string; // YYYY-MM-DD
  sleep_secs: number | null;
  resting_hr: number | null;
  hrv: number | null;
  ctl: number | null;
  atl: number | null;
  readiness: number | null;
  metadata?: Record<string, unknown>;
}

export interface NowPlayingData {
  configured: boolean;
  isPlaying: boolean;
  track?: string;
  artist?: string;
  album?: string;
  imageUrl?: string | null;
  url?: string;
  appleMusicUrl?: string | null;
  playedAt?: string | null;
}

export interface SyncConnectorResult {
  source: string;
  status: 'ok' | 'skipped' | 'error';
  count: number;
  message?: string;
}

import type { DailyMetric, NowPlayingData, UnifiedFeedItem } from './types';

export const MOCK_NOW_PLAYING: NowPlayingData = {
  configured: false,
  isPlaying: true,
  track: 'Nude',
  artist: 'Radiohead',
  album: 'In Rainbows',
  imageUrl:
    'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?auto=format&fit=crop&w=300&q=80',
  url: 'https://listenbrainz.org',
  appleMusicUrl: 'https://music.apple.com',
  playedAt: new Date().toISOString(),
};

export const MOCK_DAILY_METRIC: DailyMetric = {
  date: '2026-12-18',
  sleep_secs: 27720, // 7h 42m
  resting_hr: 48,
  hrv: 66,
  ctl: 58.4,
  atl: 61.2,
  readiness: 84,
};

// Realistic scenic coastal loop polyline for previewing SVG GPS rendering
const SAMPLE_LOOP_POLYLINE: [number, number][] = [
  [37.7694, -122.4862],
  [37.7712, -122.4915],
  [37.7738, -122.4981],
  [37.7775, -122.5054],
  [37.7806, -122.5112],
  [37.7834, -122.5094],
  [37.7858, -122.5032],
  [37.7871, -122.4956],
  [37.7849, -122.4888],
  [37.7812, -122.4831],
  [37.7765, -122.4792],
  [37.7721, -122.4814],
  [37.7699, -122.4848],
];

const SAMPLE_TEMPO_POLYLINE: [number, number][] = [
  [37.7642, -122.4581],
  [37.7668, -122.4634],
  [37.7689, -122.4702],
  [37.7704, -122.4776],
  [37.7718, -122.4851],
  [37.7702, -122.4888],
  [37.7676, -122.4811],
  [37.7654, -122.4728],
  [37.7638, -122.4649],
];

export const MOCK_FEED_ITEMS: UnifiedFeedItem[] = [
  {
    id: 'mock-intervals-1',
    source: 'intervals',
    category: 'fitness',
    title: 'Golden Gate Park & Lands End Morning Loop',
    subtitle: 'Run',
    occurredAt: '2026-12-18T15:10:00Z',
    url: 'https://www.strava.com',
    imageUrl:
      'https://images.unsplash.com/photo-1502224562085-639556652f33?auto=format&fit=crop&w=900&q=80',
    notes:
      'Crisp marine layer rolling past the cliffs. Kept the first half conversational and opened up the last two miles back through the park.',
    metadata: {
      sportType: 'Run',
      distanceMeters: 13240,
      movingTimeSecs: 3890,
      elevationGainMeters: 214,
      averageHr: 149,
      trainingLoad: 78,
      polyline: SAMPLE_LOOP_POLYLINE,
      photos: [
        {
          id: 'p1',
          url: 'https://images.unsplash.com/photo-1502224562085-639556652f33?auto=format&fit=crop&w=900&q=80',
          caption: 'Morning fog clearing near mile 5',
          source: 'strava',
        },
        {
          id: 'p2',
          url: 'https://images.unsplash.com/photo-1476480862126-209bfaa8edc8?auto=format&fit=crop&w=900&q=80',
          caption: 'Final stretch on JFK Promenade',
          source: 'strava',
        },
      ],
    },
  },
  {
    id: 'mock-listenbrainz-1',
    source: 'listenbrainz',
    category: 'music',
    title: 'In Rainbows',
    subtitle: 'Radiohead',
    occurredAt: '2026-12-18T03:45:00Z',
    url: 'https://music.apple.com',
    imageUrl:
      'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?auto=format&fit=crop&w=600&q=80',
    notes: null,
    metadata: {
      groupType: 'album',
      playCount: 7,
      appleMusicUrl: 'https://music.apple.com',
      tracks: [
        { name: '15 Step', playedAt: '2026-12-18T03:05:00Z' },
        { name: 'Bodysnatchers', playedAt: '2026-12-18T03:10:00Z' },
        { name: 'Nude', playedAt: '2026-12-18T03:15:00Z' },
        { name: 'Weird Fishes / Arpeggi', playedAt: '2026-12-18T03:20:00Z' },
        { name: 'All I Need', playedAt: '2026-12-18T03:26:00Z' },
        { name: 'Reckoner', playedAt: '2026-12-18T03:35:00Z' },
        { name: 'Jigsaw Falling Into Place', playedAt: '2026-12-18T03:45:00Z' },
      ],
    },
  },
  {
    id: 'mock-letterboxd-1',
    source: 'letterboxd',
    category: 'movies',
    title: 'Past Lives',
    subtitle: '2023',
    rating: 4.5,
    occurredAt: '2026-12-17T05:20:00Z',
    url: 'https://letterboxd.com',
    imageUrl:
      'https://images.unsplash.com/photo-1489599849927-2ee91cede3ba?auto=format&fit=crop&w=500&q=80',
    notes:
      'Quietly devastating in the best way. That final two-minute walk down the East Village block says more without dialogue than most movies manage in two hours.',
    metadata: {
      filmYear: 2023,
      rewatch: true,
      watchedDate: '2026-12-16',
    },
  },
  {
    id: 'mock-bluesky-1',
    source: 'bluesky',
    category: 'social',
    title: 'Andy',
    subtitle: '@andy.bsky.social',
    occurredAt: '2026-12-16T20:15:00Z',
    url: 'https://bsky.app',
    imageUrl: null,
    notes:
      'Really enjoying moving my personal recs and training logs into one calm chronological feed. Having album listening sessions sit next to runs and movie notes feels way more human than five separate dashboards.',
    metadata: {
      handle: '@andy.bsky.social',
      authorName: 'Andy',
      likeCount: 14,
      repostCount: 2,
      replyCount: 3,
    },
  },
  {
    id: 'mock-listenbrainz-2',
    source: 'listenbrainz',
    category: 'music',
    title: 'Fred again..',
    subtitle: '3 albums · 5 plays',
    occurredAt: '2026-12-15T22:40:00Z',
    url: 'https://music.apple.com',
    imageUrl:
      'https://images.unsplash.com/photo-1470225620780-dba8ba36b745?auto=format&fit=crop&w=600&q=80',
    notes: null,
    metadata: {
      groupType: 'artist',
      playCount: 5,
      appleMusicUrl: 'https://music.apple.com',
      tracks: [
        {
          name: 'Delilah (pull me out of this)',
          album: 'Actual Life 3',
          playedAt: '2026-12-15T22:12:00Z',
        },
        {
          name: 'Marea (we’ve lost dancing)',
          album: 'Actual Life',
          playedAt: '2026-12-15T22:18:00Z',
        },
        {
          name: 'places to be',
          album: 'ten days',
          playedAt: '2026-12-15T22:25:00Z',
        },
        {
          name: 'adore u',
          album: 'ten days',
          playedAt: '2026-12-15T22:32:00Z',
        },
        {
          name: 'Clara (the night is dark)',
          album: 'Actual Life 3',
          playedAt: '2026-12-15T22:40:00Z',
        },
      ],
    },
  },
  {
    id: 'mock-intervals-2',
    source: 'intervals',
    category: 'fitness',
    title: 'Midweek Threshold Intervals',
    subtitle: 'Run',
    occurredAt: '2026-12-15T14:20:00Z',
    url: 'https://intervals.icu',
    imageUrl: null,
    notes: '3 × 10 min @ threshold with 3 min float jogs. Legs felt surprisingly snappy.',
    metadata: {
      sportType: 'Run',
      distanceMeters: 10450,
      movingTimeSecs: 2840,
      elevationGainMeters: 86,
      averageHr: 164,
      trainingLoad: 71,
      polyline: SAMPLE_TEMPO_POLYLINE,
    },
  },
  {
    id: 'mock-x-1',
    source: 'x',
    category: 'social',
    title: 'Andy',
    subtitle: '@andy',
    occurredAt: '2026-12-14T19:05:00Z',
    url: 'https://x.com',
    imageUrl: null,
    notes:
      'Intervals.icu + Garmin Connect is criminally underrated for anyone who wants clean access to their own GPS streams and recovery trends without fighting API walls.',
    metadata: {
      handle: '@andy',
      authorName: 'Andy',
      likeCount: 27,
      repostCount: 4,
      replyCount: 5,
    },
  },
  {
    id: 'mock-letterboxd-2',
    source: 'letterboxd',
    category: 'movies',
    title: 'Perfect Days',
    subtitle: '2023',
    rating: 5,
    occurredAt: '2026-12-13T04:10:00Z',
    url: 'https://letterboxd.com',
    imageUrl:
      'https://images.unsplash.com/photo-1517604931442-7e0c8ed2963c?auto=format&fit=crop&w=500&q=80',
    notes:
      'Koji Yakusho making cassettes, paperbacks, and sunlight through leaves feel like the richest life imaginable. Instant all-timer.',
    metadata: {
      filmYear: 2023,
      rewatch: false,
      watchedDate: '2026-12-12',
    },
  },
];

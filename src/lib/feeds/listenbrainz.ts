import type { DbFeedItem, MusicBlockTrack, NowPlayingData } from '../types';

function getEnv(key: string): string | undefined {
  return import.meta.env[key] ?? process.env[key];
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '')
    .slice(0, 64);
}

interface ListenBrainzTrackMetadata {
  artist_name?: string;
  track_name?: string;
  release_name?: string;
  additional_info?: {
    release_mbid?: string;
    recording_mbid?: string;
    origin_url?: string;
  };
  mbid_mapping?: {
    release_mbid?: string;
    caa_id?: number;
    caa_release_mbid?: string;
  };
}

interface ListenBrainzListen {
  listened_at?: number;
  playing_now?: boolean;
  track_metadata?: ListenBrainzTrackMetadata;
}

interface ListenBrainzResponse {
  payload?: {
    count?: number;
    playing_now?: boolean;
    listens?: ListenBrainzListen[];
  };
}

/**
 * Uses Apple's free, unauthenticated iTunes Search API to grab crisp 600x600
 * album art and a direct Apple Music link.
 */
async function lookupAppleMusicMetadata(
  artist: string,
  albumOrTrack: string,
  entity: 'album' | 'song' = 'album',
): Promise<{ artworkUrl: string | null; appleMusicUrl: string | null }> {
  try {
    const term = encodeURIComponent(`${artist} ${albumOrTrack}`.trim());
    const url = `https://itunes.apple.com/search?term=${term}&entity=${entity}&limit=1`;
    const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return { artworkUrl: null, appleMusicUrl: null };
    const data = (await res.json()) as {
      results?: Array<{
        artworkUrl100?: string;
        collectionViewUrl?: string;
        trackViewUrl?: string;
      }>;
    };
    const hit = data.results?.[0];
    if (!hit) return { artworkUrl: null, appleMusicUrl: null };
    const artworkUrl = hit.artworkUrl100
      ? hit.artworkUrl100.replace('100x100bb', '600x600bb')
      : null;
    const appleMusicUrl = hit.collectionViewUrl ?? hit.trackViewUrl ?? null;
    return { artworkUrl, appleMusicUrl };
  } catch {
    return { artworkUrl: null, appleMusicUrl: null };
  }
}

function getCoverArtArchiveUrl(meta?: ListenBrainzTrackMetadata): string | null {
  const caaRelease =
    meta?.mbid_mapping?.caa_release_mbid ??
    meta?.mbid_mapping?.release_mbid ??
    meta?.additional_info?.release_mbid;
  if (!caaRelease) return null;
  return `https://coverartarchive.org/release/${encodeURIComponent(caaRelease)}/front-500`;
}

/**
 * Reads live "Playing Now" from ListenBrainz's free, zero-auth public API,
 * falling back to the most recent completed listen if nothing is playing right now.
 */
export async function fetchNowPlaying(): Promise<NowPlayingData> {
  const username = getEnv('LISTENBRAINZ_USERNAME')?.trim();
  if (!username) {
    return { configured: false, isPlaying: false };
  }

  const encodedUser = encodeURIComponent(username);
  const profileUrl = `https://listenbrainz.org/user/${encodedUser}/`;

  // 1. Check live playing-now first
  const npRes = await fetch(
    `https://api.listenbrainz.org/1/user/${encodedUser}/playing-now`,
    {
      headers: { 'User-Agent': 'andyBlog/1.0 (+personal-feed)' },
      signal: AbortSignal.timeout(12000),
    },
  );

  let listen: ListenBrainzListen | undefined;
  let isPlaying = false;

  if (npRes.ok) {
    const npData = (await npRes.json()) as ListenBrainzResponse;
    if (npData.payload?.playing_now && npData.payload.listens?.[0]) {
      listen = npData.payload.listens[0];
      isPlaying = true;
    }
  }

  // 2. Fall back to most recent listen
  if (!listen) {
    const recentRes = await fetch(
      `https://api.listenbrainz.org/1/user/${encodedUser}/listens?count=1`,
      {
        headers: { 'User-Agent': 'andyBlog/1.0 (+personal-feed)' },
        signal: AbortSignal.timeout(12000),
      },
    );
    if (!recentRes.ok) {
      throw new Error(`ListenBrainz API error: HTTP ${recentRes.status}`);
    }
    const recentData = (await recentRes.json()) as ListenBrainzResponse;
    listen = recentData.payload?.listens?.[0];
  }

  const meta = listen?.track_metadata;
  if (!meta?.track_name) {
    return { configured: true, isPlaying: false };
  }

  const artist = meta.artist_name?.trim() || 'Unknown Artist';
  const album = meta.release_name?.trim() || '';
  const track = meta.track_name.trim();

  const itunes = await lookupAppleMusicMetadata(
    artist,
    album || track,
    album ? 'album' : 'song',
  );

  return {
    configured: true,
    isPlaying,
    track,
    artist,
    album: album || undefined,
    imageUrl: itunes.artworkUrl ?? getCoverArtArchiveUrl(meta),
    url: profileUrl,
    appleMusicUrl: itunes.appleMusicUrl,
    playedAt: listen?.listened_at
      ? new Date(listen.listened_at * 1000).toISOString()
      : null,
  };
}

/**
 * Groups an array of raw ListenBrainz listens into per-album / per-artist
 * Music Block DbFeedItems. Used by both regular sync and all-time backfill.
 */
export async function groupListenBrainzListensToBlocks(
  rawListens: ListenBrainzListen[],
  username: string,
  options?: {
    minTracks?: number;
    maxBlocks?: number;
    maxItunesLookups?: number;
  },
): Promise<DbFeedItem[]> {
  const minTracks = options?.minTracks ?? 2;
  const maxBlocks = options?.maxBlocks ?? 20;
  const maxItunesLookups = options?.maxItunesLookups ?? 20;
  const encodedUser = encodeURIComponent(username);

  const listens = rawListens.filter(
    (l) => Boolean(l.listened_at) && Boolean(l.track_metadata?.track_name),
  );

  interface RawListen {
    name: string;
    artist: string;
    album: string;
    fallbackArt: string | null;
    uts: number;
    dayKey: string;
  }

  const byDayArtist = new Map<string, RawListen[]>();

  for (const l of listens) {
    const uts = l.listened_at!;
    const dayKey = new Date(uts * 1000).toISOString().slice(0, 10);
    const meta = l.track_metadata!;
    const artist = (meta.artist_name ?? 'Unknown Artist').trim();
    const album = (meta.release_name ?? '').trim();
    const key = `${dayKey}::${slugify(artist)}`;

    const entry: RawListen = {
      name: meta.track_name!.trim(),
      artist,
      album,
      fallbackArt: getCoverArtArchiveUrl(meta),
      uts,
      dayKey,
    };

    const list = byDayArtist.get(key) ?? [];
    list.push(entry);
    byDayArtist.set(key, list);
  }

  interface CandidateBlock {
    externalId: string;
    groupType: 'album' | 'artist';
    title: string;
    subtitle: string;
    listens: RawListen[];
    artist: string;
    albumForLookup: string;
  }

  const blocks: CandidateBlock[] = [];

  for (const [, artistListens] of byDayArtist) {
    const dayKey = artistListens[0].dayKey;
    const artistName = artistListens[0].artist;

    const byAlbum = new Map<string, RawListen[]>();
    for (const s of artistListens) {
      const albumKey = s.album ? slugify(s.album) : '__no_album__';
      const list = byAlbum.get(albumKey) ?? [];
      list.push(s);
      byAlbum.set(albumKey, list);
    }

    const looseListens: RawListen[] = [];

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
        looseListens.push(...albumListens);
      }
    }

    if (looseListens.length >= minTracks) {
      const uniqueAlbums = new Set(
        looseListens.map((s) => s.album).filter(Boolean),
      );
      const albumHint =
        uniqueAlbums.size === 1
          ? [...uniqueAlbums][0]
          : looseListens[0].album || looseListens[0].name;

      blocks.push({
        externalId: `listenbrainz:${dayKey}:${slugify(artistName)}:artist`,
        groupType: uniqueAlbums.size === 1 ? 'album' : 'artist',
        title: uniqueAlbums.size === 1 ? [...uniqueAlbums][0] : artistName,
        subtitle:
          uniqueAlbums.size === 1
            ? artistName
            : `${uniqueAlbums.size || 1} albums · ${looseListens.length} plays`,
        listens: looseListens,
        artist: artistName,
        albumForLookup: albumHint,
      });
    }
  }

  blocks.sort(
    (a, b) =>
      Math.max(...b.listens.map((s) => s.uts)) -
      Math.max(...a.listens.map((s) => s.uts)),
  );
  const recentBlocks = maxBlocks > 0 ? blocks.slice(0, maxBlocks) : blocks;

  const profileUrl = `https://listenbrainz.org/user/${encodedUser}/`;
  const items: DbFeedItem[] = [];
  const itunesCache = new Map<
    string,
    { artworkUrl: string | null; appleMusicUrl: string | null }
  >();
  let itunesCalls = 0;

  for (const block of recentBlocks) {
    const sorted = [...block.listens].sort((a, b) => a.uts - b.uts);
    const latestUts = sorted[sorted.length - 1].uts;
    let imageUrl = sorted.find((s) => s.fallbackArt)?.fallbackArt ?? null;
    let appleMusicUrl: string | null = null;

    const cacheKey = `${block.artist.toLowerCase()}::${block.albumForLookup.toLowerCase()}`;
    const cached = itunesCache.get(cacheKey);
    if (cached) {
      if (cached.artworkUrl) imageUrl = cached.artworkUrl;
      appleMusicUrl = cached.appleMusicUrl;
    } else if (itunesCalls < maxItunesLookups) {
      itunesCalls++;
      const itunes = await lookupAppleMusicMetadata(
        block.artist,
        block.albumForLookup,
        block.groupType === 'album' ? 'album' : 'song',
      );
      itunesCache.set(cacheKey, itunes);
      if (itunes.artworkUrl) imageUrl = itunes.artworkUrl;
      appleMusicUrl = itunes.appleMusicUrl;
    }

    const seenTracks = new Set<string>();
    const uniqueTracks: MusicBlockTrack[] = [];
    for (const s of sorted) {
      const key = s.name.toLowerCase();
      if (!seenTracks.has(key)) {
        seenTracks.add(key);
        uniqueTracks.push({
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
        tracks: uniqueTracks.slice(0, 12),
        appleMusicUrl: appleMusicUrl ?? undefined,
      },
    });
  }

  return items;
}

/**
 * Fetches recent listens from ListenBrainz (no API key needed) and groups them
 * into clean per-album or per-artist Music Block posts per calendar day.
 */
export async function fetchListenBrainzMusicBlocks(): Promise<DbFeedItem[]> {
  const username = getEnv('LISTENBRAINZ_USERNAME')?.trim();
  if (!username) return [];

  const minTracks = Math.max(
    1,
    Number(getEnv('LISTENBRAINZ_MIN_TRACKS') ?? '2'),
  );
  const encodedUser = encodeURIComponent(username);

  const res = await fetch(
    `https://api.listenbrainz.org/1/user/${encodedUser}/listens?count=100`,
    {
      headers: { 'User-Agent': 'andyBlog/1.0 (+personal-feed)' },
      signal: AbortSignal.timeout(15000),
    },
  );

  if (!res.ok) {
    throw new Error(`ListenBrainz listens error: HTTP ${res.status}`);
  }

  const data = (await res.json()) as ListenBrainzResponse;
  return groupListenBrainzListensToBlocks(
    data.payload?.listens ?? [],
    username,
    { minTracks, maxBlocks: 20, maxItunesLookups: 20 },
  );
}

/**
 * Fetches a page of listens older than `maxTs` for all-time backfill.
 */
export async function fetchListenBrainzPage(
  username: string,
  maxTs?: number,
  count = 100,
): Promise<ListenBrainzListen[]> {
  const encodedUser = encodeURIComponent(username);
  const params = new URLSearchParams({ count: String(count) });
  if (maxTs) params.set('max_ts', String(maxTs));

  const res = await fetch(
    `https://api.listenbrainz.org/1/user/${encodedUser}/listens?${params.toString()}`,
    {
      headers: { 'User-Agent': 'andyBlog/1.0 (+personal-feed)' },
      signal: AbortSignal.timeout(15000),
    },
  );

  if (!res.ok) {
    throw new Error(`ListenBrainz page error: HTTP ${res.status}`);
  }

  const data = (await res.json()) as ListenBrainzResponse;
  return data.payload?.listens ?? [];
}

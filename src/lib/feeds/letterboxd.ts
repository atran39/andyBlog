import { XMLParser } from 'fast-xml-parser';
import type { DbFeedItem } from '../types';

function getEnv(key: string): string | undefined {
  return import.meta.env[key] ?? process.env[key];
}

function decodeEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&#x0*27;|&apos;/gi, "'");
}

function stripHtmlAndExtractPoster(html: string): {
  posterUrl: string | null;
  reviewText: string | null;
} {
  if (!html) return { posterUrl: null, reviewText: null };

  const imgMatch = html.match(/<img[^>]+src="([^"]+)"/i);
  const posterUrl = imgMatch?.[1] ?? null;

  // Strip poster paragraph and HTML tags to isolate the user's written review
  const withoutImages = html.replace(/<p>\s*<img[^>]*>\s*<\/p>/gi, '');
  const plain = withoutImages
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  // Letterboxd auto-generates "Watched on ..." when there is no written review
  if (!plain || /^Watched on /i.test(plain)) {
    return { posterUrl, reviewText: null };
  }

  return { posterUrl, reviewText: plain };
}

interface LetterboxdRssItem {
  title?: string;
  link?: string;
  guid?: string | { '#text'?: string };
  pubDate?: string;
  description?: string;
  'letterboxd:watchedDate'?: string;
  'letterboxd:rewatch'?: string;
  'letterboxd:memberLike'?: string;
  'letterboxd:filmTitle'?: string;
  'letterboxd:filmYear'?: number | string;
  'letterboxd:memberRating'?: number | string;
}

export async function fetchLetterboxdItems(): Promise<DbFeedItem[]> {
  const username = getEnv('LETTERBOXD_USERNAME');
  if (!username) return [];

  const rssUrl = `https://letterboxd.com/${encodeURIComponent(username)}/rss/`;
  const res = await fetch(rssUrl, {
    headers: { 'User-Agent': 'andyBlog/1.0 (+personal-feed)' },
    signal: AbortSignal.timeout(8000),
  });

  if (!res.ok) {
    throw new Error(`Letterboxd RSS error: HTTP ${res.status}`);
  }

  const xml = await res.text();
  const parser = new XMLParser({
    ignoreAttributes: false,
    trimValues: true,
  });

  const parsed = parser.parse(xml) as {
    rss?: { channel?: { item?: LetterboxdRssItem | LetterboxdRssItem[] } };
  };

  const rawItems = parsed.rss?.channel?.item;
  const list = Array.isArray(rawItems) ? rawItems : rawItems ? [rawItems] : [];

  const results: DbFeedItem[] = [];

  for (const item of list) {
    const filmTitle = item['letterboxd:filmTitle'];
    // Skip list entries without a filmTitle so movie cards stay clean
    if (!filmTitle) continue;

    const guid =
      typeof item.guid === 'string'
        ? item.guid
        : item.guid?.['#text'] ?? item.link ?? `${filmTitle}-${item.pubDate}`;

    const filmYear = item['letterboxd:filmYear']
      ? Number(item['letterboxd:filmYear'])
      : undefined;
    const memberRating = item['letterboxd:memberRating']
      ? Number(item['letterboxd:memberRating'])
      : null;
    const rewatch =
      String(item['letterboxd:rewatch'] ?? '').toLowerCase() === 'yes';
    const liked =
      String(item['letterboxd:memberLike'] ?? '').toLowerCase() === 'yes';
    const watchedDate = item['letterboxd:watchedDate'];

    const occurredAt = item.pubDate
      ? new Date(item.pubDate).toISOString()
      : watchedDate
        ? new Date(`${watchedDate}T12:00:00Z`).toISOString()
        : new Date().toISOString();

    const { posterUrl, reviewText } = stripHtmlAndExtractPoster(
      item.description ?? '',
    );

    results.push({
      source: 'letterboxd',
      external_id: guid,
      category: 'movies',
      title: decodeEntities(String(filmTitle)),
      subtitle: filmYear ? String(filmYear) : null,
      rating: memberRating,
      occurred_at: occurredAt,
      url: item.link ?? null,
      image_url: posterUrl,
      notes: reviewText,
      metadata: {
        filmYear,
        rewatch,
        ...(liked ? { liked: true } : {}),
        watchedDate,
      },
    });
  }

  return results;
}

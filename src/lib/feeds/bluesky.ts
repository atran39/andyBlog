import type { DbFeedItem, FeedItemMetadata } from '../types';

function getEnv(key: string): string | undefined {
  return import.meta.env[key] ?? process.env[key];
}

interface BskyEmbedImage {
  fullsize?: string;
  thumb?: string;
  alt?: string;
}

interface BskyEmbedExternal {
  uri?: string;
  title?: string;
  description?: string;
  thumb?: string;
}

interface BskyFeedEntry {
  reason?: { $type?: string };
  post: {
    uri: string;
    cid: string;
    author: {
      handle: string;
      displayName?: string;
      avatar?: string;
    };
    record: {
      text?: string;
      createdAt?: string;
    };
    embed?: {
      $type?: string;
      images?: BskyEmbedImage[];
      external?: BskyEmbedExternal;
      media?: {
        images?: BskyEmbedImage[];
        external?: BskyEmbedExternal;
      };
    };
    likeCount?: number;
    repostCount?: number;
    replyCount?: number;
  };
}

function buildBskyWebUrl(uri: string, handle: string): string {
  const parts = uri.split('/');
  const rkey = parts[parts.length - 1];
  return `https://bsky.app/profile/${encodeURIComponent(handle)}/post/${encodeURIComponent(rkey)}`;
}

/**
 * Fetches recent original posts from Bluesky's free, unauthenticated Public AppView API.
 */
export async function fetchBlueskyPage(
  limit = 20,
  cursor?: string,
): Promise<{ items: DbFeedItem[]; cursor?: string }> {
  let handle = getEnv('BLUESKY_HANDLE')?.replace(/^@/, '').trim();
  if (!handle) return { items: [] };
  if (!handle.includes('.') && !handle.startsWith('did:')) {
    handle = `${handle}.bsky.social`;
  }

  const params = new URLSearchParams({
    actor: handle,
    filter: 'posts_no_replies',
    limit: String(limit),
  });
  if (cursor) params.set('cursor', cursor);

  const url = `https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?${params.toString()}`;

  const res = await fetch(url, { signal: AbortSignal.timeout(12000) });
  if (!res.ok) {
    throw new Error(`Bluesky API error: HTTP ${res.status}`);
  }

  const data = (await res.json()) as { feed?: BskyFeedEntry[]; cursor?: string };
  const items: DbFeedItem[] = [];

  for (const entry of data.feed ?? []) {
    // Skip reposts so the feed stays focused on your own posts
    if (entry.reason?.$type?.includes('reasonRepost')) continue;

    const { post } = entry;
    const text = post.record.text?.trim() ?? '';
    const embedImages =
      post.embed?.images ?? post.embed?.media?.images ?? [];
    const external = post.embed?.external ?? post.embed?.media?.external;

    if (!text && embedImages.length === 0 && !external) continue;

    const images = embedImages
      .map((img) => ({
        url: img.fullsize ?? img.thumb ?? '',
        alt: img.alt ?? '',
      }))
      .filter((img) => Boolean(img.url));

    const metadata: FeedItemMetadata = {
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
    };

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
      url: buildBskyWebUrl(post.uri, post.author.handle),
      image_url: images[0]?.url ?? external?.thumb ?? null,
      notes: text || external?.title || null,
      metadata,
    });
  }

  return { items, cursor: data.cursor };
}

export async function fetchBlueskyItems(limit = 20): Promise<DbFeedItem[]> {
  const { items } = await fetchBlueskyPage(limit);
  return items;
}

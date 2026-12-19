import type { SupabaseClient } from '@supabase/supabase-js';
import type { DbFeedItem } from '../types';

function getEnv(key: string): string | undefined {
  return import.meta.env[key] ?? process.env[key];
}

interface XUserLookupResponse {
  data?: {
    id: string;
    name: string;
    username: string;
    profile_image_url?: string;
  };
}

interface XMedia {
  media_key: string;
  type: string;
  url?: string;
  preview_image_url?: string;
  alt_text?: string;
}

interface XTweet {
  id: string;
  text: string;
  created_at?: string;
  attachments?: { media_keys?: string[] };
  public_metrics?: {
    like_count?: number;
    retweet_count?: number;
    reply_count?: number;
  };
}

interface XTimelineResponse {
  data?: XTweet[];
  includes?: { media?: XMedia[] };
}

/**
 * Optional X (Twitter) API v2 connector.
 * Uses `since_id` from the newest synced tweet in Supabase so pay-per-use
 * credit usage stays minimal (only fetching brand-new posts).
 */
export async function fetchXItems(
  supabase: SupabaseClient,
): Promise<DbFeedItem[]> {
  const bearerToken = getEnv('X_BEARER_TOKEN');
  const username = getEnv('X_USERNAME')?.replace(/^@/, '').trim();
  if (!bearerToken || !username) return [];

  const headers = { Authorization: `Bearer ${bearerToken}` };

  // Look up latest synced X post ID so we only pay for new tweets via `since_id`
  const { data: latestRow } = await supabase
    .from('feed_items')
    .select('external_id')
    .eq('source', 'x')
    .order('occurred_at', { ascending: false })
    .limit(1)
    .maybeSingle<{ external_id: string }>();

  // Resolve user ID (or reuse X_USER_ID env var to skip the user lookup call)
  let userId = getEnv('X_USER_ID');
  let displayName = `@${username}`;
  let avatarUrl: string | undefined;

  if (!userId) {
    const userRes = await fetch(
      `https://api.x.com/2/users/by/username/${encodeURIComponent(
        username,
      )}?user.fields=profile_image_url,name`,
      { headers, signal: AbortSignal.timeout(8000) },
    );
    if (!userRes.ok) {
      throw new Error(`X user lookup error: HTTP ${userRes.status}`);
    }
    const userData = (await userRes.json()) as XUserLookupResponse;
    if (!userData.data?.id) {
      throw new Error(`X user @${username} not found`);
    }
    userId = userData.data.id;
    displayName = userData.data.name || `@${username}`;
    avatarUrl = userData.data.profile_image_url;
  }

  const params = new URLSearchParams({
    max_results: '10',
    exclude: 'retweets,replies',
    'tweet.fields': 'created_at,attachments,public_metrics',
    expansions: 'attachments.media_keys',
    'media.fields': 'url,preview_image_url,alt_text,type',
  });

  if (latestRow?.external_id && /^\d+$/.test(latestRow.external_id)) {
    params.set('since_id', latestRow.external_id);
  }

  const timelineRes = await fetch(
    `https://api.x.com/2/users/${encodeURIComponent(userId)}/tweets?${params.toString()}`,
    { headers, signal: AbortSignal.timeout(8000) },
  );

  if (!timelineRes.ok) {
    throw new Error(`X timeline error: HTTP ${timelineRes.status}`);
  }

  const timeline = (await timelineRes.json()) as XTimelineResponse;
  const mediaByKey = new Map<string, XMedia>();
  for (const m of timeline.includes?.media ?? []) {
    mediaByKey.set(m.media_key, m);
  }

  const items: DbFeedItem[] = [];
  for (const tweet of timeline.data ?? []) {
    const images = (tweet.attachments?.media_keys ?? [])
      .map((key) => mediaByKey.get(key))
      .filter((m): m is XMedia => Boolean(m && (m.url || m.preview_image_url)))
      .map((m) => ({
        url: m.url ?? m.preview_image_url ?? '',
        alt: m.alt_text ?? '',
      }));

    items.push({
      source: 'x',
      external_id: tweet.id,
      category: 'social',
      title: displayName,
      subtitle: `@${username}`,
      rating: null,
      occurred_at: tweet.created_at
        ? new Date(tweet.created_at).toISOString()
        : new Date().toISOString(),
      url: `https://x.com/${encodeURIComponent(username)}/status/${tweet.id}`,
      image_url: images[0]?.url ?? null,
      notes: tweet.text.trim(),
      metadata: {
        handle: `@${username}`,
        authorName: displayName,
        avatarUrl,
        images: images.length > 0 ? images : undefined,
        likeCount: tweet.public_metrics?.like_count ?? 0,
        repostCount: tweet.public_metrics?.retweet_count ?? 0,
        replyCount: tweet.public_metrics?.reply_count ?? 0,
      },
    });
  }

  return items;
}

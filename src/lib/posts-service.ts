import { getCollection } from 'astro:content';
import { getSupabaseAdminClient, getSupabasePublicClient } from './supabase';

export interface BlogPost {
  id: number | null;
  slug: string;
  title: string;
  description: string;
  body: string;
  tags: string[];
  draft: boolean;
  publishedAt: string; // ISO 8601
  updatedAt?: string;
  storage: 'db' | 'mdx';
}

interface DbPostRow {
  id: number;
  slug: string;
  title: string;
  description: string;
  body: string;
  tags: string[] | null;
  draft: boolean;
  published_at: string;
  updated_at: string;
}

export function slugifyPostTitle(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '')
    .slice(0, 80);
}

export function estimateReadTimeMinutes(body: string | undefined): number {
  const words = (body ?? '').trim().split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round(words / 220));
}

function mapDbRow(row: DbPostRow): BlogPost {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    description: row.description ?? '',
    body: row.body ?? '',
    tags: Array.isArray(row.tags) ? row.tags : [],
    draft: Boolean(row.draft),
    publishedAt: new Date(row.published_at).toISOString(),
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : undefined,
    storage: 'db',
  };
}

async function getMdxFallbackPosts(includeDrafts = false): Promise<BlogPost[]> {
  try {
    const entries = await getCollection('blog', ({ data }) =>
      includeDrafts ? true : !data.draft,
    );
    return entries.map((entry) => ({
      id: null,
      slug: entry.id,
      title: entry.data.title,
      description: entry.data.description,
      body: entry.body ?? '',
      tags: entry.data.tags ?? [],
      draft: Boolean(entry.data.draft),
      publishedAt: entry.data.pubDate.toISOString(),
      storage: 'mdx' as const,
    }));
  } catch {
    return [];
  }
}

/**
 * Loads all published posts from Supabase `public.posts` (single source of truth
 * when Supabase is configured, so drafting/deleting posts in /admin is reflected
 * immediately). Falls back to local MDX files only when Supabase is unconfigured.
 */
export async function getPublishedPosts(): Promise<BlogPost[]> {
  const supabase = getSupabasePublicClient();
  if (supabase) {
    try {
      const { data, error } = await supabase
        .from('posts')
        .select('id, slug, title, description, body, tags, draft, published_at, updated_at')
        .eq('draft', false)
        .order('published_at', { ascending: false })
        .order('id', { ascending: false });

      if (!error && data) {
        return (data as DbPostRow[]).map(mapDbRow);
      }
    } catch {
      // Fall through to local MDX fallback
    }
  }

  const mdxPosts = await getMdxFallbackPosts(false);
  return mdxPosts.sort(
    (a, b) =>
      new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime(),
  );
}

/**
 * Loads a single post by slug for `/blog/[slug]`.
 * Checks Supabase first (allowing drafts only when `includeDrafts` is true).
 * Falls back to local MDX files only when Supabase is unconfigured.
 */
export async function getPostBySlug(
  slug: string,
  options?: { includeDrafts?: boolean },
): Promise<BlogPost | null> {
  const includeDrafts = Boolean(options?.includeDrafts);
  const client = includeDrafts
    ? (getSupabaseAdminClient() ?? getSupabasePublicClient())
    : getSupabasePublicClient();

  if (client) {
    try {
      let query = client
        .from('posts')
        .select('id, slug, title, description, body, tags, draft, published_at, updated_at')
        .eq('slug', slug);
      if (!includeDrafts) {
        query = query.eq('draft', false);
      }
      const { data, error } = await query.maybeSingle<DbPostRow>();
      if (!error) {
        return data ? mapDbRow(data) : null;
      }
    } catch {
      // Fall through to MDX lookup
    }
  }

  const mdxPosts = await getMdxFallbackPosts(includeDrafts);
  return mdxPosts.find((p) => p.slug === slug) ?? null;
}

/**
 * Loads ALL posts (published + drafts) for `/admin`.
 */
export async function getAllPostsForAdmin(): Promise<BlogPost[]> {
  const supabase = getSupabaseAdminClient();
  if (supabase) {
    const { data, error } = await supabase
      .from('posts')
      .select('id, slug, title, description, body, tags, draft, published_at, updated_at')
      .order('published_at', { ascending: false })
      .order('id', { ascending: false });

    if (!error && data) {
      return (data as DbPostRow[]).map(mapDbRow);
    }
  }

  const mdxPosts = await getMdxFallbackPosts(true);
  return mdxPosts.sort(
    (a, b) =>
      new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime(),
  );
}

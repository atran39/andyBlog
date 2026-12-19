import type { DbFeedItem } from '../types';

function getEnv(key: string): string | undefined {
  return import.meta.env[key] ?? process.env[key];
}

const HARDCOVER_QUERY = `
  query GetRecentBooks($limit: Int!, $offset: Int!) {
    me {
      username
      user_books(
        where: { status_id: { _in: [2, 3] } }
        order_by: { updated_at: desc }
        limit: $limit
        offset: $offset
      ) {
        id
        status_id
        rating
        review_raw
        updated_at
        date_added
        book {
          id
          title
          slug
          pages
          image {
            url
          }
          contributions {
            author {
              name
            }
          }
        }
        user_book_reads(order_by: { finished_at: desc_nulls_first, started_at: desc }) {
          started_at
          finished_at
        }
      }
    }
  }
`;

interface HardcoverUserBook {
  id: number;
  status_id: number; // 2 = Currently Reading, 3 = Read
  rating?: number | null;
  review_raw?: string | null;
  updated_at?: string | null;
  date_added?: string | null;
  book?: {
    id: number;
    title: string;
    slug?: string | null;
    pages?: number | null;
    image?: { url?: string | null } | null;
    contributions?: Array<{ author?: { name?: string | null } | null }>;
  } | null;
  user_book_reads?: Array<{
    started_at?: string | null;
    finished_at?: string | null;
  }>;
}

interface HardcoverMe {
  username?: string;
  user_books?: HardcoverUserBook[];
}

interface HardcoverGraphQLResponse {
  data?: {
    me?: HardcoverMe | HardcoverMe[];
  };
  errors?: Array<{ message: string }>;
}

function toIsoDate(raw?: string | null): string | null {
  if (!raw) return null;
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T12:00:00Z` : raw;
  const dt = new Date(normalized);
  return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
}

/**
 * Fetches Currently Reading (status_id = 2) and Finished (status_id = 3) books
 * from Hardcover's free public GraphQL API.
 */
export async function fetchHardcoverBooks(options?: {
  limit?: number;
  offset?: number;
}): Promise<DbFeedItem[]> {
  const rawToken = getEnv('HARDCOVER_API_TOKEN')?.trim();
  if (!rawToken) return [];

  const limit = options?.limit ?? 40;
  const offset = options?.offset ?? 0;

  // Hardcover's UI copy button sometimes includes the "Bearer " prefix already
  const authHeader = /^bearer\s+/i.test(rawToken)
    ? rawToken
    : `Bearer ${rawToken}`;

  const res = await fetch('https://api.hardcover.app/v1/graphql', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: authHeader,
      'User-Agent': 'andyBlog/1.0 (+personal-feed)',
    },
    body: JSON.stringify({
      query: HARDCOVER_QUERY,
      variables: { limit, offset },
    }),
    signal: AbortSignal.timeout(15000),
  });

  if (!res.ok) {
    throw new Error(`Hardcover API error: HTTP ${res.status}`);
  }

  const json = (await res.json()) as HardcoverGraphQLResponse;
  if (json.errors?.length) {
    throw new Error(`Hardcover GraphQL error: ${json.errors[0].message}`);
  }

  const meRaw = json.data?.me;
  const me = Array.isArray(meRaw) ? meRaw[0] : meRaw;
  const books = me?.user_books ?? [];

  const items: DbFeedItem[] = [];

  for (const entry of books) {
    const book = entry.book;
    if (!book?.title) continue;

    const authors = (book.contributions ?? [])
      .map((c) => c.author?.name?.trim())
      .filter((name): name is string => Boolean(name));
    const uniqueAuthors = [...new Set(authors)].slice(0, 3);

    const shelf = entry.status_id === 2 ? 'currently-reading' : 'read';
    const latestRead = entry.user_book_reads?.[0];

    const occurredAt =
      (shelf === 'read' ? toIsoDate(latestRead?.finished_at) : null) ??
      toIsoDate(latestRead?.started_at) ??
      toIsoDate(entry.date_added) ??
      toIsoDate(entry.updated_at) ??
      new Date().toISOString();

    const bookUrl = book.slug
      ? `https://hardcover.app/books/${encodeURIComponent(book.slug)}`
      : 'https://hardcover.app';

    items.push({
      source: 'hardcover',
      external_id: `hardcover:${entry.id}`,
      category: 'books',
      title: book.title.trim(),
      subtitle: uniqueAuthors.join(', ') || null,
      rating:
        typeof entry.rating === 'number' && entry.rating > 0
          ? entry.rating
          : null,
      occurred_at: occurredAt,
      url: bookUrl,
      image_url: book.image?.url ?? null,
      notes: entry.review_raw?.trim() || null,
      metadata: {
        shelf,
        pages: book.pages ?? undefined,
        startedAt: latestRead?.started_at ?? undefined,
        finishedAt: latestRead?.finished_at ?? undefined,
      },
    });
  }

  return items;
}

import type { APIRoute } from 'astro';
import { isAdminAuthorized } from '../../../lib/admin-auth';
import { getSupabaseAdminClient } from '../../../lib/supabase';
import type { DbFeedItem } from '../../../lib/types';

/**
 * Minimal RFC-4180 CSV parser supporting quoted commas and embedded newlines.
 */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' && next === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i++;
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows;
}

function cleanIsbn(raw: string): string | null {
  const cleaned = raw.replace(/[^0-9Xx]/g, '');
  return cleaned.length >= 10 ? cleaned : null;
}

function parseGoodreadsDate(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Goodreads CSV dates look like YYYY/MM/DD
  const normalized = trimmed.replace(/\//g, '-');
  const parsed = new Date(`${normalized}T12:00:00Z`);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

export const POST: APIRoute = async ({ request, cookies }) => {
  if (!isAdminAuthorized(request, cookies)) {
    return new Response(JSON.stringify({ ok: false, error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const supabase = getSupabaseAdminClient();
  if (!supabase) {
    return new Response(
      JSON.stringify({ ok: false, error: 'Supabase admin client unavailable' }),
      { status: 500, headers: { 'Content-Type': 'application/json' } },
    );
  }

  const form = await request.formData();
  const csvFile = form.get('file');
  if (!(csvFile instanceof File) || csvFile.size === 0) {
    return new Response(
      JSON.stringify({ ok: false, error: 'Please upload a Goodreads CSV export file.' }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    );
  }

  const text = await csvFile.text();
  const rows = parseCsv(text);
  if (rows.length < 2) {
    return new Response(
      JSON.stringify({ ok: false, error: 'CSV file appears empty.' }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    );
  }

  const headers = rows[0].map((h) => h.trim());
  const idx = (name: string) => headers.indexOf(name);

  const bookIdIdx = idx('Book Id');
  const titleIdx = idx('Title');
  const authorIdx = idx('Author');
  const ratingIdx = idx('My Rating');
  const isbn13Idx = idx('ISBN13');
  const isbnIdx = idx('ISBN');
  const dateReadIdx = idx('Date Read');
  const dateAddedIdx = idx('Date Added');
  const shelfIdx = idx('Exclusive Shelf');
  const reviewIdx = idx('My Review');
  const pagesIdx = idx('Number of Pages');

  if (titleIdx === -1 || bookIdIdx === -1) {
    return new Response(
      JSON.stringify({
        ok: false,
        error: 'Not a recognized Goodreads export CSV (missing Book Id / Title columns).',
      }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    );
  }

  const items: DbFeedItem[] = [];

  for (const r of rows.slice(1)) {
    const shelf = (r[shelfIdx] ?? '').trim().toLowerCase();
    // Only import finished & currently-reading books into the stream (skip to-read backlog)
    if (shelf !== 'read' && shelf !== 'currently-reading') continue;

    const bookId = (r[bookIdIdx] ?? '').trim();
    const title = (r[titleIdx] ?? '').trim();
    if (!bookId || !title) continue;

    const author = (r[authorIdx] ?? '').trim() || null;
    const rawRating = Number(r[ratingIdx] ?? 0);
    const rating = rawRating > 0 ? rawRating : null;
    const isbn =
      cleanIsbn(r[isbn13Idx] ?? '') ?? cleanIsbn(r[isbnIdx] ?? '');
    const coverUrl = isbn
      ? `https://covers.openlibrary.org/b/isbn/${isbn}-M.jpg?default=false`
      : null;

    const occurredAt =
      parseGoodreadsDate(r[dateReadIdx] ?? '') ??
      parseGoodreadsDate(r[dateAddedIdx] ?? '') ??
      new Date().toISOString();

    const review = (r[reviewIdx] ?? '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .trim();
    const pages = Number(r[pagesIdx] ?? 0) || undefined;

    items.push({
      source: 'goodreads',
      external_id: `goodreads:${bookId}`,
      category: 'books',
      title,
      subtitle: author,
      rating,
      occurred_at: occurredAt,
      url: `https://www.goodreads.com/book/show/${bookId}`,
      image_url: coverUrl,
      notes: review || null,
      metadata: {
        shelf,
        isbn: isbn ?? undefined,
        pages,
      },
    });
  }

  if (items.length === 0) {
    return new Response(
      JSON.stringify({
        ok: true,
        importedCount: 0,
        message: 'No "read" or "currently-reading" books found in CSV.',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }

  const { error } = await supabase
    .from('feed_items')
    .upsert(items, { onConflict: 'source,external_id' });

  if (error) {
    return new Response(JSON.stringify({ ok: false, error: error.message }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  return new Response(
    JSON.stringify({ ok: true, importedCount: items.length }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
};

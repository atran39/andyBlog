export interface ParsedBeliSpot {
  name: string;
  rating: number | null;
  cuisine?: string;
  location?: string;
  priceTier?: string;
  spotType?: string;
  notes?: string;
  visitedDate?: string; // ISO string
  url?: string;
}

export function slugifyBeli(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '')
    .slice(0, 64);
}

export function buildBeliExternalId(name: string, location?: string): string {
  const n = slugifyBeli(name) || 'spot';
  const loc = slugifyBeli(location || '') || 'any';
  return `beli:${n}:${loc}`;
}

export function parseCsvRows(text: string): string[][] {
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

function parseRating(raw?: string | number | null): number | null {
  if (raw === null || raw === undefined) return null;
  const str = String(raw).trim();
  if (!str) return null;
  const match = str.match(/\b(10(?:\.0)?|\d\.\d|\d)\b/);
  if (!match) return null;
  const val = Number(match[1]);
  return Number.isFinite(val) && val >= 0 && val <= 10 ? val : null;
}

function parseDateSafe(raw?: string | null): string | undefined {
  if (!raw?.trim()) return undefined;
  const trimmed = raw.trim();
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
    ? `${trimmed}T12:00:00Z`
    : trimmed.replace(/\//g, '-');
  const d = new Date(normalized);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

function extractPriceTier(text: string): { priceTier?: string; rest: string } {
  const m = text.match(/(\${1,4})/);
  if (!m) return { rest: text.trim() };
  return {
    priceTier: m[1],
    rest: text.replace(m[1], '').replace(/^\s*[·|,|-]+\s*/, '').trim(),
  };
}

/**
 * Parses a Beli CSV export (flexible column matching for Beli support exports or custom CSVs).
 */
export function parseBeliCsv(csvText: string): ParsedBeliSpot[] {
  const rows = parseCsvRows(csvText);
  if (rows.length < 2) return [];

  const headers = rows[0].map((h) => h.trim().toLowerCase());
  const findCol = (candidates: string[]) =>
    headers.findIndex((h) => candidates.some((c) => h === c || h.includes(c)));

  const nameIdx = findCol(['restaurant', 'name', 'place', 'spot', 'title']);
  if (nameIdx === -1) return [];

  const ratingIdx = findCol(['score', 'rating', 'beli']);
  const cuisineIdx = findCol(['cuisine', 'category', 'food', 'type']);
  const locIdx = findCol(['neighborhood', 'location', 'city', 'address', 'area']);
  const priceIdx = findCol(['price']);
  const notesIdx = findCol(['notes', 'review', 'comment', 'dish', 'order']);
  const dateIdx = findCol(['date', 'visited', 'created', 'updated']);
  const urlIdx = findCol(['url', 'link', 'website', 'maps']);

  const spots: ParsedBeliSpot[] = [];

  for (const r of rows.slice(1)) {
    const name = (r[nameIdx] ?? '').trim();
    if (!name) continue;

    spots.push({
      name,
      rating: ratingIdx >= 0 ? parseRating(r[ratingIdx]) : null,
      cuisine: cuisineIdx >= 0 ? (r[cuisineIdx] ?? '').trim() || undefined : undefined,
      location: locIdx >= 0 ? (r[locIdx] ?? '').trim() || undefined : undefined,
      priceTier: priceIdx >= 0 ? (r[priceIdx] ?? '').trim() || undefined : undefined,
      notes: notesIdx >= 0 ? (r[notesIdx] ?? '').trim() || undefined : undefined,
      visitedDate: dateIdx >= 0 ? parseDateSafe(r[dateIdx]) : undefined,
      url: urlIdx >= 0 ? (r[urlIdx] ?? '').trim() || undefined : undefined,
    });
  }

  return spots;
}

/**
 * Parses either:
 * 1) Pipe-delimited quick-paste lines:
 *    `Tartine Manufactory | 9.4 | Bakery | Mission, SF | Morning bun`
 * 2) Raw iOS Live Text / Screenshot OCR copied from Beli's "Been" list or restaurant card.
 */
export function parseBeliText(rawText: string): ParsedBeliSpot[] {
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length === 0) return [];

  // Mode 1: Pipe-delimited quick paste (if >= 50% of lines contain '|')
  const pipeLines = lines.filter((l) => l.includes('|'));
  if (pipeLines.length > 0 && pipeLines.length >= lines.length / 2) {
    const spots: ParsedBeliSpot[] = [];
    for (const line of pipeLines) {
      const parts = line.split('|').map((p) => p.trim());
      const name = parts[0]?.replace(/^\d+[.)]\s*/, '').trim();
      if (!name) continue;

      const rating = parseRating(parts[1]);
      const { priceTier, rest: cuisineClean } = extractPriceTier(parts[2] ?? '');
      const location = parts[3] || undefined;
      const notes = parts.slice(4).join(' | ') || undefined;

      spots.push({
        name,
        rating,
        priceTier,
        cuisine: cuisineClean || undefined,
        location,
        notes,
      });
    }
    return spots;
  }

  // Mode 2: Beli Screenshot OCR / iOS Live Text heuristic parser
  // Filters common Beli UI chrome words and groups lines around score tokens (e.g., "9.2")
  const uiNoise = new Set([
    'been',
    'want to try',
    'recs',
    'bookmarks',
    'share',
    'ranked',
    'restaurants',
    'bars',
    'bakeries',
    'coffee & tea',
    'ice cream & dessert',
    'notes',
    'add note',
    'menu',
    'call',
    'directions',
    'reserve',
  ]);

  const cleanLines = lines.filter((l) => {
    const lower = l.toLowerCase();
    if (uiNoise.has(lower)) return false;
    if (/^\d{1,2}:\d{2}(\s?[ap]m)?$/i.test(l)) return false; // iOS status bar clock
    if (/^(5g|lte|wi-?fi|\d+%)$/i.test(l)) return false;
    return true;
  });

  const spots: ParsedBeliSpot[] = [];
  let current: Partial<ParsedBeliSpot> | null = null;

  const flush = () => {
    if (current?.name) {
      spots.push({
        name: current.name,
        rating: current.rating ?? null,
        cuisine: current.cuisine,
        location: current.location,
        priceTier: current.priceTier,
        notes: current.notes,
      });
    }
    current = null;
  };

  for (const line of cleanLines) {
    // Standalone Beli score like "9.4" or "8.7" or "10.0"
    const standaloneScore = line.match(/^(10(?:\.0)?|\d\.\d)$/);
    if (standaloneScore) {
      if (current) {
        current.rating = Number(standaloneScore[1]);
      }
      continue;
    }

    // Numbered Beli ranked row like "1. Tartine Manufactory" or "12. Burma Superstar"
    const numbered = line.match(/^\d{1,4}\.\s+(.+)$/);
    if (numbered) {
      flush();
      const rawName = numbered[1].trim();
      const trailingScore = rawName.match(/\s+(10(?:\.0)?|\d\.\d)$/);
      current = {
        name: trailingScore
          ? rawName.slice(0, -trailingScore[0].length).trim()
          : rawName,
        rating: trailingScore ? Number(trailingScore[1]) : null,
      };
      continue;
    }

    // Metadata line like "$$ · Japanese · Mission, SF" or "$$$ | Italian | SoHo"
    if (current && (line.includes('·') || line.includes('•') || /^\${1,4}\b/.test(line))) {
      const segments = line
        .split(/[·•|]/)
        .map((s) => s.trim())
        .filter(Boolean);
      for (const seg of segments) {
        if (/^\${1,4}$/.test(seg)) {
          current.priceTier = seg;
        } else if (!current.cuisine) {
          current.cuisine = seg;
        } else if (!current.location) {
          current.location = seg;
        }
      }
      continue;
    }

    // If no active spot yet, start one (handles single-restaurant screenshot OCR from Shortcuts!)
    if (!current) {
      const trailingScore = line.match(/\s+(10(?:\.0)?|\d\.\d)$/);
      current = {
        name: trailingScore
          ? line.slice(0, -trailingScore[0].length).trim()
          : line,
        rating: trailingScore ? Number(trailingScore[1]) : null,
      };
    } else if (!current.location && /,/.test(line) && line.length < 48) {
      current.location = line;
    } else if (!current.cuisine && line.length < 32 && !/\s{2,}/.test(line)) {
      current.cuisine = line;
    } else if (!current.notes) {
      current.notes = line;
    } else if (current.rating !== null && current.rating !== undefined) {
      // Already have a full spot with a rating — treat next substantial line as next spot
      flush();
      current = { name: line };
    }
  }

  flush();
  return spots;
}

# andyBlog

A personal blog and **single unified chronological feed** built with **Astro 5**, **Tailwind CSS v4**, **Supabase Postgres**, and **Vercel**.

## Integrated Feeds (Phase 1)

| Feed | Source | Auth | How it appears in the stream |
| :--- | :--- | :--- | :--- |
| **Writing** | `src/content/blog/*.mdx` | None (Git) | Editorial blog post cards linking to `/blog/[slug]` |
| **Fitness & Recovery** | **Intervals.icu** (linked to Garmin Connect) | Static API key | Workout stats, privacy-trimmed SVG GPS route map, and daily recovery header pill |
| **Workout Photos & Aura Cards** | **`/admin` → Supabase Storage** | `ADMIN_SECRET` | Attach photos directly to Intervals.icu workouts (preserved across syncs) |
| **Food** | **Beli** (via `/admin` or Apple Shortcut) | `ADMIN_SECRET` | Restaurant cards with Beli score badge, tasting notes, and photo |
| **Books** | **Hardcover** (GraphQL API) or **Goodreads** CSV import | Free API token / `ADMIN_SECRET` | Book cover, half-star rating, shelf badge, page count, and review |
| **Movies** | **Letterboxd** RSS | None (public) | Movie poster, star rating, rewatch badge, and review text |
| **Music** | **ListenBrainz** (Apple Music scrobbles) + free iTunes Search API | None (public) | Live **Now Playing** header + grouped **per-album / per-artist Music Blocks** |
| **Social** | **Bluesky** (free public API) & **X / Twitter** *(optional, `since_id`)* | None (Bluesky) / Bearer token (X) | Clean microblog cards with images and link previews |

*Phase 2 ready:* The `feed_items` table already supports `'beli'` (`food`) and `'goodreads'` (`books`).

## Local Development

```bash
npm install
cp .env.example .env
npm run dev
```

Open `http://localhost:4321`. Without `.env` keys, the site renders realistic preview data alongside your local MDX posts so you can customize styling right away.

## Deploying to Vercel + Supabase

1. **Create a Supabase project** and run [`supabase/schema.sql`](supabase/schema.sql) in the SQL Editor.
2. **Push this repo to GitHub** and import it into **Vercel**.
3. **Add Environment Variables** in Vercel (see `.env.example`—only add keys for the feeds you want active).
4. **Attach workout photos, Beli spots, or Goodreads CSVs:** Visit `https://your-site.vercel.app/admin` and sign in with `ADMIN_SECRET`.
5. **Enable 4-hour automatic syncs:** In GitHub repo Settings → Secrets and variables → Actions, add `SITE_URL` (e.g. `https://your-site.vercel.app`) and `CRON_SECRET`. The workflow in `.github/workflows/sync.yml` will automatically trigger `POST /api/sync` every 4 hours.

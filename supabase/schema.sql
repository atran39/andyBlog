-- ============================================================================
-- andyBlog — Supabase Postgres Schema
-- Run this in Supabase Dashboard -> SQL Editor (or via Supabase CLI/MCP)
-- Follows Supabase Postgres Best Practices:
--   * bigint identity PKs, text + check constraints, timestamptz, jsonb
--   * Composite indexes aligned with unified & filtered feed queries
--   * Strict Row Level Security (RLS) with locked oauth_tokens table
-- ============================================================================

-- 1. Unified chronological feed & recs table (Phase 1 + Phase 2 ready)
create table if not exists public.feed_items (
  id bigint generated always as identity primary key,
  source text not null check (
    source in ('listenbrainz', 'lastfm', 'letterboxd', 'intervals', 'strava', 'bluesky', 'x', 'beli', 'hardcover')
  ),
  external_id text not null,
  category text not null check (
    category in ('music', 'movies', 'fitness', 'social', 'food', 'books')
  ),
  title text not null,
  subtitle text,
  rating numeric(4, 2),
  occurred_at timestamptz not null,
  url text,
  image_url text,
  notes text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  constraint feed_items_source_external_id_key unique (source, external_id)
);

-- Unified chronological stream: ORDER BY occurred_at DESC, id DESC
create index if not exists feed_items_occurred_at_idx
  on public.feed_items (occurred_at desc, id desc);

-- Category-filtered stream: WHERE category = $1 ORDER BY occurred_at DESC, id DESC
create index if not exists feed_items_category_occurred_at_idx
  on public.feed_items (category, occurred_at desc, id desc);

-- Per-source sync cursor lookup (e.g., X since_id, latest Intervals activity)
create index if not exists feed_items_source_occurred_at_idx
  on public.feed_items (source, occurred_at desc);

-- 2. Daily wellness & training load metrics (Garmin Connect via Intervals.icu)
create table if not exists public.daily_metrics (
  date date primary key,
  sleep_secs integer,
  resting_hr integer,
  hrv numeric(6, 2),
  ctl numeric(6, 2),
  atl numeric(6, 2),
  readiness numeric(6, 2),
  metadata jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

-- 3. OAuth token storage (e.g., Strava photo enrichment refresh token rotation)
create table if not exists public.oauth_tokens (
  provider text primary key check (provider in ('strava')),
  access_token text not null,
  refresh_token text not null,
  expires_at bigint not null,
  updated_at timestamptz not null default now()
);

-- Automatic updated_at trigger
create or replace function public.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists set_feed_items_updated_at on public.feed_items;
create trigger set_feed_items_updated_at
  before update on public.feed_items
  for each row execute function public.set_updated_at();

drop trigger if exists set_daily_metrics_updated_at on public.daily_metrics;
create trigger set_daily_metrics_updated_at
  before update on public.daily_metrics
  for each row execute function public.set_updated_at();

drop trigger if exists set_oauth_tokens_updated_at on public.oauth_tokens;
create trigger set_oauth_tokens_updated_at
  before update on public.oauth_tokens
  for each row execute function public.set_updated_at();

-- ============================================================================
-- Row Level Security (RLS)
-- ============================================================================
alter table public.feed_items enable row level security;
alter table public.daily_metrics enable row level security;
alter table public.oauth_tokens enable row level security;

-- Public read-only access for feed_items and daily_metrics
-- Writes happen exclusively via server-side service_role key inside /api/sync
drop policy if exists "Public can read feed_items" on public.feed_items;
create policy "Public can read feed_items"
  on public.feed_items
  for select
  to anon, authenticated
  using (true);

drop policy if exists "Public can read daily_metrics" on public.daily_metrics;
create policy "Public can read daily_metrics"
  on public.daily_metrics
  for select
  to anon, authenticated
  using (true);

-- Explicit Data API table privileges (defense-in-depth alongside RLS)
grant select on public.feed_items to anon, authenticated;
grant select on public.daily_metrics to anon, authenticated;
revoke all on public.oauth_tokens from anon, authenticated;

-- 4. Admin-editable blog posts (Markdown, rendered in unified feed & /blog/[slug])
create table if not exists public.posts (
  id bigint generated always as identity primary key,
  slug text not null unique,
  title text not null,
  description text not null default '',
  body text not null default '',
  tags text[] not null default '{}'::text[],
  draft boolean not null default false,
  published_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists posts_published_at_idx
  on public.posts (draft, published_at desc, id desc);

drop trigger if exists set_posts_updated_at on public.posts;
create trigger set_posts_updated_at
  before update on public.posts
  for each row execute function public.set_updated_at();

alter table public.posts enable row level security;

drop policy if exists "Public can read published posts" on public.posts;
create policy "Public can read published posts"
  on public.posts
  for select
  to anon, authenticated
  using (not draft);

grant select on public.posts to anon, authenticated;

-- Fast aggregated YYYY-MM buckets for the right-side timeline scrubber
create or replace function public.get_timeline_months(p_category text default null)
returns table (ym text, entry_count integer)
language sql
stable
security invoker
set search_path = ''
as $$
  select
    to_char(occurred_at at time zone 'UTC', 'YYYY-MM') as ym,
    count(*)::integer as entry_count
  from public.feed_items
  where p_category is null or category = p_category
  group by 1
  order by 1 desc;
$$;

grant execute on function public.get_timeline_months(text) to anon, authenticated;

-- Pick a uniformly random populated day (Pacific timezone) for "I'm Feeling Lucky"
create or replace function public.get_random_day(
  p_category text default null,
  p_liked_only boolean default false,
  p_exclude_day text default null
)
returns text
language sql
volatile
security invoker
set search_path = ''
as $$
  select day_key
  from (
    select distinct
      to_char(occurred_at at time zone 'America/Los_Angeles', 'YYYY-MM-DD') as day_key
    from public.feed_items
    where (p_category is null or category = p_category)
      and (not p_liked_only or (metadata->>'liked') = 'true')
  ) d
  where p_exclude_day is null or d.day_key <> p_exclude_day
  order by random()
  limit 1;
$$;

grant execute on function public.get_random_day(text, boolean, text) to anon, authenticated;

-- Explicitly no anon/authenticated policies on oauth_tokens:
-- locked down completely so only service_role (server-side) can read/write tokens.

-- ============================================================================
-- Storage Bucket for Workout Photos, Aura Graphics & Food Photos
-- ============================================================================
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'feed-media',
  'feed-media',
  true,
  10485760,
  array['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif']
)
on conflict (id) do nothing;

drop policy if exists "Public can read feed-media" on storage.objects;
create policy "Public can read feed-media"
  on storage.objects
  for select
  to anon, authenticated
  using (bucket_id = 'feed-media');

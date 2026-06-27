-- The Studio — Supabase schema
-- Safe to re-run: tables use IF NOT EXISTS, buckets use ON CONFLICT DO NOTHING,
-- policies are dropped before creation so the file is fully idempotent.
--
-- Multi-podcast model: each podcast is an independent show with its own
-- world / cast / locations / episodes / history / audio library. A storage
-- prefix on the podcasts row keeps existing (single-show) storage files at
-- their flat paths while new podcasts get namespaced paths.

create extension if not exists "pgcrypto";

-- One row per podcast. storage_prefix is '' for the legacy default podcast
-- (so existing flat storage paths keep working) and '<podcast_id>/' for any
-- podcast created via the app.
create table if not exists public.podcasts (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  storage_prefix text not null default '',
  sort_order int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Seed a Default Podcast on first run so existing rows have somewhere to land.
insert into public.podcasts (id, name, storage_prefix, sort_order)
select gen_random_uuid(), 'Default Podcast', '', 0
where not exists (select 1 from public.podcasts);

-- One row per podcast holding world / settings / seed.
-- cast, locations, and history live in their own tables below.
create table if not exists public.studio_state (
  id int check (id = 1),
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

-- Cast members — one row per character per podcast, ordered by sort_order.
create table if not exists public.characters (
  id text,
  name text,
  persona text,
  quirks text,
  relationships text,
  voice_id text,
  stability double precision,
  similarity_boost double precision,
  style double precision,
  audition_sides text,
  portrait_prompt text,
  portrait_key text,
  sort_order int not null default 0,
  updated_at timestamptz not null default now()
);

-- Locations — one row per location per podcast; soundstage config as JSONB.
create table if not exists public.locations (
  id text,
  name text,
  description text,
  ambience text,
  signature_sounds text,
  soundstage jsonb,
  sort_order int not null default 0,
  updated_at timestamptz not null default now()
);

-- Episode history — one row per past episode summary, per podcast.
create table if not exists public.episode_history (
  episode_number int,
  title text,
  summary text,
  updated_at timestamptz not null default now()
);

-- Episode library metadata (full records live in the `episodes` storage bucket).
create table if not exists public.episodes (
  id text,
  title text,
  logline text,
  saved_at bigint,
  duration double precision,
  size_mb double precision,
  updated_at timestamptz not null default now()
);

-- Audio clip library: one row per unique generated ElevenLabs clip per podcast.
create table if not exists public.audio_library (
  id text,
  type text not null,
  prompt text,
  text text,
  voice_id text,
  model text,
  duration_seconds double precision,
  label text,
  storage_path text not null,
  created_at timestamptz not null default now()
);

-- ─── podcast_id columns + backfill ─────────────────────────────────────────
alter table public.studio_state    add column if not exists podcast_id uuid references public.podcasts(id) on delete cascade;
alter table public.characters      add column if not exists podcast_id uuid references public.podcasts(id) on delete cascade;
alter table public.locations       add column if not exists podcast_id uuid references public.podcasts(id) on delete cascade;
alter table public.episode_history add column if not exists podcast_id uuid references public.podcasts(id) on delete cascade;
alter table public.episodes        add column if not exists podcast_id uuid references public.podcasts(id) on delete cascade;
alter table public.audio_library   add column if not exists podcast_id uuid references public.podcasts(id) on delete cascade;

-- Backfill any rows that predate multi-podcast support onto the default podcast
-- (the oldest row, which is the one we seeded above on first run).
update public.studio_state    set podcast_id = (select id from public.podcasts order by created_at limit 1) where podcast_id is null;
update public.characters      set podcast_id = (select id from public.podcasts order by created_at limit 1) where podcast_id is null;
update public.locations       set podcast_id = (select id from public.podcasts order by created_at limit 1) where podcast_id is null;
update public.episode_history set podcast_id = (select id from public.podcasts order by created_at limit 1) where podcast_id is null;
update public.episodes        set podcast_id = (select id from public.podcasts order by created_at limit 1) where podcast_id is null;
update public.audio_library   set podcast_id = (select id from public.podcasts order by created_at limit 1) where podcast_id is null;

alter table public.studio_state    alter column podcast_id set not null;
alter table public.characters      alter column podcast_id set not null;
alter table public.locations       alter column podcast_id set not null;
alter table public.episode_history alter column podcast_id set not null;
alter table public.episodes        alter column podcast_id set not null;
alter table public.audio_library   alter column podcast_id set not null;

-- ─── Primary keys: compound on (podcast_id, …) so ids can repeat per show ──
-- studio_state used to be a single row keyed by id=1; key by podcast_id now.
alter table public.studio_state    drop constraint if exists studio_state_pkey;
alter table public.characters      drop constraint if exists characters_pkey;
alter table public.locations       drop constraint if exists locations_pkey;
alter table public.episode_history drop constraint if exists episode_history_pkey;
alter table public.episodes        drop constraint if exists episodes_pkey;
alter table public.audio_library   drop constraint if exists audio_library_pkey;

alter table public.studio_state    add constraint studio_state_pkey    primary key (podcast_id);
alter table public.characters      add constraint characters_pkey      primary key (podcast_id, id);
alter table public.locations       add constraint locations_pkey       primary key (podcast_id, id);
alter table public.episode_history add constraint episode_history_pkey primary key (podcast_id, episode_number);
alter table public.episodes        add constraint episodes_pkey        primary key (podcast_id, id);
alter table public.audio_library   add constraint audio_library_pkey   primary key (podcast_id, id);

-- studio_state.id is residual after the PK switch — drop the legacy column
-- and its single-row check constraint together so re-runs are idempotent.
alter table public.studio_state drop column if exists id;

-- ─── RLS ───────────────────────────────────────────────────────────────────
-- Any signed-in user gets full access; no public/anonymous access.
alter table public.podcasts        enable row level security;
alter table public.studio_state    enable row level security;
alter table public.episodes        enable row level security;
alter table public.audio_library   enable row level security;
alter table public.characters      enable row level security;
alter table public.locations       enable row level security;
alter table public.episode_history enable row level security;

drop policy if exists "authenticated all" on public.podcasts;
create policy "authenticated all" on public.podcasts
  for all to authenticated using (true) with check (true);

drop policy if exists "authenticated all" on public.studio_state;
create policy "authenticated all" on public.studio_state
  for all to authenticated using (true) with check (true);

drop policy if exists "authenticated all" on public.characters;
create policy "authenticated all" on public.characters
  for all to authenticated using (true) with check (true);

drop policy if exists "authenticated all" on public.locations;
create policy "authenticated all" on public.locations
  for all to authenticated using (true) with check (true);

drop policy if exists "authenticated all" on public.episode_history;
create policy "authenticated all" on public.episode_history
  for all to authenticated using (true) with check (true);

drop policy if exists "authenticated all" on public.episodes;
create policy "authenticated all" on public.episodes
  for all to authenticated using (true) with check (true);

drop policy if exists "authenticated select audio_library" on public.audio_library;
create policy "authenticated select audio_library" on public.audio_library
  for select to authenticated using (true);

drop policy if exists "authenticated insert audio_library" on public.audio_library;
create policy "authenticated insert audio_library" on public.audio_library
  for insert to authenticated with check (true);

-- Private storage bucket for full episode records (JSON incl. audio stems).
insert into storage.buckets (id, name, public)
values ('episodes', 'episodes', false)
on conflict (id) do nothing;

drop policy if exists "authenticated select episodes" on storage.objects;
create policy "authenticated select episodes" on storage.objects
  for select to authenticated using (bucket_id = 'episodes');

drop policy if exists "authenticated insert episodes" on storage.objects;
create policy "authenticated insert episodes" on storage.objects
  for insert to authenticated with check (bucket_id = 'episodes');

drop policy if exists "authenticated update episodes" on storage.objects;
create policy "authenticated update episodes" on storage.objects
  for update to authenticated using (bucket_id = 'episodes') with check (bucket_id = 'episodes');

drop policy if exists "authenticated delete episodes" on storage.objects;
create policy "authenticated delete episodes" on storage.objects
  for delete to authenticated using (bucket_id = 'episodes');

-- Private storage bucket for location soundstage audio banks (JSON incl. sound stems).
insert into storage.buckets (id, name, public)
values ('soundstages', 'soundstages', false)
on conflict (id) do nothing;

drop policy if exists "authenticated select soundstages" on storage.objects;
create policy "authenticated select soundstages" on storage.objects
  for select to authenticated using (bucket_id = 'soundstages');

drop policy if exists "authenticated insert soundstages" on storage.objects;
create policy "authenticated insert soundstages" on storage.objects
  for insert to authenticated with check (bucket_id = 'soundstages');

drop policy if exists "authenticated update soundstages" on storage.objects;
create policy "authenticated update soundstages" on storage.objects
  for update to authenticated using (bucket_id = 'soundstages') with check (bucket_id = 'soundstages');

drop policy if exists "authenticated delete soundstages" on storage.objects;
create policy "authenticated delete soundstages" on storage.objects
  for delete to authenticated using (bucket_id = 'soundstages');

-- Private storage bucket for cast portraits (one PNG per character).
insert into storage.buckets (id, name, public)
values ('portraits', 'portraits', false)
on conflict (id) do nothing;

drop policy if exists "authenticated select portraits" on storage.objects;
create policy "authenticated select portraits" on storage.objects
  for select to authenticated using (bucket_id = 'portraits');

drop policy if exists "authenticated insert portraits" on storage.objects;
create policy "authenticated insert portraits" on storage.objects
  for insert to authenticated with check (bucket_id = 'portraits');

drop policy if exists "authenticated update portraits" on storage.objects;
create policy "authenticated update portraits" on storage.objects
  for update to authenticated using (bucket_id = 'portraits') with check (bucket_id = 'portraits');

drop policy if exists "authenticated delete portraits" on storage.objects;
create policy "authenticated delete portraits" on storage.objects
  for delete to authenticated using (bucket_id = 'portraits');

-- Private storage bucket for individual MP3 clips (content-addressed, immutable).
insert into storage.buckets (id, name, public)
values ('audio_clips', 'audio_clips', false)
on conflict (id) do nothing;

drop policy if exists "authenticated select audio_clips" on storage.objects;
create policy "authenticated select audio_clips" on storage.objects
  for select to authenticated using (bucket_id = 'audio_clips');

drop policy if exists "authenticated insert audio_clips" on storage.objects;
create policy "authenticated insert audio_clips" on storage.objects
  for insert to authenticated with check (bucket_id = 'audio_clips');

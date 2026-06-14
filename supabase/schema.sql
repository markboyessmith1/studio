-- The Studio — Supabase schema
-- Safe to re-run: tables use IF NOT EXISTS, buckets use ON CONFLICT DO NOTHING,
-- policies are dropped before creation so the file is fully idempotent.

-- Single shared row holding world / settings / seed only.
-- cast, locations, and history live in their own tables below.
create table if not exists public.studio_state (
  id int primary key check (id = 1),
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
insert into public.studio_state (id, data) values (1, '{}') on conflict do nothing;

-- Cast members — one row per character, ordered by sort_order.
create table if not exists public.characters (
  id text primary key,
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

-- Locations — one row per location; soundstage config stored as JSONB.
create table if not exists public.locations (
  id text primary key,
  name text,
  description text,
  ambience text,
  signature_sounds text,
  soundstage jsonb,
  sort_order int not null default 0,
  updated_at timestamptz not null default now()
);

-- Episode history — one row per past episode summary.
create table if not exists public.episode_history (
  episode_number int primary key,
  title text,
  summary text,
  updated_at timestamptz not null default now()
);

-- Episode library metadata (full records live in the `episodes` storage bucket).
create table if not exists public.episodes (
  id text primary key,
  title text,
  logline text,
  saved_at bigint,
  duration double precision,
  size_mb double precision,
  updated_at timestamptz not null default now()
);

-- Audio clip library: one row per unique generated ElevenLabs clip.
-- Keyed by the same content-hash (soundSig / dialogueSig) used in the app.
create table if not exists public.audio_library (
  id text primary key,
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

-- Any signed-in user gets full access; no public/anonymous access.
alter table public.studio_state enable row level security;
alter table public.episodes enable row level security;
alter table public.audio_library enable row level security;
alter table public.characters enable row level security;
alter table public.locations enable row level security;
alter table public.episode_history enable row level security;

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

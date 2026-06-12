-- The Studio — Supabase schema
-- Run this once in the Supabase SQL editor (Dashboard → SQL Editor → New query).

-- Single shared row holding world / cast / locations / settings / episode history.
create table if not exists public.studio_state (
  id int primary key check (id = 1),
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
insert into public.studio_state (id, data) values (1, '{}') on conflict do nothing;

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

-- Any signed-in user gets full access; no public/anonymous access.
alter table public.studio_state enable row level security;
alter table public.episodes enable row level security;

create policy "authenticated all" on public.studio_state
  for all to authenticated using (true) with check (true);
create policy "authenticated all" on public.episodes
  for all to authenticated using (true) with check (true);

-- Private storage bucket for full episode records (JSON incl. audio stems).
insert into storage.buckets (id, name, public)
values ('episodes', 'episodes', false)
on conflict (id) do nothing;

create policy "authenticated select episodes" on storage.objects
  for select to authenticated using (bucket_id = 'episodes');
create policy "authenticated insert episodes" on storage.objects
  for insert to authenticated with check (bucket_id = 'episodes');
create policy "authenticated update episodes" on storage.objects
  for update to authenticated using (bucket_id = 'episodes') with check (bucket_id = 'episodes');
create policy "authenticated delete episodes" on storage.objects
  for delete to authenticated using (bucket_id = 'episodes');

-- Site360 database setup. Paste this whole file into Supabase > SQL Editor > New query > Run.
-- Safe to run once on a new project.
-- Roles: pending (waiting for approval) / viewer / editor / owner.
-- The FIRST person who signs up becomes the owner. Everyone after starts as pending.

-- 1. People
create table if not exists public.profiles (
  id uuid primary key references auth.users on delete cascade,
  email text,
  role text not null default 'pending' check (role in ('pending','viewer','editor','owner')),
  created_at timestamptz not null default now()
);

create or replace function public.my_role() returns text
language sql stable security definer set search_path = public as $$
  select role from public.profiles where id = auth.uid()
$$;

create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, email, role)
  values (new.id, new.email,
          case when exists (select 1 from public.profiles where role = 'owner') then 'pending' else 'owner' end);
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

alter table public.profiles enable row level security;
drop policy if exists profiles_read on public.profiles;
create policy profiles_read on public.profiles for select
  using (id = auth.uid() or public.my_role() = 'owner');
drop policy if exists profiles_owner_update on public.profiles;
create policy profiles_owner_update on public.profiles for update
  using (public.my_role() = 'owner' and id <> auth.uid())
  with check (role in ('pending','viewer','editor'));

-- 2. Site visits
create table if not exists public.sites (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  visit_date date,
  notes text,
  created_by uuid default auth.uid() references auth.users on delete set null,
  created_at timestamptz not null default now()
);

-- 3. 360 photos
create table if not exists public.photos (
  id uuid primary key default gen_random_uuid(),
  site_id uuid not null references public.sites on delete cascade,
  path text not null,
  thumb_path text not null,
  title text,
  note text,
  lat double precision,
  lng double precision,
  heading real not null default 0,
  taken_at timestamptz,
  width int,
  height int,
  created_by uuid default auth.uid() references auth.users on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists photos_site_idx on public.photos (site_id);

alter table public.sites  enable row level security;
alter table public.photos enable row level security;

do $$
declare t text;
begin
  foreach t in array array['sites','photos'] loop
    execute format('drop policy if exists %1$s_read on public.%1$s', t);
    execute format('create policy %1$s_read on public.%1$s for select using (public.my_role() in (''viewer'',''editor'',''owner''))', t);
    execute format('drop policy if exists %1$s_insert on public.%1$s', t);
    execute format('create policy %1$s_insert on public.%1$s for insert with check (public.my_role() in (''editor'',''owner''))', t);
    execute format('drop policy if exists %1$s_update on public.%1$s', t);
    execute format('create policy %1$s_update on public.%1$s for update using (public.my_role() in (''editor'',''owner''))', t);
    execute format('drop policy if exists %1$s_delete on public.%1$s', t);
    execute format('create policy %1$s_delete on public.%1$s for delete using (public.my_role() in (''editor'',''owner''))', t);
  end loop;
end $$;

-- Let logged-in users reach the tables through the API (the rules above still decide what they see).
grant usage on schema public to anon, authenticated;
grant select, update on public.profiles to authenticated;
grant select, insert, update, delete on public.sites, public.photos to authenticated;
grant execute on function public.my_role() to anon, authenticated;

-- 4. Private photo storage (not public: only approved, logged-in people can load photos)
insert into storage.buckets (id, name, public, file_size_limit)
values ('panos', 'panos', false, 52428800)
on conflict (id) do nothing;

drop policy if exists panos_read on storage.objects;
create policy panos_read on storage.objects for select
  using (bucket_id = 'panos' and public.my_role() in ('viewer','editor','owner'));
drop policy if exists panos_insert on storage.objects;
create policy panos_insert on storage.objects for insert
  with check (bucket_id = 'panos' and public.my_role() in ('editor','owner'));
drop policy if exists panos_update on storage.objects;
create policy panos_update on storage.objects for update
  using (bucket_id = 'panos' and public.my_role() in ('editor','owner'));
drop policy if exists panos_delete on storage.objects;
create policy panos_delete on storage.objects for delete
  using (bucket_id = 'panos' and public.my_role() in ('editor','owner'));

-- 2026-12-21: start view (which way a photo opens), in degrees
alter table public.photos add column if not exists start_view real not null default 0;

-- 2026-12-21: live updates (every open page sees pin moves, edits and uploads)
alter publication supabase_realtime add table public.photos;

-- 2026-12-21: view-only share links (one secret link per site, no login)
alter table public.sites add column if not exists share_token uuid unique;
create or replace function public.shared_site(t uuid) returns json
  language sql stable security definer set search_path = public as $$
  select case when s.id is null then null else json_build_object(
    'site', json_build_object('id', s.id, 'name', s.name, 'visit_date', s.visit_date),
    'photos', coalesce((select json_agg(json_build_object('id', p.id, 'site_id', p.site_id, 'path', p.path, 'thumb_path', p.thumb_path,
        'title', p.title, 'note', p.note, 'lat', p.lat, 'lng', p.lng, 'heading', p.heading, 'start_view', p.start_view,
        'taken_at', p.taken_at, 'created_at', p.created_at) order by p.created_at) from public.photos p where p.site_id = s.id), '[]'::json))
  end from (select null) x left join public.sites s on s.share_token = t and t is not null;
$$;
create or replace function public.is_shared_site(sid text) returns boolean
  language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.sites where id::text = sid and share_token is not null);
$$;
grant execute on function public.shared_site(uuid) to anon, authenticated;
grant execute on function public.is_shared_site(text) to anon, authenticated;
drop policy if exists panos_shared_read on storage.objects;
create policy panos_shared_read on storage.objects for select to anon
  using (bucket_id = 'panos' and public.is_shared_site((storage.foldername(name))[1]));

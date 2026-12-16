-- Hollow Milo: cloud save table.
-- Run once in Supabase -> SQL Editor. Safe to re-run (everything is idempotent).
--
-- One row per player. `data` is the whole save document that js/game.js builds
-- (see README "Player data"): coins, heroes, completed levels, settings, gacha, metro.

create table if not exists public.player_saves (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  data       jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Guard rails: the save must be a JSON object and must not be absurdly large.
alter table public.player_saves drop constraint if exists player_saves_data_is_object;
alter table public.player_saves add constraint player_saves_data_is_object
  check (jsonb_typeof(data) = 'object' and octet_length(data::text) < 512000);

-- The server (not the client clock) stamps every write.
create or replace function public.touch_player_save()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists player_saves_touch on public.player_saves;
create trigger player_saves_touch
  before insert or update on public.player_saves
  for each row execute function public.touch_player_save();

alter table public.player_saves enable row level security;

-- Each player (including anonymous guests) can only read and write their own row.
drop policy if exists "read own save"   on public.player_saves;
drop policy if exists "insert own save" on public.player_saves;
drop policy if exists "update own save" on public.player_saves;

create policy "read own save"   on public.player_saves for select to authenticated using ((select auth.uid()) = user_id);
create policy "insert own save" on public.player_saves for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "update own save" on public.player_saves for update to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

-- Only signed-in users (guest or full account) may touch the table at all.
revoke all on public.player_saves from anon;
grant select, insert, update on public.player_saves to authenticated;

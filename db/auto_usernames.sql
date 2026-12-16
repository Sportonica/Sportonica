-- ────────────────────────────────────────────────────────────────
-- Every player gets a username, so /p/<username> always works.
--
-- Until now handle_new_user() only saved the name, so most players had
-- no username: their names weren't tappable in Players, and their own
-- "View public profile" went to /p/null (404).
--
-- 1. generate_username(name, id): "Ayush Poddar" -> ayush-poddar, then
--    ayush-poddar-2, -3 ... if taken. Same rules as claimUsername():
--    3-24 chars, a-z 0-9 and hyphens, not reserved. Names that are
--    really emails, and names with no latin letters, become "player", "player-2".
-- 2. A BEFORE INSERT trigger on profiles fills it for new signups. It
--    does NOT replace handle_new_user(), so that function is untouched.
-- 3. Backfill: existing profiles without one, oldest first.
--
-- REVIEW BEFORE RUNNING in the Supabase SQL editor. Safe to re-run.
-- Rollback: drop trigger profiles_fill_username_trg on public.profiles;
--           drop function public.profiles_fill_username();
--           drop function public.generate_username(text, uuid);
-- (backfilled usernames stay; players can change theirs in Edit profile)
-- ────────────────────────────────────────────────────────────────

create or replace function public.generate_username(p_name text, p_id uuid)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_base text := lower(coalesce(nullif(trim(p_name), ''), 'player'));
  v_try  text;
  n      int  := 1;
  reserved text[] := array['admin','api','login','signup','discover','create',
                           'league','profile','p','settings','null','undefined'];
begin
  -- full_name falls back to the email at signup; never turn that into a
  -- public username, it would show part of their email address.
  if position('@' in v_base) > 0 then
    v_base := 'player';
  end if;
  v_base := regexp_replace(v_base, '[^a-z0-9]+', '-', 'g');
  v_base := trim(both '-' from v_base);
  v_base := trim(both '-' from left(v_base, 19));
  if length(v_base) < 3 then
    v_base := 'player';
  end if;

  v_try := v_base;
  loop
    exit when not (v_try = any (reserved))
          and not exists (select 1 from public.profiles
                           where lower(username) = v_try and id <> p_id);
    n := n + 1;
    if n > 9999 then
      return v_base || '-' || left(replace(p_id::text, '-', ''), 4);
    end if;
    v_try := v_base || '-' || n;
  end loop;
  return v_try;
end;
$$;
revoke all on function public.generate_username(text, uuid) from public, anon, authenticated;

create or replace function public.profiles_fill_username()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.username is null or trim(new.username) = '' then
    new.username := public.generate_username(coalesce(new.full_name, new.name), new.id);
  end if;
  return new;
end;
$$;
revoke all on function public.profiles_fill_username() from public, anon, authenticated;

drop trigger if exists profiles_fill_username_trg on public.profiles;
create trigger profiles_fill_username_trg
  before insert on public.profiles
  for each row execute function public.profiles_fill_username();

-- Backfill, oldest first so early players get the plain name.
do $$
declare r record;
begin
  for r in
    select id, coalesce(full_name, name) as nm
      from public.profiles
     where username is null or trim(username) = ''
     order by created_at nulls last
  loop
    update public.profiles
       set username = public.generate_username(r.nm, r.id)
     where id = r.id;
  end loop;
end $$;

-- Check: should return 0.
select count(*) as still_without_username
  from public.profiles where username is null or trim(username) = '';

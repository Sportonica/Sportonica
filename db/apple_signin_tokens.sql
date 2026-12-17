-- Sign in with Apple token revocation (App Store Review Guideline 5.1.1(v)).
-- When someone who signed in with Apple deletes their account, Apple
-- requires the app to revoke its tokens. That needs the Apple refresh token,
-- which Supabase only hands over once, at sign-in, so /auth/callback keeps it
-- here and deleteMyAccount() reads it before the account goes.
--
-- Nobody can read or write the table directly (RLS on, no policies, no
-- grants); the two functions below act only on the caller's own row.
-- The row disappears with the auth user (on delete cascade).

create table if not exists public.apple_signin_tokens (
  user_id uuid primary key references auth.users (id) on delete cascade,
  refresh_token text not null,
  updated_at timestamptz not null default now()
);

alter table public.apple_signin_tokens enable row level security;
revoke all on public.apple_signin_tokens from anon, authenticated;

create or replace function public.save_my_apple_token(p_token text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null or p_token is null or length(p_token) = 0 or length(p_token) > 4096 then
    return;
  end if;
  insert into public.apple_signin_tokens (user_id, refresh_token, updated_at)
  values (auth.uid(), p_token, now())
  on conflict (user_id) do update set refresh_token = excluded.refresh_token, updated_at = now();
end;
$$;

create or replace function public.get_my_apple_token()
returns text
language sql
security definer
stable
set search_path = public
as $$
  select refresh_token from public.apple_signin_tokens where user_id = auth.uid();
$$;

revoke all on function public.save_my_apple_token(text) from public, anon;
revoke all on function public.get_my_apple_token() from public, anon;
grant execute on function public.save_my_apple_token(text) to authenticated;
grant execute on function public.get_my_apple_token() to authenticated;

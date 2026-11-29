-- WHOOP: clients connect their WHOOP account; daily recovery, sleep and strain are copied in.
-- Tokens live in the private schema (never reachable from the app). Daily numbers are public.whoop_days,
-- which a client can read for themselves and the coach reads through coach_whoop().

create table if not exists private.whoop_links (
  user_id        uuid primary key references auth.users on delete cascade,
  whoop_user_id  bigint unique not null,
  access_token   text not null,
  refresh_token  text,
  expires_at     timestamptz not null,
  scope          text,
  connected_at   timestamptz not null default now(),
  last_sync_at   timestamptz,
  sync_error     text,
  lock_at        timestamptz          -- set while a token refresh is running (WHOOP refresh tokens are single-use)
);

create table if not exists private.whoop_states (
  state      text primary key,
  user_id    uuid not null references auth.users on delete cascade,
  created_at timestamptz not null default now()
);

create table if not exists public.whoop_days (
  user_id     uuid not null references auth.users on delete cascade,
  day         date not null,                -- the day the person woke up into
  cycle_id    bigint,
  recovery    int,                          -- 0-100
  hrv         numeric(6,1),                 -- ms (RMSSD)
  rhr         int,                          -- resting heart rate, bpm
  spo2        numeric(5,1),
  skin_temp   numeric(5,2),                 -- °C
  calibrating boolean,
  sleep_hours numeric(4,2),                 -- time asleep (light + deep + REM)
  sleep_perf  int,                          -- sleep performance %
  sleep_eff   int,                          -- sleep efficiency %
  strain      numeric(4,1),                 -- day strain 0-21
  updated_at  timestamptz not null default now(),
  primary key (user_id, day)
);
create index if not exists whoop_days_cycle on public.whoop_days (user_id, cycle_id);

alter table public.whoop_days enable row level security;
drop policy if exists own_read on public.whoop_days;
create policy own_read on public.whoop_days for select to authenticated
  using (user_id = (select auth.uid()) and (select public.can_use()));
grant select on public.whoop_days to authenticated;

-- Is the signed-in person connected?
create or replace function public.whoop_status()
returns jsonb
language sql stable security definer set search_path = ''
as $$
  select coalesce((select jsonb_build_object('connected', true, 'connected_at', l.connected_at,
                                             'last_sync_at', l.last_sync_at, 'error', l.sync_error)
                     from private.whoop_links l where l.user_id = (select auth.uid())),
                  jsonb_build_object('connected', false));
$$;

-- Coach: a client's connection and their last p_days days.
create or replace function public.coach_whoop(p_client uuid, p_days int default 14)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
begin
  perform public.assert_coach_of(p_client);
  return jsonb_build_object(
    'connected', exists (select 1 from private.whoop_links where user_id = p_client),
    'last_sync_at', (select last_sync_at from private.whoop_links where user_id = p_client),
    'days', coalesce((select jsonb_agg(to_jsonb(d) - 'user_id' order by d.day desc)
                        from public.whoop_days d
                       where d.user_id = p_client and d.day > current_date - greatest(1, least(coalesce(p_days, 14), 90))), '[]'::jsonb));
end;
$$;

revoke all on function public.whoop_status() from public, anon;
revoke all on function public.coach_whoop(uuid, int) from public, anon;
grant execute on function public.whoop_status() to authenticated;
grant execute on function public.coach_whoop(uuid, int) to authenticated;

-- Catch-up sync every 3 hours, in case a webhook was missed.
select cron.unschedule('bf-whoop') where exists (select 1 from cron.job where jobname = 'bf-whoop');
select cron.schedule('bf-whoop', '17 */3 * * *', $$ select private.call_jobs('whoop') $$);

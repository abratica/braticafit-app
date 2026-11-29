-- New Home ("Your week"): the coach's weekly focus note, and clients ticking off next steps from call notes.

create table if not exists public.week_focus (
  user_id    uuid not null references auth.users on delete cascade,
  week       date not null,              -- the Monday of the week
  body       text not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, week)
);
alter table public.week_focus enable row level security;
drop policy if exists own_read on public.week_focus;
create policy own_read on public.week_focus for select to authenticated
  using (user_id = (select auth.uid()) and (select public.can_use()));
grant select on public.week_focus to authenticated;

-- Coach: read and write a client's focus for given weeks.
create or replace function public.coach_week_focus(p_client uuid, p_weeks date[])
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
begin
  perform public.assert_coach_of(p_client);
  return coalesce((select jsonb_object_agg(f.week::text, f.body) from public.week_focus f
                    where f.user_id = p_client and f.week = any(p_weeks)), '{}'::jsonb);
end;
$$;

create or replace function public.coach_save_focus(p_client uuid, p_week date, p_body text)
returns void
language plpgsql security definer set search_path = ''
as $$
declare b text := nullif(btrim(coalesce(p_body, '')), '');
begin
  perform public.assert_coach_of(p_client);
  if p_week is null or extract(isodow from p_week) <> 1 then raise exception 'week must be a Monday'; end if;
  if b is null then
    delete from public.week_focus where user_id = p_client and week = p_week;
  else
    insert into public.week_focus (user_id, week, body) values (p_client, p_week, left(b, 600))
    on conflict (user_id, week) do update set body = excluded.body, updated_at = now();
  end if;
end;
$$;

-- Client: tick a next step from their own call notes done (or not).
create or replace function public.call_action_done(p_call uuid, p_idx int, p_done boolean)
returns void
language plpgsql security definer set search_path = ''
as $$
begin
  update public.calls
     set notes = jsonb_set(notes, array['actions', p_idx::text, 'done'], to_jsonb(coalesce(p_done, false)))
   where id = p_call and user_id = (select auth.uid())
     and jsonb_typeof(notes -> 'actions') = 'array'
     and p_idx >= 0 and p_idx < jsonb_array_length(notes -> 'actions')
     and coalesce(notes -> 'actions' -> p_idx ->> 'who', '') <> 'Andrew';
end;
$$;

revoke all on function public.coach_week_focus(uuid, date[]) from public, anon;
revoke all on function public.coach_save_focus(uuid, date, text) from public, anon;
revoke all on function public.call_action_done(uuid, int, boolean) from public, anon;
grant execute on function public.coach_week_focus(uuid, date[]) to authenticated;
grant execute on function public.coach_save_focus(uuid, date, text) to authenticated;
grant execute on function public.call_action_done(uuid, int, boolean) to authenticated;

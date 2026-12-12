-- =====================================================================
-- MRKLL Studios — Booking system, migration 4 (Phase 5.1): occupancy
--
-- Adds ONE read-only function, get_occupancy, used by GET /api/availability
-- to show how busy each day is. No table, column, row or existing function
-- is changed.
--
-- Per day (studio-local dates, Europe/Madrid from studio_settings):
--   open_minutes      length of the opening hours of that day
--   occupied_minutes  length of the UNION of the real occupied intervals,
--                     intersected with the opening hours (overlaps counted
--                     once). Real intervals are:
--                       - bookings 'confirmed' / 'needs_review' (website and
--                         staff entries), buffer included (the room is not
--                         bookable during the buffer);
--                       - blackout_periods (holidays, maintenance, closures).
--                     NOT counted: temporary payment holds ('pending_payment'),
--                     cancelled / expired / refunded bookings.
--   free_slots        start times of the package that are still free
--                     (slot_is_free: holds DO block, as for booking). The
--                     notice / horizon window is ignored here, so "no free
--                     slot" means the day is full, not just too soon.
--
-- Only aggregated numbers leave the database: no names, references,
-- reasons or notes. The API turns them into a coarse level (0–4 / full /
-- closed) before anything reaches a browser.
--
-- Requires PostgreSQL 14+ (range_agg, multiranges). Safe to re-run.
-- Run after 20261112000000_webhook.sql.
-- =====================================================================

begin;

create or replace function pg_temp.mrkll_m4_guard() returns void language plpgsql as $$
begin
  if to_regprocedure('public.get_availability(text, date, date)') is null
     or to_regprocedure('public.slot_is_free(timestamptz, timestamptz, timestamptz)') is null then
    raise exception 'Run the earlier booking migrations first.';
  end if;
  if current_setting('server_version_num')::int < 140000 then
    raise exception 'PostgreSQL 14 or newer is required (multiranges).';
  end if;
end $$;
select pg_temp.mrkll_m4_guard();

create or replace function public.get_occupancy(p_package_id text, p_from date, p_to date)
returns table (day date, open_minutes int, occupied_minutes int, free_slots int)
language plpgsql stable set search_path = public as $$
begin
  if p_from is null or p_to is null or p_to < p_from or p_to - p_from > 62 then
    raise exception 'INVALID_RANGE' using errcode = 'P0001';
  end if;
  if not exists (select 1 from public.packages where id = p_package_id and active) then
    raise exception 'PACKAGE_NOT_FOUND' using errcode = 'P0001';
  end if;

  return query
  with s as (select timezone from public.studio_settings),
  days as (select (p_from + i)::date as d from generate_series(0, p_to - p_from) i),
  -- opening hours of each day as a multirange of instants
  win as (
    select dd.d,
           range_agg(tstzrange((dd.d + oh.opens_at) at time zone s.timezone,
                               (dd.d + oh.closes_at) at time zone s.timezone, '[)')) as w
    from days dd
    cross join s
    join public.opening_hours oh on oh.weekday = extract(isodow from dd.d)
    group by dd.d
  ),
  -- union of the real occupied intervals touching those hours
  busy as (
    select wn.d, range_agg(x.r) as b
    from win wn
    join lateral (
      select bk.during as r
        from public.bookings bk
       where bk.status in ('confirmed', 'needs_review')
         and bk.during && wn.w
      union all
      select bp.period
        from public.blackout_periods bp
       where bp.period && wn.w
    ) x on true
    group by wn.d
  ),
  free as (
    select ps.slot_date as d,
           count(*) filter (where public.slot_is_free(ps.starts_at, ps.ends_at, ps.blocked_until)) as n
    from public.package_slots(p_package_id, p_from, p_to) ps
    group by ps.slot_date
  )
  select dd.d,
         coalesce((select (sum(extract(epoch from upper(r) - lower(r))) / 60)::int from unnest(wn.w) r), 0),
         coalesce((select (sum(extract(epoch from upper(r) - lower(r))) / 60)::int from unnest(bz.b * wn.w) r), 0),
         coalesce(fr.n, 0)::int
  from days dd
  left join win  wn on wn.d = dd.d
  left join busy bz on bz.d = dd.d
  left join free fr on fr.d = dd.d
  order by dd.d;
end $$;

comment on function public.get_occupancy(text, date, date) is
  'Aggregated daily occupancy (minutes) and free start times of a package. Holds are not counted as occupancy. No personal data.';

create or replace function pg_temp.mrkll_m4_privileges() returns void language plpgsql as $$
declare
  f text := 'public.get_occupancy(text, date, date)';
begin
  execute format('revoke all on function %s from public', f);
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute format('revoke all on function %s from anon', f);
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute format('revoke all on function %s from authenticated', f);
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute format('grant execute on function %s to service_role', f);
  end if;
end $$;
select pg_temp.mrkll_m4_privileges();

commit;

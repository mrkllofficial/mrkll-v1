-- =====================================================================
-- MRKLL Studios — Initial configuration data (FIRST RUN ONLY)
--
-- Runs once, on an empty configuration. A guard at the start stops the
-- whole transaction — nothing is changed — if any of these tables is
-- missing (migrations not run) or already contains a row: studio_settings,
-- opening_hours, packages, package_start_times. Later configuration
-- changes (prices, opening hours, start times) go through a dedicated
-- migration, never through this file.
--
-- What it contains:
--   * 2 upserts (INSERT ... ON CONFLICT DO UPDATE): studio_settings, packages
--   * 2 DELETE: all rows of opening_hours; the start times of starter, pro
--     and legend in package_start_times — each followed by the INSERT of
--     the approved rows. Thanks to the guard both DELETE always affect
--     0 rows (psql reports "DELETE 0"); they only make the final content
--     exact.
--   * bookings, payments, e-mails, holidays and every other table are
--     never touched.
-- One transaction (BEGIN ... COMMIT): all or nothing.
-- =====================================================================

begin;

-- Guard: first run only. No DO block (see supabase/README.md): a session-only
-- pg_temp function, inside this transaction.
create or replace function pg_temp.mrkll_seed_guard() returns void language plpgsql as $$
declare
  v_missing text;
  v_found   text;
begin
  -- 1. all four configuration tables must exist (checked before reading them)
  select string_agg(t, ', ' order by ord) into v_missing
    from (values (1, 'studio_settings'), (2, 'opening_hours'), (3, 'packages'), (4, 'package_start_times')) v(ord, t)
   where to_regclass('public.' || t) is null;
  if v_missing is not null then
    raise exception 'Run the migrations before seed.sql (missing tables: %). Nothing was changed.', v_missing;
  end if;
  -- 2. all four must be empty
  select string_agg(t, ', ' order by ord) into v_found from (
    select 1 as ord, 'studio_settings' as t where exists (select 1 from public.studio_settings)
    union all select 2, 'opening_hours' where exists (select 1 from public.opening_hours)
    union all select 3, 'packages' where exists (select 1 from public.packages)
    union all select 4, 'package_start_times' where exists (select 1 from public.package_start_times)
  ) x;
  if v_found is not null then
    raise exception 'seed.sql only initialises an empty configuration, but these tables already contain data: %. Nothing was changed. Use a dedicated migration to change the configuration.', v_found;
  end if;
end $$;
select pg_temp.mrkll_seed_guard();

-- Studio configuration (approved values)
insert into public.studio_settings (
  id, timezone, buffer_minutes, min_notice_hours, max_advance_days,
  checkout_expiry_minutes, hold_minutes, max_active_holds_per_ip)
values (true, 'Europe/Madrid', 30, 24, 90, 30, 35, 3)
on conflict (id) do update set
  timezone                = excluded.timezone,
  buffer_minutes          = excluded.buffer_minutes,
  min_notice_hours        = excluded.min_notice_hours,
  max_advance_days        = excluded.max_advance_days,
  checkout_expiry_minutes = excluded.checkout_expiry_minutes,
  hold_minutes            = excluded.hold_minutes,
  max_active_holds_per_ip = excluded.max_active_holds_per_ip;

-- Opening hours: Monday–Saturday 10:00–22:00, Sunday closed
delete from public.opening_hours;
insert into public.opening_hours (weekday, opens_at, closes_at)
select wd, time '10:00', time '22:00' from generate_series(1, 6) wd;

-- Packages: final prices INCLUDING VAT (IVA 21 %), equal to api/_lib/catalog.js
-- (approved December 2026: Starter €69.89, Pro €129.89, Legend €189.89; migration 11).
insert into public.packages (id, name, duration_minutes, price_cents, currency, active, sort_order) values
  ('starter', 'Recording Starter', 120,  6989, 'eur', true, 1),
  ('pro',     'Recording Pro',     240, 12989, 'eur', true, 2),
  ('legend',  'Recording Legend',  360, 18989, 'eur', true, 3)
on conflict (id) do update set
  name             = excluded.name,
  duration_minutes = excluded.duration_minutes,
  price_cents      = excluded.price_cents,
  currency         = excluded.currency,
  active           = excluded.active,
  sort_order       = excluded.sort_order;

-- Fixed start times on a 2h30 grid (2h session + 30 min buffer):
--   Starter = 1 block, Pro = 2 blocks, Legend = 3 blocks, day = 5 blocks.
-- Any combination stays on the grid, so no booking ever fragments the day.
delete from public.package_start_times where package_id in ('starter', 'pro', 'legend');
insert into public.package_start_times (package_id, start_time) values
  ('starter', '10:00'), ('starter', '12:30'), ('starter', '15:00'), ('starter', '17:30'), ('starter', '20:00'),
  ('pro',     '10:00'), ('pro',     '12:30'), ('pro',     '15:00'), ('pro',     '17:30'),
  ('legend',  '10:00'), ('legend',  '12:30'), ('legend',  '15:00');

commit;

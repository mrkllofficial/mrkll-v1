-- =====================================================================
-- MRKLL Studios — final Recording prices (VAT included), migration 8
-- Data only, no schema change. Sets public.packages.price_cents of the
-- three Recording packages to the approved final prices (December 2026):
--   starter  2 h  €69.90  -> 6990
--   pro      4 h  €129.90 -> 12990
--   legend   6 h  €189.90 -> 18990
-- Equal to api/_lib/catalog.js and supabase/seed.sql. Until this runs, the
-- website refuses online payment for a package whose stored price differs
-- from the catalogue (PRICE_CONFIG_MISMATCH), so nobody is charged an
-- amount the site does not show.
-- Bookings keep their own price (bookings.price_cents is copied when the
-- slot is held), so a payment already in progress is not affected.
-- Requires migration 1 (20261110000000) only; independent of migrations
-- 4-7. Safe to re-run. Nothing is deleted.
-- =====================================================================
-- Note: no DO blocks (the Supabase SQL Editor rejects them); checks run in
-- session-only pg_temp functions instead, inside the same transaction.

begin;

create or replace function pg_temp.mrkll_m8_guard() returns void language plpgsql as $$
begin
  if to_regclass('public.packages') is null then
    raise exception 'Run migration 20261110000000_booking_system.sql first.';
  end if;
end $$;
select pg_temp.mrkll_m8_guard();

update public.packages p
   set price_cents = v.price_cents
  from (values ('starter', 6990), ('pro', 12990), ('legend', 18990)) as v (id, price_cents)
 where p.id = v.id
   and p.price_cents is distinct from v.price_cents;

-- Every Recording package present now has its final price (a database
-- not seeded yet has none: seed.sql then inserts the same prices).
create or replace function pg_temp.mrkll_m8_check() returns void language plpgsql as $$
begin
  if exists (
    select 1 from public.packages p
    join (values ('starter', 6990), ('pro', 12990), ('legend', 18990)) as v (id, price_cents) on v.id = p.id
    where p.price_cents <> v.price_cents
  ) then
    raise exception 'Final prices not applied';
  end if;
end $$;
select pg_temp.mrkll_m8_check();

commit;

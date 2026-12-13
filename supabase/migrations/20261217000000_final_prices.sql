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
-- Only a row still at the previous approved price (12000 / 20000 / 28000)
-- is changed. A row at any other price (adjusted by hand) makes the whole
-- file stop and roll back, naming the package: nothing is overwritten
-- silently. A row already at the final price is left untouched.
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
  -- Refuse (and roll back) if a Recording package has a price that is
  -- neither the previous approved one nor the final one.
  if exists (
    select 1 from public.packages p
    join (values ('starter', 12000, 6990), ('pro', 20000, 12990), ('legend', 28000, 18990))
         as v (id, old_cents, new_cents) on v.id = p.id
    where p.price_cents not in (v.old_cents, v.new_cents)
  ) then
    raise exception 'Unexpected Recording price (adjusted by hand?): %. Nothing changed. Review before applying.',
      (select string_agg(p.id || '=' || p.price_cents, ', ' order by p.id) from public.packages p
        where p.id in ('starter', 'pro', 'legend'));
  end if;
end $$;
select pg_temp.mrkll_m8_guard();

update public.packages p
   set price_cents = v.price_cents
  from (values ('starter', 12000, 6990), ('pro', 20000, 12990), ('legend', 28000, 18990))
       as v (id, old_cents, price_cents)
 where p.id = v.id
   and p.price_cents = v.old_cents;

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

-- =====================================================================
-- MRKLL Studios — Recording prices confirmed by MRKLL (December 2026)
-- Migration 13, forward-only: data only, after migration 12.
--
-- Why a migration: the booking API compares every Recording package in
-- public.packages with the price catalogue (api/_lib/catalog.js,
-- recordingMismatch). While the two differ, that package is refused online
-- (price_differs_from_catalogue) and the stored price is never shown. The
-- catalogue now holds the prices below, so the database must hold them too.
--
-- Every customer price is the FINAL price INCLUDING 21 % VAT. The customer
-- pays exactly that amount: VAT is never added on top. Net and VAT are
-- worked out backwards from it (as in migrations 11 and 12):
--   net = round(price × 10000 / (10000 + vat_bps)),  VAT = price − net
--
-- public.packages (Recording), price_cents:
--   starter  2 hours  €64.89   (net €53.63,  VAT €11.26; unchanged)
--   pro      4 hours  €119.89  (net €99.08,  VAT €20.81; was €129.89)
--   legend   6 hours  €169.89  (net €140.40, VAT €29.49; was €189.89)
-- The price per hour now goes down with the length of the session:
-- €32.45, €29.97, €28.32.
--
-- Nothing else changes: Mixing & Mastering (public.mix_services) keeps
-- migration 12's prices; Studio Rental prices are not stored in the
-- database (api/_lib/catalog.js, copied into each request by migration 9's
-- request_create). No function, table, constraint or policy changes (Row
-- Level Security untouched). Existing bookings and requests keep the price
-- they were created with: only the catalogue rows change. Nothing is
-- deleted.
--
-- Requires migration 12. Order: 1 … 12, 13.
-- A price other than migration 12's or this one stops the whole file and
-- rolls it back, naming it: nothing is overwritten silently. Safe to re-run.
-- After this file, migration 12 (and 11, 8) refuses to run again (its guard
-- does not know these prices): it rolls back and changes nothing.
-- =====================================================================
-- Note: no DO blocks (the Supabase SQL Editor rejects them); checks run in
-- session-only pg_temp functions instead, inside the same transaction.

begin;

create or replace function pg_temp.mrkll_m13_guard() returns void language plpgsql as $$
begin
  if to_regclass('public.packages') is null then
    raise exception 'Run migration 20261110000000_booking_system.sql first.';
  end if;
  if to_regclass('public.mix_services') is null
     or not exists (select 1 from information_schema.columns
                     where table_schema = 'public' and table_name = 'mix_services' and column_name = 'gross_cents') then
    raise exception 'Run migrations 20261220000000_vat_inclusive_89.sql and 20261221000000_final_catalogue.sql first.';
  end if;
  -- Recording: only migration 12's price or the new one.
  if exists (
    select 1 from public.packages p
    join (values ('starter', 6489, 6489), ('pro', 12989, 11989), ('legend', 18989, 16989))
         as v (id, m12_cents, new_cents) on v.id = p.id
    where p.price_cents not in (v.m12_cents, v.new_cents)
  ) then
    raise exception 'Unexpected Recording price (adjusted by hand?): %. Nothing changed. Review before applying.',
      (select string_agg(p.id || '=' || p.price_cents, ', ' order by p.id) from public.packages p
        where p.id in ('starter', 'pro', 'legend'));
  end if;
  -- (An empty packages table, before supabase/seed.sql, is left empty: the
  -- seed itself holds the final prices.)
end $$;
select pg_temp.mrkll_m13_guard();

-- Recording packages (final price, VAT included). Rows already at the new
-- price are not touched.
update public.packages p
   set price_cents = v.new_cents
  from (values ('pro', 11989), ('legend', 16989)) as v (id, new_cents)
 where p.id = v.id
   and p.price_cents <> v.new_cents;

-- Verify before committing.
create or replace function pg_temp.mrkll_m13_check() returns void language plpgsql as $$
begin
  if exists (
    select 1 from public.packages p
    join (values ('starter', 6489), ('pro', 11989), ('legend', 16989)) as v (id, price_cents) on v.id = p.id
    where p.price_cents <> v.price_cents
  ) then
    raise exception 'Recording prices not applied';
  end if;
end $$;
select pg_temp.mrkll_m13_check();

commit;

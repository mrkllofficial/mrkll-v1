-- =====================================================================
-- MRKLL Studios — launch prices (December 2026)
-- Migration 16, forward-only: data only, after migrations 13 and 15.
--
-- Why a migration: the booking API compares every Recording package in
-- public.packages with the price catalogue (api/_lib/catalog.js), and staff
-- confirm a Mix & Master request against public.mix_services
-- (mix_confirm_request refuses a total that differs from gross_cents). The
-- catalogue and the website now hold the launch prices below (approved by
-- MRKLL), so the database must hold them too.
--
-- Every price is the FINAL price: the customer pays exactly that amount and
-- nothing is added on top. The website shows that one amount and nothing
-- else. For bookkeeping only, mix_services keeps its net part, worked out
-- backwards as in migrations 11–15:
--   net = round(price × 10000 / (10000 + vat_bps))
--
-- public.packages (Recording, with engineer), price_cents:
--   starter  2 hours  €69   (was €64.89)
--   pro      4 hours  €129  (was €119.89)
--   legend   6 hours  €179  (was €169.89)
--
-- public.mix_services, gross_cents:
--   master           €49   (was €49.89)
--   mix-bv           €89   (was €89.89)
--   mix-stems        €149  (was €143.89)
--   mixmaster-bv     €119  (was €129.89)
--   mixmaster-stems  €179  (was €179.89)
--
-- Studio Rental prices (€39, €75, €109, €139) are not stored in the
-- database (api/_lib/catalog.js, copied into each request by migration 9's
-- request_create). No function, table, constraint or policy changes (Row
-- Level Security untouched). Existing bookings, orders and requests keep the
-- price they were created with: only the catalogue rows change. Nothing is
-- deleted.
--
-- Independent of migration 14 (CRM, excluded from Production). Requires
-- migrations 13 and 15. Order: 1 … 13, 15, 16.
-- A price other than the previous one or the new one stops the whole file
-- and rolls it back, naming it: nothing is overwritten silently. Safe to
-- re-run. After this file, migrations 13 and 15 (and earlier price
-- migrations) refuse to run again: they roll back and change nothing.
-- =====================================================================
-- Note: no DO blocks (the Supabase SQL Editor rejects them); checks run in
-- session-only pg_temp functions instead, inside the same transaction.

begin;

create or replace function pg_temp.mrkll_m16_guard() returns void language plpgsql as $$
begin
  if to_regclass('public.packages') is null then
    raise exception 'Run migration 20261110000000_booking_system.sql first.';
  end if;
  if to_regclass('public.mix_services') is null
     or not exists (select 1 from information_schema.columns
                     where table_schema = 'public' and table_name = 'mix_services' and column_name = 'gross_cents') then
    raise exception 'Run migrations 20261220000000_vat_inclusive_89.sql and 20261221000000_final_catalogue.sql first.';
  end if;
  if (select count(*) from public.mix_services
       where id in ('mix-bv', 'mix-stems', 'master', 'mixmaster-bv', 'mixmaster-stems')) <> 5 then
    raise exception 'Mix & Master products missing (run migration 20261215000000_mix_orders.sql first). Nothing changed.';
  end if;
  -- Recording: only migration 13's price or the new one.
  if exists (
    select 1 from public.packages p
    join (values ('starter', 6489, 6900), ('pro', 11989, 12900), ('legend', 16989, 17900))
         as v (id, old_cents, new_cents) on v.id = p.id
    where p.price_cents not in (v.old_cents, v.new_cents)
  ) then
    raise exception 'Unexpected Recording price (adjusted by hand, or migration 13 not applied?): %. Nothing changed. Review before applying.',
      (select string_agg(p.id || '=' || p.price_cents, ', ' order by p.id) from public.packages p
        where p.id in ('starter', 'pro', 'legend'));
  end if;
  -- Mix & Master: only migration 12/15's price or the new one, at the rate
  -- those migrations set.
  if exists (
    select 1 from public.mix_services s
    join (values ('mix-bv', 8989, 8900), ('mix-stems', 14389, 14900), ('master', 4989, 4900),
                 ('mixmaster-bv', 12989, 11900), ('mixmaster-stems', 17989, 17900))
         as v (id, old_gross, new_gross) on v.id = s.id
    where s.gross_cents not in (v.old_gross, v.new_gross) or s.vat_bps <> 2100
  ) then
    raise exception 'Unexpected Mix & Master price (adjusted by hand, or migration 15 not applied?): %. Nothing changed. Review before applying.',
      (select string_agg(s.id || '=' || s.gross_cents || '@' || s.vat_bps, ', ' order by s.id) from public.mix_services s);
  end if;
  -- (An empty packages table, before supabase/seed.sql, is left empty: the
  -- seed itself holds the new prices.)
end $$;
select pg_temp.mrkll_m16_guard();

-- Recording packages. Rows already at the new price are not touched.
update public.packages p
   set price_cents = v.new_cents
  from (values ('starter', 6900), ('pro', 12900), ('legend', 17900)) as v (id, new_cents)
 where p.id = v.id
   and p.price_cents <> v.new_cents;

-- Mix & Master: final price and its net part, in one statement (the check
-- mix_services_net_from_gross of migration 11 holds throughout).
update public.mix_services s
   set gross_cents = v.gross_cents,
       net_cents   = round(v.gross_cents * 10000.0 / (10000 + s.vat_bps))::int
  from (values ('mix-bv', 8900), ('mix-stems', 14900), ('master', 4900),
               ('mixmaster-bv', 11900), ('mixmaster-stems', 17900)) as v (id, gross_cents)
 where s.id = v.id
   and s.gross_cents <> v.gross_cents;

-- Verify before committing: every price, and each Mix + Master bundle
-- cheaper than its mix plus the mastering.
create or replace function pg_temp.mrkll_m16_check() returns void language plpgsql as $$
begin
  if exists (
    select 1 from public.packages p
    join (values ('starter', 6900), ('pro', 12900), ('legend', 17900)) as v (id, price_cents) on v.id = p.id
    where p.price_cents <> v.price_cents
  ) then
    raise exception 'Recording launch prices not applied';
  end if;
  if exists (
    select 1 from public.mix_services s
    join (values ('mix-bv', 8900, 7355), ('mix-stems', 14900, 12314), ('master', 4900, 4050),
                 ('mixmaster-bv', 11900, 9835), ('mixmaster-stems', 17900, 14793))
         as v (id, gross_cents, net_cents) on v.id = s.id
    where s.gross_cents <> v.gross_cents or s.net_cents <> v.net_cents
  ) then
    raise exception 'Mix & Master launch prices not applied';
  end if;
  if exists (
    select 1
      from (values ('mixmaster-bv', 'mix-bv'), ('mixmaster-stems', 'mix-stems')) as b (bundle, mix)
      join public.mix_services sb on sb.id = b.bundle
      join public.mix_services sm on sm.id = b.mix
      join public.mix_services ma on ma.id = 'master'
     where sb.gross_cents >= sm.gross_cents + ma.gross_cents
  ) then
    raise exception 'A Mix + Master bundle does not cost less than its mix plus mastering';
  end if;
end $$;
select pg_temp.mrkll_m16_check();

commit;

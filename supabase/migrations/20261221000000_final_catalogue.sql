-- =====================================================================
-- MRKLL Studios — final approved catalogue (December 2026)
-- Migration 12, forward-only: data only, after migration 11.
--
-- Every customer price is the FINAL price INCLUDING 21 % VAT. The customer
-- pays exactly that amount: VAT is never added on top. Net and VAT are
-- worked out backwards from it (as in migration 11):
--   net = round(price × 10000 / (10000 + vat_bps)),  VAT = price − net
--
-- 1. public.packages (Recording), price_cents:
--      starter  €64.89   (was €69.89, migration 11)
--      pro      €129.89  (unchanged)
--      legend   €189.89  (unchanged)
-- 2. public.mix_services (Mixing & Mastering), gross_cents and its net part:
--      mix-bv           €89.89   (net €74.29, VAT €15.60; was €107.89)
--      mix-stems        €143.89  (net €118.92, VAT €24.97; unchanged)
--      master           €49.89   (net €41.23, VAT €8.66;  was €59.89)
--      mixmaster-bv     €158.89  (net €131.31, VAT €27.58; was €166.89)
--      mixmaster-stems  €198.89  (net €164.37, VAT €34.52; was €203.89)
-- Studio Rental prices are not stored in the database (api/_lib/catalog.js,
-- copied into each request by migration 9's request_create).
--
-- No function, table or constraint changes: migration 11 already makes the
-- final price authoritative (mix_create_order / mix_confirm_request take
-- gross_cents; the check mix_services_net_from_gross keeps the net part).
-- Existing orders, bookings and requests keep the price they were created
-- with: only the catalogue rows change. Nothing is deleted.
--
-- Requires migration 11 (and therefore 1, 6, 7, 9, 10). Order: 1 … 11, 12.
-- A price other than migration 11's or this one stops the whole file and
-- rolls it back, naming it: nothing is overwritten silently. Safe to re-run.
-- After this file, migration 11 (or 8) refuses to run again (its guard does
-- not know these prices): it rolls back and changes nothing.
-- =====================================================================
-- Note: no DO blocks (the Supabase SQL Editor rejects them); checks run in
-- session-only pg_temp functions instead, inside the same transaction.

begin;

create or replace function pg_temp.mrkll_m12_guard() returns void language plpgsql as $$
begin
  if to_regclass('public.packages') is null then
    raise exception 'Run migration 20261110000000_booking_system.sql first.';
  end if;
  if to_regclass('public.mix_services') is null then
    raise exception 'Run migration 20261215000000_mix_orders.sql first.';
  end if;
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'public' and table_name = 'mix_services' and column_name = 'gross_cents') then
    raise exception 'Run migration 20261220000000_vat_inclusive_89.sql first.';
  end if;
  -- Recording: only migration 11's price or the new one.
  if exists (
    select 1 from public.packages p
    join (values ('starter', 6989, 6489), ('pro', 12989, 12989), ('legend', 18989, 18989))
         as v (id, m11_cents, new_cents) on v.id = p.id
    where p.price_cents not in (v.m11_cents, v.new_cents)
  ) then
    raise exception 'Unexpected Recording price (adjusted by hand?): %. Nothing changed. Review before applying.',
      (select string_agg(p.id || '=' || p.price_cents, ', ' order by p.id) from public.packages p
        where p.id in ('starter', 'pro', 'legend'));
  end if;
  -- (An empty packages table, before supabase/seed.sql, is left empty: the
  -- seed itself holds the final prices.)
  -- Mix & Master: only migration 11's final price or the new one, at 21 %.
  if exists (
    select 1 from public.mix_services s
    join (values ('mix-bv', 10789, 8989), ('mix-stems', 14389, 14389), ('master', 5989, 4989),
                 ('mixmaster-bv', 16689, 15889), ('mixmaster-stems', 20389, 19889))
         as v (id, m11_gross, new_gross) on v.id = s.id
    where s.gross_cents not in (v.m11_gross, v.new_gross) or s.vat_bps <> 2100
  ) then
    raise exception 'Unexpected Mix & Master price (adjusted by hand?): %. Nothing changed. Review before applying.',
      (select string_agg(s.id || '=' || s.gross_cents || '@' || s.vat_bps, ', ' order by s.id) from public.mix_services s);
  end if;
  if (select count(*) from public.mix_services
       where id in ('mix-bv', 'mix-stems', 'master', 'mixmaster-bv', 'mixmaster-stems')) <> 5 then
    raise exception 'Mix & Master products missing (run migration 20261215000000_mix_orders.sql first). Nothing changed.';
  end if;
end $$;
select pg_temp.mrkll_m12_guard();

-- 1. Recording packages (final price, VAT included)
update public.packages p
   set price_cents = v.new_cents
  from (values ('starter', 6489), ('pro', 12989), ('legend', 18989)) as v (id, new_cents)
 where p.id = v.id
   and p.price_cents <> v.new_cents;

-- 2. Mix & Master: final price and its net part, in one statement (the
--    check mix_services_net_from_gross of migration 11 holds throughout).
update public.mix_services s
   set gross_cents = v.gross_cents,
       net_cents   = round(v.gross_cents * 10000.0 / (10000 + s.vat_bps))::int
  from (values ('mix-bv', 8989), ('mix-stems', 14389), ('master', 4989),
               ('mixmaster-bv', 15889), ('mixmaster-stems', 19889)) as v (id, gross_cents)
 where s.id = v.id
   and s.gross_cents <> v.gross_cents;

-- 3. Verify before committing.
create or replace function pg_temp.mrkll_m12_check() returns void language plpgsql as $$
begin
  if exists (
    select 1 from public.packages p
    join (values ('starter', 6489), ('pro', 12989), ('legend', 18989)) as v (id, price_cents) on v.id = p.id
    where p.price_cents <> v.price_cents
  ) then
    raise exception 'Final Recording prices not applied';
  end if;
  if exists (
    select 1 from public.mix_services s
    join (values ('mix-bv', 8989, 7429), ('mix-stems', 14389, 11892), ('master', 4989, 4123),
                 ('mixmaster-bv', 15889, 13131), ('mixmaster-stems', 19889, 16437))
         as v (id, gross_cents, net_cents) on v.id = s.id
    where s.gross_cents <> v.gross_cents or s.net_cents <> v.net_cents
  ) then
    raise exception 'Final Mix & Master prices not applied';
  end if;
end $$;
select pg_temp.mrkll_m12_check();

commit;

-- =====================================================================
-- MRKLL Studios — Mix + Master bundle prices (December 2026)
-- Migration 15, forward-only: data only, after migration 13.
--
-- Why a migration: staff confirm a Mix & Master request against
-- public.mix_services (mix_confirm_request refuses a total that differs
-- from gross_cents). The price catalogue (api/_lib/catalog.js) and the
-- website now hold the prices below, so the database must hold them too.
--
-- Why these prices: Mix + Master cost more than the mix and the mastering
-- ordered separately (€158.89 against €89.89 + €49.89 = €139.78, and
-- €198.89 against €143.89 + €49.89 = €193.78). Approved by MRKLL: the
-- bundle now saves the customer about 7 %.
--
-- Every customer price is the FINAL price INCLUDING 21 % VAT. The customer
-- pays exactly that amount: VAT is never added on top. Net and VAT are
-- worked out backwards from it (as in migrations 11–13):
--   net = round(price × 10000 / (10000 + vat_bps)),  VAT = price − net
--
-- public.mix_services, gross_cents and its net part:
--   mixmaster-bv     €129.89  (net €107.35, VAT €22.54; was €158.89)
--   mixmaster-stems  €179.89  (net €148.67, VAT €31.22; was €198.89)
--
-- Nothing else changes: mix-bv (€89.89), mix-stems (€143.89) and master
-- (€49.89) keep migration 12's prices; Recording keeps migration 13's;
-- Studio Rental prices are not stored in the database. No function,
-- table, constraint or policy changes (Row Level Security untouched).
-- Existing orders and requests keep the price they were created with: only
-- the two catalogue rows change. Nothing is deleted.
--
-- Independent of migration 14 (CRM, excluded from Production): it neither
-- needs nor touches its tables. Requires migration 12. Order: 1 … 13, 15.
-- A price other than migration 12's or this one stops the whole file and
-- rolls it back, naming it: nothing is overwritten silently. Safe to re-run.
-- After this file, migration 12 (and 11, 8) refuses to run again (its guard
-- does not know these prices): it rolls back and changes nothing.
-- =====================================================================
-- Note: no DO blocks (the Supabase SQL Editor rejects them); checks run in
-- session-only pg_temp functions instead, inside the same transaction.

begin;

create or replace function pg_temp.mrkll_m15_guard() returns void language plpgsql as $$
begin
  if to_regclass('public.mix_services') is null
     or not exists (select 1 from information_schema.columns
                     where table_schema = 'public' and table_name = 'mix_services' and column_name = 'gross_cents') then
    raise exception 'Run migrations 20261220000000_vat_inclusive_89.sql and 20261221000000_final_catalogue.sql first.';
  end if;
  if (select count(*) from public.mix_services
       where id in ('mix-bv', 'mix-stems', 'master', 'mixmaster-bv', 'mixmaster-stems')) <> 5 then
    raise exception 'Mix & Master products missing (run migration 20261215000000_mix_orders.sql first). Nothing changed.';
  end if;
  -- The three single services must hold migration 12's prices, and the two
  -- bundles migration 12's price or the new one, all at 21 %.
  if exists (
    select 1 from public.mix_services s
    join (values ('mix-bv', 8989, 8989), ('mix-stems', 14389, 14389), ('master', 4989, 4989),
                 ('mixmaster-bv', 15889, 12989), ('mixmaster-stems', 19889, 17989))
         as v (id, m12_gross, new_gross) on v.id = s.id
    where s.gross_cents not in (v.m12_gross, v.new_gross) or s.vat_bps <> 2100
  ) then
    raise exception 'Unexpected Mix & Master price (adjusted by hand, or migration 12 not applied?): %. Nothing changed. Review before applying.',
      (select string_agg(s.id || '=' || s.gross_cents || '@' || s.vat_bps, ', ' order by s.id) from public.mix_services s);
  end if;
end $$;
select pg_temp.mrkll_m15_guard();

-- The two bundles: final price and its net part, in one statement (the
-- check mix_services_net_from_gross of migration 11 holds throughout).
-- Rows already at the new price are not touched.
update public.mix_services s
   set gross_cents = v.gross_cents,
       net_cents   = round(v.gross_cents * 10000.0 / (10000 + s.vat_bps))::int
  from (values ('mixmaster-bv', 12989), ('mixmaster-stems', 17989)) as v (id, gross_cents)
 where s.id = v.id
   and s.gross_cents <> v.gross_cents;

-- Verify before committing: every Mix & Master price, and each bundle
-- cheaper than its mix plus the mastering.
create or replace function pg_temp.mrkll_m15_check() returns void language plpgsql as $$
begin
  if exists (
    select 1 from public.mix_services s
    join (values ('mix-bv', 8989, 7429), ('mix-stems', 14389, 11892), ('master', 4989, 4123),
                 ('mixmaster-bv', 12989, 10735), ('mixmaster-stems', 17989, 14867))
         as v (id, gross_cents, net_cents) on v.id = s.id
    where s.gross_cents <> v.gross_cents or s.net_cents <> v.net_cents
  ) then
    raise exception 'Mix + Master bundle prices not applied';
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
select pg_temp.mrkll_m15_check();

commit;

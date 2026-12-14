-- =====================================================================
-- MRKLL Studios — every price final, VAT included, ending in ,89
-- Migration 11 (approved pricing rule, December 2026)
--
-- Every customer price is the FINAL price INCLUDING 21 % VAT and ends in
-- ,89. The customer pays exactly that amount: VAT is never added on top.
-- Net and VAT are worked out backwards from it:
--   net = round(price × 10000 / (10000 + vat_bps)),  VAT = price − net
-- (the same rounding as api/_lib/catalog.js splitGross).
--
-- 1. public.packages (Recording), price_cents, VAT included:
--      starter  €69.89   (was €69.90 / migration 8, or €120.00 before it)
--      pro      €129.89  (was €129.90 / migration 8, or €200.00)
--      legend   €189.89  (was €189.90 / migration 8, or €280.00)
-- 2. public.mix_services (Mixing & Mastering): new column gross_cents,
--    the final price; net_cents becomes the net part of it:
--      mix-bv           €107.89  (net €89.17, VAT €18.72; was €89.00 + VAT = €107.69)
--      mix-stems        €143.89  (net €118.92, VAT €24.97; was €143.99)
--      master           €59.89   (net €49.50, VAT €10.39; was €59.29)
--      mixmaster-bv     €166.89  (net €137.93, VAT €28.96; was €166.98)
--      mixmaster-stems  €203.89  (net €168.50, VAT €35.39; was €203.28)
--    A check keeps net_cents equal to the net part of gross_cents.
-- 3. mix_create_order (migration 6) and mix_confirm_request (migration 10)
--    are replaced by the same functions with ONE change: the VAT is the
--    part of the final price above the net (gross − net), instead of 21 %
--    added to the net. Order rows keep net + VAT = total.
-- Studio Rental prices are not stored in the database (they are in
-- api/_lib/catalog.js and copied into each request, migration 9).
--
-- Existing orders, bookings and requests keep the price they were created
-- with: only the catalogue and new orders change. Nothing is deleted.
-- Requires migrations 1, 6, 7, 9 and 10 (order: 1 … 10, then 11).
-- A Recording package or Mix service at a price other than the previous
-- approved ones or the new one makes the whole file stop and roll back,
-- naming it: nothing is overwritten silently. Safe to re-run.
-- =====================================================================
-- Note: no DO blocks (the Supabase SQL Editor rejects them); checks run in
-- session-only pg_temp functions instead, inside the same transaction.

begin;

create or replace function pg_temp.mrkll_m11_guard() returns void language plpgsql as $$
begin
  if to_regclass('public.packages') is null then
    raise exception 'Run migration 20261110000000_booking_system.sql first.';
  end if;
  if to_regclass('public.mix_services') is null then
    raise exception 'Run migration 20261215000000_mix_orders.sql first.';
  end if;
  if to_regprocedure('public.mix_confirm_request(uuid,text,integer,text,text,text,text,text,integer,text)') is null then
    raise exception 'Run migration 20261219000000_mix_manual_orders.sql first.';
  end if;
  -- Recording: only a previous approved price (seed, migration 8) or the new one.
  if exists (
    select 1 from public.packages p
    join (values ('starter', 12000, 6990, 6989), ('pro', 20000, 12990, 12989), ('legend', 28000, 18990, 18989))
         as v (id, seed_cents, m8_cents, new_cents) on v.id = p.id
    where p.price_cents not in (v.seed_cents, v.m8_cents, v.new_cents)
  ) then
    raise exception 'Unexpected Recording price (adjusted by hand?): %. Nothing changed. Review before applying.',
      (select string_agg(p.id || '=' || p.price_cents, ', ' order by p.id) from public.packages p
        where p.id in ('starter', 'pro', 'legend'));
  end if;
  -- Mix & Master: only the approved net price of migration 6, or the new
  -- net part (re-run), at 21 %.
  if exists (
    select 1 from public.mix_services s
    join (values ('mix-bv', 8900, 8917), ('mix-stems', 11900, 11892), ('master', 4900, 4950),
                 ('mixmaster-bv', 13800, 13793), ('mixmaster-stems', 16800, 16850))
         as v (id, old_net, new_net) on v.id = s.id
    where s.net_cents not in (v.old_net, v.new_net) or s.vat_bps <> 2100
  ) then
    raise exception 'Unexpected Mix & Master price (adjusted by hand?): %. Nothing changed. Review before applying.',
      (select string_agg(s.id || '=' || s.net_cents || '@' || s.vat_bps, ', ' order by s.id) from public.mix_services s);
  end if;
end $$;
select pg_temp.mrkll_m11_guard();

-- 1. Recording packages
update public.packages p
   set price_cents = v.new_cents
  from (values ('starter', 6989), ('pro', 12989), ('legend', 18989)) as v (id, new_cents)
 where p.id = v.id
   and p.price_cents <> v.new_cents;

-- 2. Mix & Master: the final price is authoritative
alter table public.mix_services add column if not exists gross_cents int check (gross_cents > 0);

update public.mix_services s
   set gross_cents = v.gross_cents,
       net_cents   = round(v.gross_cents * 10000.0 / (10000 + s.vat_bps))::int
  from (values ('mix-bv', 10789), ('mix-stems', 14389), ('master', 5989),
               ('mixmaster-bv', 16689), ('mixmaster-stems', 20389)) as v (id, gross_cents)
 where s.id = v.id;

alter table public.mix_services alter column gross_cents set not null;
alter table public.mix_services drop constraint if exists mix_services_net_from_gross;
alter table public.mix_services add constraint mix_services_net_from_gross
  check (net_cents = round(gross_cents * 10000.0 / (10000 + vat_bps))::int);

comment on table public.mix_services is
  'Mixing & Mastering products. gross_cents is the final price, VAT included (what the customer pays); net_cents is its net part and vat_bps the VAT rate in basis points (2100 = 21 %). VAT = gross_cents - net_cents, never added on top.';
comment on column public.mix_services.gross_cents is 'Final price including VAT, in cents (ends in ,89). Authoritative.';
comment on column public.mix_services.net_cents is 'Net part of gross_cents: round(gross_cents * 10000 / (10000 + vat_bps)).';

-- 3. Orders take the final price; the VAT is the part of it above the net.
create or replace function public.mix_create_order(
  p_service_id text, p_name text, p_email text, p_phone text, p_track text, p_ip_hash text
)
returns jsonb language plpgsql volatile set search_path = public as $$
declare
  v_s  public.mix_services;
  v_id uuid;
  v_vat int;
begin
  select * into v_s from public.mix_services where id = p_service_id and active;
  if not found then
    raise exception 'ORDER_SERVICE_NOT_FOUND' using errcode = 'P0001';
  end if;
  if p_ip_hash is not null and (select count(*) from public.mix_orders
                                 where ip_hash = p_ip_hash and created_at > now() - interval '1 hour') >= 10 then
    raise exception 'ORDER_RATE_LIMITED' using errcode = 'P0001';
  end if;
  -- The price is the final amount, VAT included; the VAT is the part of it
  -- above the net amount (both stored in mix_services, migration 11).
  v_vat := v_s.gross_cents - v_s.net_cents;
  insert into public.mix_orders (reference, service_id, service_name, file_profile, includes_mastering,
                                 net_cents, vat_bps, vat_cents, total_cents, currency,
                                 customer_name, customer_email, customer_phone, track_title, ip_hash)
  values (public.mix_new_reference(), v_s.id, v_s.name, v_s.file_profile, v_s.includes_mastering,
          v_s.net_cents, v_s.vat_bps, v_vat, v_s.gross_cents, v_s.currency,
          p_name, lower(p_email), nullif(p_phone, ''), nullif(p_track, ''), p_ip_hash)
  returning id into v_id;
  perform public.mix_log(v_id, 'customer', 'order_created', jsonb_build_object('service', v_s.id));
  return public.mix_order_json(v_id);
end $$;

create or replace function public.mix_confirm_request(
  p_request     uuid,
  p_service_id  text,
  p_total_cents int,
  p_name        text,
  p_email       text,
  p_phone       text,
  p_track       text,
  p_artist      text,
  p_link_days   int,
  p_actor       text
)
returns jsonb language plpgsql volatile set search_path = public as $$
declare
  v_actor  text := nullif(btrim(coalesce(p_actor, '')), '');
  v_name   text := nullif(btrim(coalesce(p_name, '')), '');
  v_email  text := lower(nullif(btrim(coalesce(p_email, '')), ''));
  v_phone  text := nullif(btrim(coalesce(p_phone, '')), '');
  v_track  text := nullif(btrim(coalesce(p_track, '')), '');
  v_artist text := nullif(btrim(coalesce(p_artist, '')), '');
  v_r      public.booking_requests;
  v_s      public.mix_services;
  v_vat    int;
  v_id     uuid;
  v_ref    text;
  v_try    int := 0;
begin
  if v_actor is null or length(v_actor) > 80 then
    raise exception 'REQUEST_INVALID' using errcode = 'P0001', detail = 'Staff name missing.';
  end if;

  -- 1. the request, locked: one decision at a time
  select * into v_r from public.booking_requests where id = p_request for update;
  if not found then
    raise exception 'REQUEST_NOT_FOUND' using errcode = 'P0001';
  end if;
  if v_r.status = 'confirmed' and v_r.mix_order_id is not null then
    return jsonb_build_object('created', false, 'order', public.mix_order_json(v_r.mix_order_id), 'request', public.request_json(p_request));
  end if;
  if v_r.status not in ('prepared', 'contacted') then
    raise exception 'REQUEST_NOT_OPEN' using errcode = 'P0001', detail = 'This request is ' || v_r.status || '.';
  end if;
  if v_r.kind not in ('mix', 'project') then
    raise exception 'REQUEST_WRONG_KIND' using errcode = 'P0001', detail = 'Studio time is confirmed as a booking, not an order.';
  end if;

  -- 2. the service and its catalogue price
  select * into v_s from public.mix_services
   where id = coalesce(p_service_id, case when v_r.kind = 'mix' then v_r.service_id end) and active;
  if not found then
    raise exception 'ORDER_SERVICE_NOT_FOUND' using errcode = 'P0001';
  end if;
  v_vat := v_s.gross_cents - v_s.net_cents; -- VAT contained in the final price (migration 11)
  if p_total_cents is null or p_total_cents <> v_s.gross_cents then
    raise exception 'ORDER_PRICE_MISMATCH' using errcode = 'P0001',
      detail = 'The price of ' || v_s.name || ' is ' || to_char(v_s.gross_cents / 100.0, 'FM999990.00')
               || ' EUR (VAT included). Nothing was created.';
  end if;

  -- 3. customer details, entered by staff from the WhatsApp conversation
  if v_name is null or length(v_name) not between 2 and 100 then
    raise exception 'REQUEST_INVALID' using errcode = 'P0001', detail = 'Enter the customer''s name.';
  end if;
  if v_email is null or length(v_email) > 254 or v_email !~ '^[^@\s<>"]+@[^@\s<>"]+\.[^@\s<>"]+$' then
    raise exception 'REQUEST_INVALID' using errcode = 'P0001', detail = 'Enter a valid e-mail address (the upload link and updates are sent there).';
  end if;
  if length(coalesce(v_phone, '')) > 30 or length(coalesce(v_track, '')) > 120 or length(coalesce(v_artist, '')) > 100 then
    raise exception 'REQUEST_INVALID' using errcode = 'P0001', detail = 'A field is too long.';
  end if;

  -- 4. the order: confirmed, manual, no payment
  loop
    begin
      insert into public.mix_orders as o (
        reference, service_id, service_name, file_profile, includes_mastering,
        net_cents, vat_bps, vat_cents, total_cents, currency,
        customer_name, customer_email, customer_phone, track_title, artist_name,
        status, payment_method, confirmed_by, confirmed_at, request_id,
        link_expires_at)
      values (
        public.mix_new_reference(), v_s.id, v_s.name, v_s.file_profile, v_s.includes_mastering,
        v_s.net_cents, v_s.vat_bps, v_vat, v_s.gross_cents, v_s.currency,
        v_name, v_email, v_phone, v_track, v_artist,
        'confirmed', 'manual', v_actor, now(), p_request,
        now() + make_interval(days => least(greatest(coalesce(p_link_days, 60), 1), 365)))
      returning o.id, o.reference into v_id, v_ref;
      exit;
    exception
      when unique_violation then
        v_try := v_try + 1;
        if v_try >= 5 then raise; end if;
    end;
  end loop;

  -- 5. the request points at its order; history and audit
  update public.booking_requests
     set status = 'confirmed', mix_order_id = v_id, decided_at = now(), decided_by = v_actor, updated_at = now()
   where id = p_request;
  perform public.mix_log(v_id, v_actor, 'order_confirmed_manually', jsonb_build_object(
    'request', v_r.reference, 'service', v_s.id, 'totalCents', v_s.gross_cents));
  insert into public.admin_audit_log (actor, action, entity, entity_id, summary)
  values (v_actor, 'confirm', 'request', p_request, jsonb_strip_nulls(jsonb_build_object(
    'reference', v_r.reference, 'kind', 'mix', 'order', v_ref, 'service', v_s.id,
    'price_cents', v_s.gross_cents,
    'requested_price_cents', case when v_r.gross_cents is distinct from v_s.gross_cents then v_r.gross_cents end)));

  return jsonb_build_object('created', true, 'order', public.mix_order_json(v_id), 'request', public.request_json(p_request));
end $$;

-- Every price is now the final, VAT-inclusive one.
create or replace function pg_temp.mrkll_m11_check() returns void language plpgsql as $$
begin
  if exists (
    select 1 from public.packages p
    join (values ('starter', 6989), ('pro', 12989), ('legend', 18989)) as v (id, price_cents) on v.id = p.id
    where p.price_cents <> v.price_cents
  ) then
    raise exception 'Recording prices not applied';
  end if;
  if (select count(*) from public.mix_services s
       join (values ('mix-bv', 10789, 8917), ('mix-stems', 14389, 11892), ('master', 5989, 4950),
                    ('mixmaster-bv', 16689, 13793), ('mixmaster-stems', 20389, 16850)) as v (id, gross_cents, net_cents)
         on v.id = s.id and v.gross_cents = s.gross_cents and v.net_cents = s.net_cents) <> 5 then
    raise exception 'Mix & Master prices not applied';
  end if;
end $$;
select pg_temp.mrkll_m11_check();

commit;

-- =====================================================================
-- MRKLL Studios — migration 6: Mixing & Mastering orders
-- Run after migrations 1–3 (20261110…, 20261111…, 20261112…). Run once.
-- Independent of migrations 4–5 (occupancy, agenda).
--
-- Online orders of one track each, paid with Stripe Checkout, then files
-- uploaded by the customer through a private link (no account):
--
--   mix_services     the five products and their VAT-exclusive prices
--   mix_orders       one row per order: customer, price snapshot (net, VAT,
--                    total), payment state, upload-link state, production
--                    state, delivery link
--   mix_order_files  one row per uploaded file (Drive file id, size, MD5,
--                    check by the technician)
--   mix_order_events append-only history (who, when, what)
--
-- Rules enforced here (not only in the API):
--   * an order becomes 'paid' only from the Stripe webhook, only for the
--     exact amount and currency of its snapshot (otherwise needs_review);
--   * files can be added only to a paid order whose files are not yet
--     checked, within per-order limits (100 files, 20 GiB);
--   * "files submitted" only when every required file type has a received
--     file; production never starts by itself — the technician checks the
--     files, then moves the order to in_production, then completed;
--   * the upload link is not stored: it is an HMAC computed by the API from
--     the order id and link_version (bump = revoke all previous links); a
--     revoked or expired link is refused here too, not only by the API;
--   * a full refund recorded BEFORE the payment confirmation (Stripe events
--     out of order) makes the order 'refunded', never 'paid';
--   * personal data minimisation: mix_purge_personal_data() removes the
--     address hash after 2 days and the customer data of orders never paid
--     after 30 days (schedule it daily, see docs/release-candidate-checklist.md).
--
-- Additive only: four new tables, new functions; nothing existing changes.
-- Reads (never writes) public.payment_refunds from migration 3.
-- Nothing is readable with a public key (RLS on, no policy; functions are
-- granted to service_role only).
-- =====================================================================
-- Note: no DO blocks (the Supabase SQL Editor rejects them); checks run in
-- session-only pg_temp functions instead, inside the same transaction.

begin;

create or replace function pg_temp.mrkll_m6_guard() returns void language plpgsql as $$
begin
  if to_regclass('public.email_notifications') is null or to_regclass('public.stripe_events') is null
     or to_regclass('public.payment_refunds') is null then
    raise exception 'Run migrations 20261110000000, 20261111000000 and 20261112000000 first.';
  end if;
  if to_regclass('public.mix_orders') is not null then
    raise exception 'Migration 6 is already applied (public.mix_orders exists): skip this file.';
  end if;
end $$;
select pg_temp.mrkll_m6_guard();

-- ---------------------------------------------------------------------
-- Catalogue
-- ---------------------------------------------------------------------

create table public.mix_services (
  id                 text primary key check (id ~ '^[a-z-]{3,30}$'),
  name               text not null,
  net_cents          int  not null check (net_cents > 0),
  vat_bps            int  not null check (vat_bps between 0 and 10000),   -- 2100 = 21 %
  currency           text not null default 'eur' check (currency ~ '^[a-z]{3}$'),
  file_profile       text not null check (file_profile in ('beat_vocals', 'stems', 'stereo')),
  includes_mastering boolean not null,
  active             boolean not null default true,
  sort               int  not null
);

comment on table public.mix_services is
  'Mixing & Mastering products. Prices exclude VAT; vat_bps is the VAT rate in basis points (2100 = 21 %).';

insert into public.mix_services (id, name, net_cents, vat_bps, file_profile, includes_mastering, sort) values
  ('mix-bv',          'Mix — Beat + Vocals',          8900, 2100, 'beat_vocals', false, 1),
  ('mix-stems',       'Mix — Full Stems',            11900, 2100, 'stems',       false, 2),
  ('master',          'Mastering',                    4900, 2100, 'stereo',      true,  3),
  ('mixmaster-bv',    'Mix + Master — Beat + Vocals',13800, 2100, 'beat_vocals', true,  4),
  ('mixmaster-stems', 'Mix + Master — Full Stems',   16800, 2100, 'stems',       true,  5);

-- File types per profile; "required" ones must be received before the
-- customer can submit. Mirrored for display in js/order-config.js.
create function public.mix_slots(p_profile text)
returns table (slot text, required boolean)
language sql immutable set search_path = public as $$
  select s.slot, s.required from (values
    ('beat_vocals', 'beat',             true,  1), ('beat_vocals', 'lead_vocals',  true,  2),
    ('beat_vocals', 'backing_vocals',   false, 3), ('beat_vocals', 'adlibs',       false, 4),
    ('beat_vocals', 'reference_mix',    false, 5),
    ('stems',       'instrument_stems', true,  1), ('stems',       'vocal_stems',  true,  2),
    ('stems',       'reference_mix',    false, 3),
    ('stereo',      'stereo_mix',       true,  1), ('stereo',      'reference_track', false, 2)
  ) as s(profile, slot, required, ord)
  where s.profile = p_profile
  order by s.ord;
$$;

-- ---------------------------------------------------------------------
-- Orders, files, history
-- ---------------------------------------------------------------------

create table public.mix_orders (
  id                         uuid primary key default gen_random_uuid(),
  reference                  text not null unique,
  service_id                 text not null references public.mix_services(id),
  service_name               text not null,
  file_profile               text not null check (file_profile in ('beat_vocals', 'stems', 'stereo')),
  includes_mastering         boolean not null,
  net_cents                  int  not null check (net_cents > 0),
  vat_bps                    int  not null,
  vat_cents                  int  not null check (vat_cents >= 0),
  total_cents                int  not null check (total_cents = net_cents + vat_cents),
  currency                   text not null,
  -- name and e-mail are required until the personal data is removed
  -- (mix_purge_personal_data: orders never paid, after 30 days)
  customer_name              text check (customer_name is null or length(customer_name) between 2 and 100),
  customer_email             text check (customer_email is null or length(customer_email) between 3 and 254),
  customer_phone             text check (customer_phone is null or length(customer_phone) <= 30),
  track_title                text check (track_title is null or length(track_title) <= 120),
  status                     text not null default 'pending_payment'
                             check (status in ('pending_payment', 'paid', 'needs_review', 'expired', 'cancelled', 'refunded')),
  production_status          text not null default 'awaiting_files'
                             check (production_status in ('awaiting_files', 'files_submitted', 'files_received', 'in_production', 'completed')),
  stripe_checkout_session_id text unique,
  stripe_payment_intent_id   text,
  amount_paid_cents          int,
  paid_at                    timestamptz,
  link_version               int  not null default 1 check (link_version >= 1),
  link_expires_at            timestamptz,
  link_revoked_at            timestamptz,
  drive_folder_id            text,
  customer_notes             text check (customer_notes is null or length(customer_notes) <= 5000),
  files_submitted_at         timestamptz,
  delivery_url               text check (delivery_url is null or (delivery_url ~ '^https://' and length(delivery_url) <= 500)),
  completed_at               timestamptz,
  ip_hash                    text,
  anonymised_at              timestamptz,
  created_at                 timestamptz not null default now(),
  updated_at                 timestamptz not null default now(),
  constraint mix_orders_customer_present
    check (anonymised_at is not null or (customer_name is not null and customer_email is not null))
);

create index mix_orders_created_idx on public.mix_orders (created_at desc);
create index mix_orders_payment_intent_idx on public.mix_orders (stripe_payment_intent_id);
create index mix_orders_ip_idx on public.mix_orders (ip_hash, created_at);

comment on table public.mix_orders is
  'Mixing & Mastering orders (one track each). Price snapshot at order time. The private upload link is an HMAC of id + link_version, never stored.';

create table public.mix_order_files (
  id            uuid primary key default gen_random_uuid(),
  order_id      uuid not null references public.mix_orders(id) on delete cascade,
  slot          text not null,
  file_name     text not null check (length(file_name) between 1 and 200),
  size_bytes    bigint not null check (size_bytes > 0 and size_bytes <= 5368709120),
  mime_type     text check (mime_type is null or length(mime_type) <= 100),
  client_md5    text check (client_md5 is null or client_md5 ~ '^[0-9a-f]{32}$'),
  session_hash  text unique,                      -- sha256 of the Drive upload session URL
  drive_file_id text unique,
  drive_md5     text,
  status        text not null default 'uploading'
                check (status in ('uploading', 'received', 'accepted', 'rejected', 'removed')),
  started_at    timestamptz not null default now(),
  received_at   timestamptz,
  checked_at    timestamptz,
  checked_by    text,
  check_note    text check (check_note is null or length(check_note) <= 500)
);

create index mix_order_files_order_idx on public.mix_order_files (order_id, started_at);

create table public.mix_order_events (
  id       bigint generated always as identity primary key,
  order_id uuid not null references public.mix_orders(id) on delete cascade,
  at       timestamptz not null default now(),
  actor    text not null check (length(actor) between 1 and 80),
  action   text not null check (length(action) between 1 and 40),
  detail   jsonb not null default '{}'::jsonb
);

create index mix_order_events_order_idx on public.mix_order_events (order_id, at);

comment on table public.mix_order_events is
  'Order history: payment, uploads, submissions, technician actions. No e-mail or phone in detail.';

-- ---------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------

create function public.mix_new_reference() returns text
language sql volatile set search_path = public as $$
  select 'MIX-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8));
$$;

create function public.mix_log(p_order uuid, p_actor text, p_action text, p_detail jsonb default '{}'::jsonb)
returns void language sql volatile set search_path = public as $$
  insert into public.mix_order_events (order_id, actor, action, detail)
  values (p_order, left(coalesce(nullif(p_actor, ''), 'system'), 80), p_action, coalesce(p_detail, '{}'::jsonb));
$$;

-- Full view of one order for the API (customer portal and staff).
create function public.mix_order_json(p_order uuid)
returns jsonb language sql stable set search_path = public as $$
  select jsonb_build_object(
    'id', o.id, 'reference', o.reference, 'serviceId', o.service_id, 'serviceName', o.service_name,
    'fileProfile', o.file_profile, 'includesMastering', o.includes_mastering,
    'netCents', o.net_cents, 'vatBps', o.vat_bps, 'vatCents', o.vat_cents, 'totalCents', o.total_cents, 'currency', o.currency,
    'customerName', o.customer_name, 'customerEmail', o.customer_email, 'customerPhone', o.customer_phone,
    'trackTitle', o.track_title, 'status', o.status, 'productionStatus', o.production_status,
    'checkoutSessionId', o.stripe_checkout_session_id, 'amountPaidCents', o.amount_paid_cents, 'paidAt', o.paid_at,
    'linkVersion', o.link_version, 'linkExpiresAt', o.link_expires_at, 'linkRevokedAt', o.link_revoked_at,
    'driveFolderId', o.drive_folder_id, 'customerNotes', o.customer_notes, 'filesSubmittedAt', o.files_submitted_at,
    'deliveryUrl', o.delivery_url, 'completedAt', o.completed_at, 'createdAt', o.created_at,
    'slots', (select coalesce(jsonb_agg(jsonb_build_object(
                 'slot', s.slot, 'required', s.required,
                 'received', exists (select 1 from public.mix_order_files f
                                      where f.order_id = o.id and f.slot = s.slot and f.status in ('received', 'accepted')))), '[]'::jsonb)
                from public.mix_slots(o.file_profile) s),
    'files', (select coalesce(jsonb_agg(jsonb_build_object(
                 'id', f.id, 'slot', f.slot, 'fileName', f.file_name, 'sizeBytes', f.size_bytes, 'mimeType', f.mime_type,
                 'clientMd5', f.client_md5, 'driveFileId', f.drive_file_id, 'driveMd5', f.drive_md5, 'status', f.status,
                 'startedAt', f.started_at, 'receivedAt', f.received_at, 'checkedAt', f.checked_at,
                 'checkedBy', f.checked_by, 'checkNote', f.check_note) order by f.started_at), '[]'::jsonb)
                from public.mix_order_files f where f.order_id = o.id and f.status <> 'removed')
  )
  from public.mix_orders o where o.id = p_order;
$$;

-- ---------------------------------------------------------------------
-- Customer side (called by the API with the service key)
-- ---------------------------------------------------------------------

-- New unpaid order with the current price. At most 10 orders per hour
-- from one (hashed) address.
create function public.mix_create_order(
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
  v_vat := round(v_s.net_cents * v_s.vat_bps / 10000.0);
  insert into public.mix_orders (reference, service_id, service_name, file_profile, includes_mastering,
                                 net_cents, vat_bps, vat_cents, total_cents, currency,
                                 customer_name, customer_email, customer_phone, track_title, ip_hash)
  values (public.mix_new_reference(), v_s.id, v_s.name, v_s.file_profile, v_s.includes_mastering,
          v_s.net_cents, v_s.vat_bps, v_vat, v_s.net_cents + v_vat, v_s.currency,
          p_name, lower(p_email), nullif(p_phone, ''), nullif(p_track, ''), p_ip_hash)
  returning id into v_id;
  perform public.mix_log(v_id, 'customer', 'order_created', jsonb_build_object('service', v_s.id));
  return public.mix_order_json(v_id);
end $$;

create function public.mix_attach_session(p_order uuid, p_session text)
returns boolean language sql volatile set search_path = public as $$
  update public.mix_orders set stripe_checkout_session_id = p_session, updated_at = now()
   where id = p_order and status = 'pending_payment' and stripe_checkout_session_id is null
  returning true;
$$;

create function public.mix_find_by_session(p_session text)
returns jsonb language sql stable set search_path = public as $$
  select public.mix_order_json(id) from public.mix_orders where stripe_checkout_session_id = p_session;
$$;

create function public.mix_get_order(p_order uuid)
returns jsonb language sql stable set search_path = public as $$
  select public.mix_order_json(p_order);
$$;

-- Stripe webhook: payment verified. Idempotent. Returns the order and
-- whether THIS call made it paid. A wrong amount or currency is never
-- accepted silently: needs_review (the studio is alerted by the API).
create function public.mix_mark_paid(
  p_order uuid, p_session text, p_payment_intent text, p_amount int, p_currency text, p_link_days int
)
returns jsonb language plpgsql volatile set search_path = public as $$
declare
  v_o public.mix_orders;
  v_new text;
begin
  select * into v_o from public.mix_orders where id = p_order for update;
  if not found then
    raise exception 'ORDER_NOT_FOUND' using errcode = 'P0001';
  end if;
  if v_o.stripe_checkout_session_id is not null and v_o.stripe_checkout_session_id <> p_session then
    raise exception 'ORDER_SESSION_MISMATCH' using errcode = 'P0001';
  end if;
  if v_o.status in ('paid', 'needs_review', 'refunded') then
    return jsonb_build_object('changed', false, 'order', public.mix_order_json(p_order));
  end if;
  v_new := case
             -- full refund already received for this payment (events out of order)
             when p_payment_intent is not null
                  and exists (select 1 from public.payment_refunds r
                               where r.payment_intent_id = p_payment_intent and r.fully_refunded) then 'refunded'
             when v_o.anonymised_at is not null then 'needs_review'
             when p_amount = v_o.total_cents and lower(p_currency) = v_o.currency then 'paid'
             else 'needs_review'
           end;
  update public.mix_orders
     set status = v_new,
         link_revoked_at = case when v_new = 'refunded' then now() else link_revoked_at end,
         stripe_checkout_session_id = p_session,
         stripe_payment_intent_id = p_payment_intent,
         amount_paid_cents = p_amount,
         paid_at = now(),
         link_expires_at = now() + make_interval(days => greatest(coalesce(p_link_days, 60), 1)),
         updated_at = now()
   where id = p_order;
  perform public.mix_log(p_order, 'stripe', 'payment_verified',
    jsonb_build_object('status', v_new, 'amount', p_amount, 'currency', lower(p_currency), 'was', v_o.status));
  return jsonb_build_object('changed', true, 'order', public.mix_order_json(p_order));
end $$;

-- Checkout expired / payment failed: only an unpaid order changes.
create function public.mix_release(p_session text, p_status text)
returns boolean language plpgsql volatile set search_path = public as $$
declare
  v_id uuid;
begin
  if p_status not in ('expired', 'cancelled') then
    raise exception 'INVALID_STATUS' using errcode = 'P0001';
  end if;
  update public.mix_orders set status = p_status, updated_at = now()
   where stripe_checkout_session_id = p_session and status = 'pending_payment'
  returning id into v_id;
  if v_id is null then
    return false;
  end if;
  perform public.mix_log(v_id, 'stripe', 'checkout_' || p_status);
  return true;
end $$;

-- Full refund: order refunded and its upload link closed.
create function public.mix_record_refund(p_payment_intent text, p_fully boolean)
returns jsonb language plpgsql volatile set search_path = public as $$
declare
  v_id uuid;
begin
  select id into v_id from public.mix_orders where stripe_payment_intent_id = p_payment_intent for update;
  if v_id is null then
    return null;
  end if;
  if p_fully then
    update public.mix_orders set status = 'refunded', link_revoked_at = coalesce(link_revoked_at, now()), updated_at = now()
     where id = v_id and status <> 'refunded';
  end if;
  perform public.mix_log(v_id, 'stripe', case when p_fully then 'refunded' else 'partially_refunded' end);
  return public.mix_order_json(v_id);
end $$;

-- Drive folder of the order (created once by the API).
create function public.mix_set_folder(p_order uuid, p_folder text)
returns text language sql volatile set search_path = public as $$
  update public.mix_orders set drive_folder_id = coalesce(drive_folder_id, p_folder), updated_at = now()
   where id = p_order
  returning drive_folder_id;
$$;

-- Raises unless files may be added or changed by the customer now.
create function public.mix_assert_open(v_o public.mix_orders)
returns void language plpgsql stable set search_path = public as $$
begin
  if v_o.status <> 'paid' then
    raise exception 'ORDER_NOT_PAID' using errcode = 'P0001';
  end if;
  if v_o.link_revoked_at is not null then
    raise exception 'ORDER_LINK_REVOKED' using errcode = 'P0001';
  end if;
  if v_o.link_expires_at is null or v_o.link_expires_at <= now() then
    raise exception 'ORDER_LINK_EXPIRED' using errcode = 'P0001';
  end if;
  if v_o.production_status not in ('awaiting_files', 'files_submitted') then
    raise exception 'ORDER_FILES_LOCKED' using errcode = 'P0001';
  end if;
end $$;

create function public.mix_start_file(
  p_order uuid, p_slot text, p_name text, p_size bigint, p_mime text, p_md5 text, p_session_hash text
)
returns uuid language plpgsql volatile set search_path = public as $$
declare
  v_o  public.mix_orders;
  v_id uuid;
begin
  select * into v_o from public.mix_orders where id = p_order for update;
  if not found then
    raise exception 'ORDER_NOT_FOUND' using errcode = 'P0001';
  end if;
  perform public.mix_assert_open(v_o);
  if not exists (select 1 from public.mix_slots(v_o.file_profile) s where s.slot = p_slot) then
    raise exception 'ORDER_INVALID_SLOT' using errcode = 'P0001';
  end if;
  if (select count(*) from public.mix_order_files where order_id = p_order and status <> 'removed') >= 100 then
    raise exception 'ORDER_TOO_MANY_FILES' using errcode = 'P0001';
  end if;
  if (select coalesce(sum(size_bytes), 0) from public.mix_order_files
       where order_id = p_order and status in ('uploading', 'received', 'accepted')) + p_size > 21474836480 then
    raise exception 'ORDER_TOO_LARGE' using errcode = 'P0001';
  end if;
  insert into public.mix_order_files (order_id, slot, file_name, size_bytes, mime_type, client_md5, session_hash)
  values (p_order, p_slot, p_name, p_size, nullif(p_mime, ''), lower(p_md5), p_session_hash)
  returning id into v_id;
  perform public.mix_log(p_order, 'customer', 'upload_started', jsonb_build_object('slot', p_slot, 'size', p_size));
  return v_id;
end $$;

-- The file of an upload session, if it belongs to this order.
create function public.mix_file_by_session(p_order uuid, p_session_hash text)
returns jsonb language sql stable set search_path = public as $$
  select jsonb_build_object('id', f.id, 'slot', f.slot, 'sizeBytes', f.size_bytes, 'status', f.status, 'clientMd5', f.client_md5)
    from public.mix_order_files f where f.order_id = p_order and f.session_hash = p_session_hash;
$$;

-- Upload finished and verified by the API against Drive (size, MD5,
-- folder): the file is received.
create function public.mix_complete_file(p_order uuid, p_file uuid, p_drive_file text, p_drive_md5 text)
returns jsonb language plpgsql volatile set search_path = public as $$
declare
  v_o public.mix_orders;
  v_f public.mix_order_files;
begin
  select * into v_o from public.mix_orders where id = p_order for update;
  if not found then
    raise exception 'ORDER_NOT_FOUND' using errcode = 'P0001';
  end if;
  select * into v_f from public.mix_order_files where id = p_file and order_id = p_order for update;
  if not found then
    raise exception 'ORDER_FILE_NOT_FOUND' using errcode = 'P0001';
  end if;
  if v_f.status in ('received', 'accepted') and v_f.drive_file_id = p_drive_file then
    return public.mix_order_json(p_order);                -- repeated call
  end if;
  perform public.mix_assert_open(v_o);
  if v_f.status <> 'uploading' then
    raise exception 'ORDER_FILE_NOT_UPLOADING' using errcode = 'P0001';
  end if;
  update public.mix_order_files
     set status = 'received', drive_file_id = p_drive_file, drive_md5 = lower(p_drive_md5), received_at = now(), session_hash = null
   where id = p_file;
  update public.mix_orders set updated_at = now() where id = p_order;
  perform public.mix_log(p_order, 'customer', 'file_received', jsonb_build_object('slot', v_f.slot, 'size', v_f.size_bytes));
  return public.mix_order_json(p_order);
end $$;

-- The customer removes a wrong file (before the technician has checked).
create function public.mix_remove_file(p_order uuid, p_file uuid)
returns jsonb language plpgsql volatile set search_path = public as $$
declare
  v_o public.mix_orders;
  v_f public.mix_order_files;
begin
  select * into v_o from public.mix_orders where id = p_order for update;
  if not found then
    raise exception 'ORDER_NOT_FOUND' using errcode = 'P0001';
  end if;
  perform public.mix_assert_open(v_o);
  update public.mix_order_files set status = 'removed', session_hash = null
   where id = p_file and order_id = p_order and status in ('uploading', 'received')
  returning * into v_f;
  if v_f.id is null then
    raise exception 'ORDER_FILE_NOT_FOUND' using errcode = 'P0001';
  end if;
  -- removing a required file reopens the submission
  update public.mix_orders set production_status = 'awaiting_files', files_submitted_at = null, updated_at = now()
   where id = p_order and production_status = 'files_submitted'
     and exists (select 1 from public.mix_slots(v_o.file_profile) s
                  where s.required and not exists (select 1 from public.mix_order_files f
                                                    where f.order_id = p_order and f.slot = s.slot and f.status in ('received', 'accepted')));
  perform public.mix_log(p_order, 'customer', 'file_removed', jsonb_build_object('slot', v_f.slot, 'driveFileId', v_f.drive_file_id));
  return jsonb_build_object('driveFileId', v_f.drive_file_id, 'order', public.mix_order_json(p_order));
end $$;

create function public.mix_save_notes(p_order uuid, p_notes text)
returns jsonb language plpgsql volatile set search_path = public as $$
declare
  v_o public.mix_orders;
begin
  select * into v_o from public.mix_orders where id = p_order for update;
  if not found then
    raise exception 'ORDER_NOT_FOUND' using errcode = 'P0001';
  end if;
  perform public.mix_assert_open(v_o);
  update public.mix_orders set customer_notes = nullif(p_notes, ''), updated_at = now() where id = p_order;
  perform public.mix_log(p_order, 'customer', 'notes_saved', jsonb_build_object('length', length(coalesce(p_notes, ''))));
  return public.mix_order_json(p_order);
end $$;

-- "I have sent everything": allowed only when every required file type has
-- a received file and no upload is still running.
create function public.mix_submit_files(p_order uuid)
returns jsonb language plpgsql volatile set search_path = public as $$
declare
  v_o       public.mix_orders;
  v_missing text[];
  v_changed boolean := false;
begin
  select * into v_o from public.mix_orders where id = p_order for update;
  if not found then
    raise exception 'ORDER_NOT_FOUND' using errcode = 'P0001';
  end if;
  perform public.mix_assert_open(v_o);
  select coalesce(array_agg(s.slot), '{}') into v_missing
    from public.mix_slots(v_o.file_profile) s
   where s.required and not exists (select 1 from public.mix_order_files f
                                     where f.order_id = p_order and f.slot = s.slot and f.status in ('received', 'accepted'));
  if array_length(v_missing, 1) > 0 then
    raise exception 'ORDER_FILES_MISSING' using errcode = 'P0001', detail = array_to_string(v_missing, ',');
  end if;
  if exists (select 1 from public.mix_order_files where order_id = p_order and status = 'uploading') then
    raise exception 'ORDER_UPLOADS_RUNNING' using errcode = 'P0001';
  end if;
  if v_o.production_status = 'awaiting_files' then
    update public.mix_orders set production_status = 'files_submitted', files_submitted_at = now(), updated_at = now()
     where id = p_order;
    perform public.mix_log(p_order, 'customer', 'files_submitted');
    v_changed := true;
  end if;
  return jsonb_build_object('changed', v_changed, 'order', public.mix_order_json(p_order));
end $$;

-- ---------------------------------------------------------------------
-- Staff side
-- ---------------------------------------------------------------------

create function public.mix_admin_list(p_limit int)
returns jsonb language sql stable set search_path = public as $$
  select coalesce(jsonb_agg(x order by x->>'createdAt' desc), '[]'::jsonb) from (
    select jsonb_build_object(
      'id', o.id, 'reference', o.reference, 'serviceName', o.service_name, 'customerName', o.customer_name,
      'customerEmail', o.customer_email, 'trackTitle', o.track_title, 'status', o.status,
      'productionStatus', o.production_status, 'totalCents', o.total_cents, 'currency', o.currency,
      'paidAt', o.paid_at, 'createdAt', o.created_at,
      'filesReceived', (select count(*) from public.mix_order_files f where f.order_id = o.id and f.status in ('received', 'accepted')),
      'missingRequired', (select count(*) from public.mix_slots(o.file_profile) s
                           where s.required and not exists (select 1 from public.mix_order_files f
                                                             where f.order_id = o.id and f.slot = s.slot and f.status in ('received', 'accepted')))
    ) as x
    from public.mix_orders o
    where o.status <> 'pending_payment' or o.created_at > now() - interval '2 days'
    order by o.created_at desc
    limit least(greatest(coalesce(p_limit, 100), 1), 500)
  ) t;
$$;

create function public.mix_admin_events(p_order uuid)
returns jsonb language sql stable set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('at', e.at, 'actor', e.actor, 'action', e.action, 'detail', e.detail) order by e.at, e.id), '[]'::jsonb)
    from public.mix_order_events e where e.order_id = p_order;
$$;

-- Technician check of one file: accepted or rejected (with a note).
create function public.mix_admin_check_file(p_file uuid, p_accept boolean, p_note text, p_actor text)
returns jsonb language plpgsql volatile set search_path = public as $$
declare
  v_o public.mix_orders;
  v_f public.mix_order_files;
begin
  select o.* into v_o from public.mix_orders o
    join public.mix_order_files f on f.order_id = o.id
   where f.id = p_file for update of o;
  if not found then
    raise exception 'ORDER_FILE_NOT_FOUND' using errcode = 'P0001';
  end if;
  if v_o.status <> 'paid' then
    raise exception 'ORDER_NOT_PAID' using errcode = 'P0001';
  end if;
  if v_o.production_status not in ('awaiting_files', 'files_submitted', 'files_received') then
    raise exception 'ORDER_FILES_LOCKED' using errcode = 'P0001';
  end if;
  update public.mix_order_files
     set status = case when p_accept then 'accepted' else 'rejected' end,
         checked_at = now(), checked_by = left(p_actor, 80), check_note = nullif(left(p_note, 500), '')
   where id = p_file and status in ('received', 'accepted', 'rejected')
  returning * into v_f;
  if v_f.id is null then
    raise exception 'ORDER_FILE_NOT_FOUND' using errcode = 'P0001';
  end if;
  perform public.mix_log(v_f.order_id, p_actor, case when p_accept then 'file_accepted' else 'file_rejected' end,
                         jsonb_build_object('slot', v_f.slot, 'note', nullif(left(p_note, 500), '')));
  -- a rejected required file reopens the uploads for the customer
  if not p_accept then
    update public.mix_orders o set production_status = 'awaiting_files', files_submitted_at = null, updated_at = now()
     where o.id = v_f.order_id and o.production_status in ('files_submitted', 'files_received');
  end if;
  return public.mix_order_json(v_f.order_id);
end $$;

-- Production states. Allowed moves:
--   files_submitted -> files_received   (every required file type has an accepted file)
--   files_received  -> in_production
--   in_production   -> completed        (needs an https delivery link)
--   any (not completed) -> awaiting_files (ask the customer for more files)
create function public.mix_admin_set_status(p_order uuid, p_status text, p_delivery_url text, p_actor text)
returns jsonb language plpgsql volatile set search_path = public as $$
declare
  v_o       public.mix_orders;
  v_missing int;
begin
  select * into v_o from public.mix_orders where id = p_order for update;
  if not found then
    raise exception 'ORDER_NOT_FOUND' using errcode = 'P0001';
  end if;
  if v_o.status <> 'paid' then
    raise exception 'ORDER_NOT_PAID' using errcode = 'P0001';
  end if;
  if p_status = 'files_received' then
    if v_o.production_status <> 'files_submitted' then
      raise exception 'ORDER_BAD_TRANSITION' using errcode = 'P0001', detail = v_o.production_status || ' -> ' || p_status;
    end if;
    select count(*) into v_missing from public.mix_slots(v_o.file_profile) s
     where s.required and not exists (select 1 from public.mix_order_files f
                                       where f.order_id = p_order and f.slot = s.slot and f.status = 'accepted');
    if v_missing > 0 then
      raise exception 'ORDER_FILES_NOT_CHECKED' using errcode = 'P0001';
    end if;
  elsif p_status = 'in_production' then
    if v_o.production_status <> 'files_received' then
      raise exception 'ORDER_BAD_TRANSITION' using errcode = 'P0001', detail = v_o.production_status || ' -> ' || p_status;
    end if;
  elsif p_status = 'completed' then
    if v_o.production_status <> 'in_production' then
      raise exception 'ORDER_BAD_TRANSITION' using errcode = 'P0001', detail = v_o.production_status || ' -> ' || p_status;
    end if;
    if p_delivery_url is null or p_delivery_url !~ '^https://' or length(p_delivery_url) > 500 then
      raise exception 'ORDER_DELIVERY_URL_REQUIRED' using errcode = 'P0001';
    end if;
  elsif p_status = 'awaiting_files' then
    if v_o.production_status = 'completed' then
      raise exception 'ORDER_BAD_TRANSITION' using errcode = 'P0001', detail = v_o.production_status || ' -> ' || p_status;
    end if;
  else
    raise exception 'ORDER_BAD_TRANSITION' using errcode = 'P0001', detail = v_o.production_status || ' -> ' || coalesce(p_status, '?');
  end if;

  update public.mix_orders
     set production_status = p_status,
         files_submitted_at = case when p_status = 'awaiting_files' then null else files_submitted_at end,
         delivery_url = case when p_status = 'completed' then p_delivery_url else delivery_url end,
         completed_at = case when p_status = 'completed' then now() else completed_at end,
         updated_at = now()
   where id = p_order;
  perform public.mix_log(p_order, p_actor, 'status_' || p_status, jsonb_build_object('from', v_o.production_status));
  return public.mix_order_json(p_order);
end $$;

-- Upload link: revoke (new version, closed) or renew (new version, open,
-- new expiry). Any previous link stops working in both cases.
create function public.mix_admin_link(p_order uuid, p_action text, p_days int, p_actor text)
returns jsonb language plpgsql volatile set search_path = public as $$
begin
  if p_action not in ('revoke', 'renew') then
    raise exception 'INVALID_ACTION' using errcode = 'P0001';
  end if;
  update public.mix_orders
     set link_version = link_version + 1,
         link_revoked_at = case when p_action = 'revoke' then now() else null end,
         link_expires_at = case when p_action = 'renew' then now() + make_interval(days => least(greatest(coalesce(p_days, 30), 1), 365))
                                else link_expires_at end,
         updated_at = now()
   where id = p_order and status = 'paid';
  if not found then
    raise exception 'ORDER_NOT_PAID' using errcode = 'P0001';
  end if;
  perform public.mix_log(p_order, p_actor, 'link_' || p_action);
  return public.mix_order_json(p_order);
end $$;

-- ---------------------------------------------------------------------
-- Personal data minimisation (GDPR)
-- ---------------------------------------------------------------------

-- Run daily (pg_cron, after approval). Paid, refunded and needs_review
-- orders are accounting records and are NOT touched here; their retention
-- period is a decision of the studio.
--   * ip_hash serves only the 1-hour order limit: removed after p_ip_after;
--   * orders never paid (pending_payment, expired, cancelled; no paid_at)
--     lose name, e-mail, phone, track title and notes after p_unpaid_after.
create function public.mix_purge_personal_data(
  p_unpaid_after interval default interval '30 days', p_ip_after interval default interval '2 days'
)
returns jsonb language plpgsql volatile set search_path = public as $$
declare
  v_ip   int;
  v_gone int;
begin
  if p_unpaid_after is null or p_ip_after is null
     or p_unpaid_after < interval '1 day' or p_ip_after < interval '2 hours' then
    raise exception 'INVALID_INTERVAL' using errcode = 'P0001';
  end if;
  update public.mix_orders set ip_hash = null
   where ip_hash is not null and created_at < now() - p_ip_after;
  get diagnostics v_ip = row_count;
  with gone as (
    update public.mix_orders
       set customer_name = null, customer_email = null, customer_phone = null, track_title = null,
           customer_notes = null, ip_hash = null, anonymised_at = now(), updated_at = now()
     where anonymised_at is null and paid_at is null
       and status in ('pending_payment', 'expired', 'cancelled')
       and created_at < now() - p_unpaid_after
    returning id
  )
  insert into public.mix_order_events (order_id, actor, action)
  select id, 'system', 'personal_data_removed' from gone;
  get diagnostics v_gone = row_count;
  return jsonb_build_object('addressHashesRemoved', v_ip, 'unpaidOrdersAnonymised', v_gone);
end $$;

-- ---------------------------------------------------------------------
-- Security
-- ---------------------------------------------------------------------

alter table public.mix_services     enable row level security;
alter table public.mix_orders       enable row level security;
alter table public.mix_order_files  enable row level security;
alter table public.mix_order_events enable row level security;

create or replace function pg_temp.mrkll_m6_privileges() returns void language plpgsql as $$
declare
  r text;
  f text;
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select on public.mix_services to service_role;
    grant select, insert, update on public.mix_orders, public.mix_order_files to service_role;
    revoke delete, truncate on public.mix_orders, public.mix_order_files from service_role;
    grant select, insert on public.mix_order_events to service_role;
    revoke update, delete, truncate on public.mix_order_events from service_role;
  end if;
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on public.mix_services, public.mix_orders, public.mix_order_files, public.mix_order_events from %I', r);
    end if;
  end loop;

  foreach f in array array[
    'public.mix_slots(text)',
    'public.mix_new_reference()',
    'public.mix_log(uuid, text, text, jsonb)',
    'public.mix_order_json(uuid)',
    'public.mix_create_order(text, text, text, text, text, text)',
    'public.mix_attach_session(uuid, text)',
    'public.mix_find_by_session(text)',
    'public.mix_get_order(uuid)',
    'public.mix_mark_paid(uuid, text, text, int, text, int)',
    'public.mix_release(text, text)',
    'public.mix_record_refund(text, boolean)',
    'public.mix_set_folder(uuid, text)',
    'public.mix_assert_open(public.mix_orders)',
    'public.mix_start_file(uuid, text, text, bigint, text, text, text)',
    'public.mix_file_by_session(uuid, text)',
    'public.mix_complete_file(uuid, uuid, text, text)',
    'public.mix_remove_file(uuid, uuid)',
    'public.mix_save_notes(uuid, text)',
    'public.mix_submit_files(uuid)',
    'public.mix_admin_list(int)',
    'public.mix_admin_events(uuid)',
    'public.mix_admin_check_file(uuid, boolean, text, text)',
    'public.mix_admin_set_status(uuid, text, text, text)',
    'public.mix_admin_link(uuid, text, int, text)',
    'public.mix_purge_personal_data(interval, interval)'
  ] loop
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
  end loop;
end $$;
select pg_temp.mrkll_m6_privileges();

commit;

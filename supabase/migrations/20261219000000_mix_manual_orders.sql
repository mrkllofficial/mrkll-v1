-- =====================================================================
-- MRKLL Studios — migration 10: Mix & Master orders confirmed by staff
-- (no online payment)
-- Run after migrations 6, 7 (20261215…, 20261216…) and 9
-- (20261218000000_booking_requests.sql). Run once.
--
-- A Mix & Master request registered from the website (migration 9) is
-- confirmed by staff in the staff area. That creates an order in the
-- distinct state 'confirmed' with payment_method 'manual':
--
--   * an order is 'paid' ONLY from the verified Stripe webhook, as before
--     (mix_mark_paid). A manual order can never become 'paid': a check
--     constraint keeps paid_at, amount_paid_cents and every Stripe id NULL
--     for payment_method 'manual'. No payment is recorded or implied;
--   * the price is a snapshot of the catalogue (mix_services, equal to
--     api/_lib/catalog.js), and staff must confirm the exact total they
--     see: a different amount is refused, never overwritten silently;
--   * who confirmed and when (confirmed_by / confirmed_at), the request it
--     came from (request_id), an order event and an audit row;
--   * one helper, mix_order_active(status) = paid OR confirmed, replaces
--     "status = 'paid'" in every function that opens the upload portal or
--     a staff action on files (8 functions below). Everything else in
--     those functions is unchanged: link version / revocation / expiry,
--     file ownership, limits, technician checks. A confirmed order gets
--     exactly the protection of a paid one, no more access;
--   * the private upload link is issued by the API with the existing
--     mechanism (HMAC token, only its SHA-256 stored, link_version);
--   * retention: a confirmed order is never anonymised or deleted
--     automatically (mix_purge_personal_data only touches never-paid
--     pending / expired / cancelled orders, unchanged). It stays until
--     staff archive it, which needs it to be completed (or cancelled).
--     mix_admin_cancel_manual cancels a manual order that has no files yet
--     (no-show); like any never-paid cancelled order its customer data is
--     then anonymised by the existing purge after 30 days. Audio files on
--     Drive are never deleted by the database.
--
-- Changes to earlier objects:
--   * mix_orders.status also accepts 'confirmed'; new columns
--     payment_method (default 'stripe' for every existing order),
--     confirmed_by, confirmed_at, request_id; two new check constraints;
--   * booking_requests (migration 9): new column mix_order_id; a confirmed
--     request points at its booking OR its order;
--   * replaced with the same bodies except the noted change:
--     mix_order_json, mix_admin_list2, request_json (new keys only);
--     mix_assert_open, mix_admin_check_file, mix_admin_set_status,
--     mix_admin_link, mix_set_file_role, mix_enqueue_analysis,
--     mix_decide_classification, mix_admin_archive ('paid' ->
--     mix_order_active(status)).
-- Nothing is deleted. Nothing readable with a public key.
-- =====================================================================
-- Note: no DO blocks (the Supabase SQL Editor rejects them); checks run in
-- session-only pg_temp functions instead, inside the same transaction.

begin;

create or replace function pg_temp.mrkll_m10_guard() returns void language plpgsql as $$
begin
  if to_regclass('public.mix_access_tokens') is null or to_regprocedure('public.mix_admin_archive(uuid, text)') is null then
    raise exception 'Run migrations 20261215000000 and 20261216000000 (Mixing & Mastering orders and portal) first.';
  end if;
  if to_regclass('public.booking_requests') is null then
    raise exception 'Run migration 20261218000000_booking_requests.sql first.';
  end if;
  if exists (select 1 from information_schema.columns
             where table_schema = 'public' and table_name = 'mix_orders' and column_name = 'payment_method') then
    raise exception 'Migration 10 is already applied (mix_orders.payment_method exists): skip this file.';
  end if;
end $$;
select pg_temp.mrkll_m10_guard();

-- ---------------------------------------------------------------------
-- Columns and constraints
-- ---------------------------------------------------------------------

alter table public.mix_orders drop constraint mix_orders_status_check;
alter table public.mix_orders add constraint mix_orders_status_check
  check (status in ('pending_payment', 'paid', 'confirmed', 'needs_review', 'expired', 'cancelled', 'refunded'));

alter table public.mix_orders
  add column payment_method text not null default 'stripe' check (payment_method in ('stripe', 'manual')),
  add column confirmed_by   text check (confirmed_by is null or length(confirmed_by) between 1 and 80),
  add column confirmed_at   timestamptz,
  add column request_id     uuid unique references public.booking_requests(id),
  -- a manual order never carries a payment
  add constraint mix_orders_manual_unpaid check (
    payment_method = 'stripe'
    or (status in ('confirmed', 'cancelled') and paid_at is null and amount_paid_cents is null
        and stripe_checkout_session_id is null and stripe_payment_intent_id is null)),
  add constraint mix_orders_confirmed_is_manual check (
    status <> 'confirmed' or (payment_method = 'manual' and confirmed_at is not null and confirmed_by is not null));

comment on column public.mix_orders.payment_method is
  'stripe: paid online (status paid only from the verified webhook). manual: confirmed by staff after a WhatsApp request; no payment recorded here.';

alter table public.booking_requests
  add column mix_order_id uuid unique references public.mix_orders(id);
alter table public.booking_requests drop constraint booking_requests_confirmed_has_booking;
alter table public.booking_requests add constraint booking_requests_confirmed_has_booking
  check (status <> 'confirmed' or booking_id is not null or mix_order_id is not null);
alter table public.booking_requests add constraint booking_requests_order_only_confirmed
  check (mix_order_id is null or status = 'confirmed');

-- ---------------------------------------------------------------------
-- Active orders: paid online, or confirmed by staff
-- ---------------------------------------------------------------------

create function public.mix_order_active(p_status text) returns boolean
language sql immutable set search_path = public as $$
  select coalesce(p_status in ('paid', 'confirmed'), false);
$$;

-- mix_order_json: same body as migration 6, plus paymentMethod / confirmedBy / confirmedAt.
create or replace function public.mix_order_json(p_order uuid)
returns jsonb language sql stable set search_path = public as $$
  select jsonb_build_object(
    'id', o.id, 'reference', o.reference, 'serviceId', o.service_id, 'serviceName', o.service_name,
    'fileProfile', o.file_profile, 'includesMastering', o.includes_mastering,
    'netCents', o.net_cents, 'vatBps', o.vat_bps, 'vatCents', o.vat_cents, 'totalCents', o.total_cents, 'currency', o.currency,
    'customerName', o.customer_name, 'customerEmail', o.customer_email, 'customerPhone', o.customer_phone,
    'trackTitle', o.track_title, 'status', o.status, 'productionStatus', o.production_status,
    'checkoutSessionId', o.stripe_checkout_session_id, 'amountPaidCents', o.amount_paid_cents, 'paidAt', o.paid_at,
    'paymentMethod', o.payment_method, 'confirmedBy', o.confirmed_by, 'confirmedAt', o.confirmed_at,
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

-- mix_assert_open: same body as migration 6: 'paid' -> mix_order_active(status).
create or replace function public.mix_assert_open(v_o public.mix_orders)
returns void language plpgsql stable set search_path = public as $$
begin
  if not public.mix_order_active(v_o.status) then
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

-- mix_admin_check_file: same body as migration 6: 'paid' -> mix_order_active(status).
create or replace function public.mix_admin_check_file(p_file uuid, p_accept boolean, p_note text, p_actor text)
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
  if not public.mix_order_active(v_o.status) then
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

-- mix_admin_set_status: same body as migration 6: 'paid' -> mix_order_active(status).
create or replace function public.mix_admin_set_status(p_order uuid, p_status text, p_delivery_url text, p_actor text)
returns jsonb language plpgsql volatile set search_path = public as $$
declare
  v_o       public.mix_orders;
  v_missing int;
begin
  select * into v_o from public.mix_orders where id = p_order for update;
  if not found then
    raise exception 'ORDER_NOT_FOUND' using errcode = 'P0001';
  end if;
  if not public.mix_order_active(v_o.status) then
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

-- mix_set_file_role: same body as migration 7: 'paid' -> mix_order_active(status).
create or replace function public.mix_set_file_role(p_order uuid, p_file uuid, p_slot text, p_actor text, p_staff boolean)
returns jsonb language plpgsql volatile set search_path = public as $$
declare
  v_o public.mix_orders;
  v_f public.mix_order_files;
begin
  select * into v_o from public.mix_orders where id = p_order for update;
  if not found then
    raise exception 'ORDER_NOT_FOUND' using errcode = 'P0001';
  end if;
  if p_staff then
    if not public.mix_order_active(v_o.status) then
      raise exception 'ORDER_NOT_PAID' using errcode = 'P0001';
    end if;
    if v_o.production_status in ('in_production', 'completed') then
      raise exception 'ORDER_FILES_LOCKED' using errcode = 'P0001';
    end if;
  else
    perform public.mix_assert_open(v_o);
  end if;
  if not exists (select 1 from public.mix_slots(v_o.file_profile) s where s.slot = p_slot) then
    raise exception 'ORDER_INVALID_SLOT' using errcode = 'P0001';
  end if;
  select * into v_f from public.mix_order_files where id = p_file and order_id = p_order for update;
  if not found or v_f.status = 'removed' or (not p_staff and v_f.status not in ('uploading', 'received', 'rejected')) then
    raise exception 'ORDER_FILE_NOT_FOUND' using errcode = 'P0001';
  end if;
  if v_f.slot = p_slot then
    return public.mix_order_json(p_order);
  end if;
  update public.mix_order_files set slot = p_slot where id = p_file;
  insert into public.mix_review_decisions (order_id, file_id, actor, action, before, after)
  values (p_order, p_file, left(coalesce(nullif(p_actor, ''), 'customer'), 80), 'assign_role',
          jsonb_build_object('slot', v_f.slot), jsonb_build_object('slot', p_slot));
  perform public.mix_log(p_order, left(coalesce(nullif(p_actor, ''), 'customer'), 80), 'file_role_changed',
                         jsonb_build_object('from', v_f.slot, 'to', p_slot));
  -- a required type left empty reopens the submission
  update public.mix_orders set production_status = 'awaiting_files', files_submitted_at = null, updated_at = now()
   where id = p_order and production_status in ('files_submitted', 'files_received')
     and exists (select 1 from public.mix_slots(v_o.file_profile) s
                  where s.required and not exists (select 1 from public.mix_order_files f
                                                    where f.order_id = p_order and f.slot = s.slot and f.status in ('received', 'accepted')));
  return public.mix_order_json(p_order);
end $$;

-- mix_enqueue_analysis: same body as migration 7: 'paid' -> mix_order_active(status).
create or replace function public.mix_enqueue_analysis(p_order uuid, p_actor text)
returns jsonb language plpgsql volatile set search_path = public as $$
declare
  v_o    public.mix_orders;
  v_kind text;
  v_job  public.mix_analysis_jobs;
begin
  select * into v_o from public.mix_orders where id = p_order for update;
  if not found then
    raise exception 'ORDER_NOT_FOUND' using errcode = 'P0001';
  end if;
  if not public.mix_order_active(v_o.status) then
    raise exception 'ORDER_NOT_PAID' using errcode = 'P0001';
  end if;
  if v_o.production_status not in ('files_submitted', 'files_received') then
    raise exception 'ORDER_FILES_NOT_SUBMITTED' using errcode = 'P0001';
  end if;
  v_kind := case v_o.file_profile when 'stems' then 'stem_classification'
                                  when 'beat_vocals' then 'role_validation'
                                  else 'master_validation' end;
  select * into v_job from public.mix_analysis_jobs where order_id = p_order and status in ('queued', 'running');
  if found then
    return jsonb_build_object('created', false, 'id', v_job.id, 'kind', v_job.kind, 'status', v_job.status);
  end if;
  insert into public.mix_analysis_jobs (order_id, kind, requested_by)
  values (p_order, v_kind, left(coalesce(nullif(p_actor, ''), 'system'), 80))
  returning * into v_job;
  perform public.mix_log(p_order, left(coalesce(nullif(p_actor, ''), 'system'), 80), 'analysis_queued', jsonb_build_object('kind', v_kind));
  if p_actor is not null and p_actor not in ('system', 'customer') then
    insert into public.mix_review_decisions (order_id, actor, action, after)
    values (p_order, left(p_actor, 80), 'reprocess', jsonb_build_object('job', v_job.id, 'kind', v_kind));
  end if;
  return jsonb_build_object('created', true, 'id', v_job.id, 'kind', v_job.kind, 'status', v_job.status);
end $$;

-- mix_decide_classification: same body as migration 7: 'paid' -> mix_order_active(status).
create or replace function public.mix_decide_classification(p_id bigint, p_action text, p_category text, p_family text, p_actor text)
returns jsonb language plpgsql volatile set search_path = public as $$
declare
  v_c public.mix_classifications;
  v_o public.mix_orders;
begin
  if p_action not in ('approve', 'correct') then
    raise exception 'INVALID_ACTION' using errcode = 'P0001';
  end if;
  select * into v_c from public.mix_classifications where id = p_id and superseded_at is null for update;
  if not found then
    raise exception 'CLASSIFICATION_NOT_FOUND' using errcode = 'P0001';
  end if;
  select o.* into v_o from public.mix_orders o join public.mix_order_files f on f.order_id = o.id where f.id = v_c.file_id;
  if not public.mix_order_active(v_o.status) then
    raise exception 'ORDER_NOT_PAID' using errcode = 'P0001';
  end if;
  if p_action = 'correct' and (p_category is null or p_category !~ '^[a-z_]{2,40}$'
                               or p_family not in ('drums', 'bass', 'melodic', 'vocals', 'fx', 'other')) then
    raise exception 'INVALID_CATEGORY' using errcode = 'P0001';
  end if;
  update public.mix_classifications
     set status = case when p_action = 'approve' then 'approved' else 'corrected' end,
         final_category = case when p_action = 'approve' then v_c.category else p_category end,
         final_family = case when p_action = 'approve' then v_c.family else p_family end,
         decided_by = left(p_actor, 80), decided_at = now()
   where id = p_id
  returning * into v_c;
  insert into public.mix_review_decisions (order_id, file_id, classification_id, actor, action, before, after)
  values (v_o.id, v_c.file_id, v_c.id, left(p_actor, 80), p_action,
          jsonb_build_object('suggested', v_c.category, 'confidence', v_c.confidence, 'decision', v_c.decision),
          jsonb_build_object('category', v_c.final_category, 'family', v_c.final_family));
  return jsonb_build_object('id', v_c.id, 'fileId', v_c.file_id, 'orderId', v_o.id, 'category', v_c.final_category, 'family', v_c.final_family);
end $$;

-- mix_admin_link: same body as migration 6: 'paid' -> mix_order_active(status).
create or replace function public.mix_admin_link(p_order uuid, p_action text, p_days int, p_actor text)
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
   where id = p_order and public.mix_order_active(status);
  if not found then
    raise exception 'ORDER_NOT_PAID' using errcode = 'P0001';
  end if;
  perform public.mix_log(p_order, p_actor, 'link_' || p_action);
  return public.mix_order_json(p_order);
end $$;

-- mix_admin_archive: same body as migration 7: 'paid' -> mix_order_active(status).
create or replace function public.mix_admin_archive(p_order uuid, p_actor text)
returns jsonb language plpgsql volatile set search_path = public as $$
declare
  v_o public.mix_orders;
begin
  select * into v_o from public.mix_orders where id = p_order for update;
  if not found then
    raise exception 'ORDER_NOT_FOUND' using errcode = 'P0001';
  end if;
  if v_o.archived_at is not null then
    return public.mix_order_json(p_order);
  end if;
  if not (v_o.status in ('refunded', 'expired', 'cancelled') or (public.mix_order_active(v_o.status) and v_o.production_status = 'completed')) then
    raise exception 'ORDER_NOT_FINISHED' using errcode = 'P0001';
  end if;
  update public.mix_orders set archived_at = now(), updated_at = now() where id = p_order;
  insert into public.mix_review_decisions (order_id, actor, action, before, after)
  values (p_order, left(p_actor, 80), 'archive', jsonb_build_object('status', v_o.status, 'production', v_o.production_status), '{}'::jsonb);
  perform public.mix_log(p_order, p_actor, 'archived');
  return public.mix_order_json(p_order);
end $$;

-- mix_admin_list2: same body as migration 7, plus paymentMethod / confirmedAt.
create or replace function public.mix_admin_list2(p_limit int, p_include_archived boolean)
returns jsonb language sql stable set search_path = public as $$
  select coalesce(jsonb_agg(x order by x->>'createdAt' desc), '[]'::jsonb) from (
    select jsonb_build_object(
      'id', o.id, 'reference', o.reference, 'serviceId', o.service_id, 'serviceName', o.service_name,
      'customerName', o.customer_name, 'customerEmail', o.customer_email, 'artistName', o.artist_name,
      'trackTitle', o.track_title, 'status', o.status, 'productionStatus', o.production_status,
      'lifecycle', public.mix_lifecycle(o.id), 'totalCents', o.total_cents, 'currency', o.currency,
      'paidAt', o.paid_at, 'createdAt', o.created_at, 'archivedAt', o.archived_at,
      'paymentMethod', o.payment_method, 'confirmedAt', o.confirmed_at,
      'filesReceived', (select count(*) from public.mix_order_files f where f.order_id = o.id and f.status in ('received', 'accepted')),
      'missingRequired', (select count(*) from public.mix_slots(o.file_profile) s
                           where s.required and not exists (select 1 from public.mix_order_files f
                                                             where f.order_id = o.id and f.slot = s.slot and f.status in ('received', 'accepted'))),
      'toReview', (select count(*) from public.mix_classifications c join public.mix_order_files f on f.id = c.file_id
                    where f.order_id = o.id and f.status <> 'removed' and c.superseded_at is null and c.status = 'pending' and c.decision <> 'auto')
    ) as x
    from public.mix_orders o
    where (o.status <> 'pending_payment' or o.created_at > now() - interval '2 days')
      and (coalesce(p_include_archived, false) or o.archived_at is null)
    order by o.created_at desc
    limit least(greatest(coalesce(p_limit, 100), 1), 500)
  ) t;
$$;

-- request_json: same body as migration 9, plus mixOrder.
create or replace function public.request_json(p_id uuid)
returns jsonb language sql stable set search_path = public as $$
  select jsonb_build_object(
    'id', r.id, 'reference', r.reference, 'kind', r.kind, 'serviceId', r.service_id, 'serviceLabel', r.service_label,
    'durationMinutes', r.duration_minutes,
    'startDate', to_char(r.starts_at at time zone s.timezone, 'YYYY-MM-DD'),
    'startTime', to_char(r.starts_at at time zone s.timezone, 'HH24:MI'),
    'endDate', to_char(r.ends_at at time zone s.timezone, 'YYYY-MM-DD'),
    'endTime', to_char(r.ends_at at time zone s.timezone, 'HH24:MI'),
    'preferredDate', r.preferred_date,
    'grossCents', r.gross_cents, 'netCents', r.net_cents, 'vatCents', r.vat_cents, 'vatBps', r.vat_bps, 'currency', r.currency,
    'status', r.status, 'staffNote', r.staff_note, 'shortNotice', r.short_notice,
    'withinNotice', r.starts_at is not null and r.starts_at < now() + make_interval(hours => s.min_notice_hours),
    'createdAt', public.agenda_local(r.created_at), 'contactedAt', public.agenda_local(r.contacted_at),
    'decidedAt', public.agenda_local(r.decided_at), 'decidedBy', r.decided_by,
    'expiresAt', public.agenda_local(case when r.status in ('prepared', 'contacted')
                                          then least(r.created_at + interval '90 days', coalesce(r.starts_at, 'infinity'::timestamptz)) end),
    'booking', (select jsonb_build_object('id', b.id, 'reference', b.reference, 'status', b.status::text, 'kind', b.admin_kind,
                                          'start', public.agenda_local(b.starts_at), 'end', public.agenda_local(b.ends_at),
                                          'priceCents', b.price_cents)
                  from public.bookings b where b.id = r.booking_id),
    'mixOrder', (select jsonb_build_object('id', o.id, 'reference', o.reference, 'status', o.status,
                                           'productionStatus', o.production_status, 'totalCents', o.total_cents)
                   from public.mix_orders o where o.id = r.mix_order_id),
    'conflicts', case when r.status in ('prepared', 'contacted') and r.starts_at is not null and r.ends_at is not null then
        (select coalesce(jsonb_agg(c.what order by c.at), '[]'::jsonb) from (
           select b.starts_at as at, public.agenda_describe_booking(b) as what
             from public.bookings b
            where b.during && tstzrange(r.starts_at, r.ends_at + make_interval(mins => s.buffer_minutes), '[)')
              and (b.status in ('confirmed', 'needs_review') or (b.status = 'pending_payment' and b.hold_expires_at > now()))
           union all
           select lower(bp.period), public.agenda_describe_blackout(bp)
             from public.blackout_periods bp
            where bp.period && tstzrange(r.starts_at, r.ends_at, '[)')) c)
      else '[]'::jsonb end,
    'overlappingRequests', case when r.status in ('prepared', 'contacted') and r.starts_at is not null and r.ends_at is not null then
        (select coalesce(jsonb_agg(o.reference order by o.created_at), '[]'::jsonb)
           from public.booking_requests o
          where o.id <> r.id and o.status in ('prepared', 'contacted') and o.starts_at is not null and o.ends_at is not null
            and tstzrange(o.starts_at, o.ends_at, '[)') && tstzrange(r.starts_at, r.ends_at, '[)'))
      else '[]'::jsonb end
  )
  from public.booking_requests r cross join public.studio_settings s
  where r.id = p_id;
$$;
-- ---------------------------------------------------------------------
-- Staff: confirm a Mix & Master request as an order (no payment)
-- ---------------------------------------------------------------------
-- p_service_id: null = the requested service (required for a project
-- request). p_total_cents: the total (VAT included) staff confirmed with
-- the customer; it must equal the catalogue price of the service.
-- A repeated call for a request already confirmed returns its order.
create function public.mix_confirm_request(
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
  v_vat := round(v_s.net_cents * v_s.vat_bps / 10000.0);
  if p_total_cents is null or p_total_cents <> v_s.net_cents + v_vat then
    raise exception 'ORDER_PRICE_MISMATCH' using errcode = 'P0001',
      detail = 'The price of ' || v_s.name || ' is ' || to_char((v_s.net_cents + v_vat) / 100.0, 'FM999990.00')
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
        v_s.net_cents, v_s.vat_bps, v_vat, v_s.net_cents + v_vat, v_s.currency,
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
    'request', v_r.reference, 'service', v_s.id, 'totalCents', v_s.net_cents + v_vat));
  insert into public.admin_audit_log (actor, action, entity, entity_id, summary)
  values (v_actor, 'confirm', 'request', p_request, jsonb_strip_nulls(jsonb_build_object(
    'reference', v_r.reference, 'kind', 'mix', 'order', v_ref, 'service', v_s.id,
    'price_cents', v_s.net_cents + v_vat,
    'requested_price_cents', case when v_r.gross_cents is distinct from v_s.net_cents + v_vat then v_r.gross_cents end)));

  return jsonb_build_object('created', true, 'order', public.mix_order_json(v_id), 'request', public.request_json(p_request));
end $$;

-- A manual order the customer will not go ahead with: cancelled and its
-- upload link closed. Only before any file was uploaded (files are never
-- deleted). Paid (Stripe) orders are refunded through Stripe instead.
create function public.mix_admin_cancel_manual(p_order uuid, p_actor text)
returns jsonb language plpgsql volatile set search_path = public as $$
declare
  v_o public.mix_orders;
begin
  if nullif(btrim(coalesce(p_actor, '')), '') is null then
    raise exception 'INVALID_ACTION' using errcode = 'P0001';
  end if;
  select * into v_o from public.mix_orders where id = p_order for update;
  if not found then
    raise exception 'ORDER_NOT_FOUND' using errcode = 'P0001';
  end if;
  if v_o.payment_method <> 'manual' or v_o.status <> 'confirmed' then
    raise exception 'ORDER_NOT_MANUAL' using errcode = 'P0001';
  end if;
  if v_o.production_status <> 'awaiting_files'
     or exists (select 1 from public.mix_order_files f where f.order_id = p_order and f.status in ('uploading', 'received', 'accepted')) then
    raise exception 'ORDER_HAS_FILES' using errcode = 'P0001';
  end if;
  update public.mix_orders
     set status = 'cancelled', link_revoked_at = coalesce(link_revoked_at, now()), updated_at = now()
   where id = p_order;
  perform public.mix_log(p_order, left(p_actor, 80), 'order_cancelled_manually');
  return public.mix_order_json(p_order);
end $$;

-- ---------------------------------------------------------------------
-- Security
-- ---------------------------------------------------------------------

create or replace function pg_temp.mrkll_m10_privileges() returns void language plpgsql as $$
declare
  f text;
begin
  foreach f in array array[
    'public.mix_order_active(text)',
    'public.mix_order_json(uuid)',
    'public.mix_assert_open(public.mix_orders)',
    'public.mix_admin_check_file(uuid, boolean, text, text)',
    'public.mix_admin_set_status(uuid, text, text, text)',
    'public.mix_admin_link(uuid, text, int, text)',
    'public.mix_set_file_role(uuid, uuid, text, text, boolean)',
    'public.mix_enqueue_analysis(uuid, text)',
    'public.mix_decide_classification(bigint, text, text, text, text)',
    'public.mix_admin_archive(uuid, text)',
    'public.mix_admin_list2(int, boolean)',
    'public.request_json(uuid)',
    'public.mix_confirm_request(uuid, text, int, text, text, text, text, text, int, text)',
    'public.mix_admin_cancel_manual(uuid, text)'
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
select pg_temp.mrkll_m10_privileges();

commit;

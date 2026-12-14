-- =====================================================================
-- MRKLL — Mix & Master orders confirmed by staff (migration 10)
-- A confirmed order is never 'paid'; it opens the same private portal as
-- a paid order with the same protections (token version, revocation,
-- expiry, ownership); manual archiving only; existing paid orders and
-- payment records unchanged.
-- Everything runs inside one transaction and is rolled back.
-- =====================================================================

\set ON_ERROR_STOP on
set client_min_messages = warning;
begin;

create function pg_temp.ok(cond boolean, label text) returns void language plpgsql as $$
begin
  if cond is not true then raise exception 'FAIL: %', label; end if;
  raise notice 'ok - %', label;
end $$;

create function pg_temp.fails(sql text, expected text, label text, expected_detail text default null) returns void language plpgsql as $$
declare msg text; det text;
begin
  begin
    execute sql;
  exception when others then
    get stacked diagnostics msg = message_text, det = pg_exception_detail;
  end;
  if msg is null then raise exception 'FAIL: % (no error raised)', label; end if;
  if position(expected in msg) = 0 then
    raise exception 'FAIL: % (expected "%", got "%")', label, expected, msg;
  end if;
  if expected_detail is not null and position(expected_detail in coalesce(det, '')) = 0 then
    raise exception 'FAIL: % (expected detail "%", got "%")', label, expected_detail, det;
  end if;
  raise notice 'ok - %', label;
end $$;

create function pg_temp.paid_order(p_service text) returns uuid language plpgsql as $$
declare v uuid;
begin
  v := (public.mix_create_order(p_service, 'Paid Customer', 'paid@example.com', null, 'Song', null)->>'id')::uuid;
  perform public.mix_attach_session(v, 'cs_' || replace(v::text, '-', ''));
  perform public.mix_mark_paid(v, 'cs_' || replace(v::text, '-', ''), 'pi_' || replace(v::text, '-', ''),
                               (select total_cents from public.mix_orders where id = v), 'eur', 60);
  return v;
end $$;

create function pg_temp.upload(p_order uuid, p_slot text) returns uuid language plpgsql as $$
declare v uuid;
begin
  v := public.mix_start_file(p_order, p_slot, p_slot || '.wav', 1000, 'audio/wav', md5(p_slot), md5(random()::text));
  perform public.mix_complete_file(p_order, v, 'drive_' || replace(v::text, '-', ''), md5(p_slot));
  return v;
end $$;

create function pg_temp.mix_request(p_key text, p_service text default 'mix-bv') returns uuid language plpgsql as $$
declare v_ref text; v_net int; v_vat int;
begin
  select net_cents, round(net_cents * vat_bps / 10000.0)::int into v_net, v_vat from mix_services where id = p_service;
  v_ref := request_create(p_key, 'mix', p_service, p_service, null, null, null, v_net + v_vat, v_net, v_vat, 2100, null)->>'reference';
  return (select id from booking_requests where reference = v_ref);
end $$;

create function pg_temp.confirm_sql(p_request uuid, p_total int, p_email text default 'ana@example.com') returns text language sql as $$
  select format('select mix_confirm_request(%L, null, %s, %L, %L, null, %L, null, null, %L)', p_request, coalesce(p_total::text, 'null'), 'Ana Manual', p_email, 'Song', 'Carlo');
$$;

create temporary table t (k text primary key, id uuid);
set client_min_messages = notice;

-- ---------- 1. existing paid orders are unchanged ------------------------------
insert into t values ('paid', pg_temp.paid_order('mix-stems'));
select pg_temp.ok((select status = 'paid' and payment_method = 'stripe' and paid_at is not null and amount_paid_cents = total_cents
                          and confirmed_at is null from mix_orders where id = (select id from t where k = 'paid')),
                  'Stripe orders keep status paid, payment_method stripe and their payment record');
select pg_temp.ok(mix_order_active('paid') and mix_order_active('confirmed') and not mix_order_active('pending_payment')
              and not mix_order_active('needs_review') and not mix_order_active('refunded') and not mix_order_active('cancelled')
              and not mix_order_active('expired') and not mix_order_active(null), 'active orders: paid or confirmed, nothing else');

-- ---------- 2. manual confirmation ----------------------------------------------
insert into t values ('req', pg_temp.mix_request('key-mix-manual-00001'));
select pg_temp.fails(pg_temp.confirm_sql((select id from t where k = 'req'), 9999), 'ORDER_PRICE_MISMATCH', 'a total different from the catalogue is refused', '107.89 EUR');
select pg_temp.fails(pg_temp.confirm_sql((select id from t where k = 'req'), null), 'ORDER_PRICE_MISMATCH', 'the total must be confirmed explicitly');
select pg_temp.fails(pg_temp.confirm_sql((select id from t where k = 'req'), 10789, 'not-an-email'), 'REQUEST_INVALID', 'a valid e-mail is required', 'e-mail');
select pg_temp.ok((select status from booking_requests where id = (select id from t where k = 'req')) = 'prepared'
              and not exists (select 1 from mix_orders where payment_method = 'manual'), 'refused confirmations create nothing');

insert into t select 'order', (x->'order'->>'id')::uuid from (select mix_confirm_request((select id from t where k = 'req'), null, 10789,
  'Ana Manual', 'Ana@Example.com', '+34 600 111 222', 'Song', 'Ana A', 45, 'Carlo') x) y;
select pg_temp.ok((select status = 'confirmed' and payment_method = 'manual' and paid_at is null and amount_paid_cents is null
                          and stripe_checkout_session_id is null and stripe_payment_intent_id is null
                          and confirmed_by = 'Carlo' and confirmed_at is not null and request_id = (select id from t where k = 'req')
                          and total_cents = 10789 and net_cents = 8917 and vat_cents = 1872 and customer_email = 'ana@example.com'
                          and production_status = 'awaiting_files' and reference ~ '^MRK-O-'
                          and link_expires_at between now() + interval '44 days' and now() + interval '46 days'
                     from mix_orders where id = (select id from t where k = 'order')),
                  'order confirmed manually: no payment recorded, catalogue price snapshot, staff and time recorded, link open 45 days');
select pg_temp.ok((select status = 'confirmed' and mix_order_id = (select id from t where k = 'order') and booking_id is null and decided_by = 'Carlo'
                     from booking_requests where id = (select id from t where k = 'req')), 'request linked to its order');
select pg_temp.ok((select (request_get((select id from t where k = 'req'))->'mixOrder'->>'status')) = 'confirmed', 'staff request view shows the order');
select pg_temp.ok((select count(*) from mix_order_events where order_id = (select id from t where k = 'order') and action = 'order_confirmed_manually' and actor = 'Carlo') = 1
              and (select count(*) from admin_audit_log where entity = 'request' and action = 'confirm' and summary->>'kind' = 'mix'
                     and summary->>'order' like 'MRK-O-%' and summary::text !~ 'ana@|Ana Manual|600 111') = 1,
                  'order history and audit (no customer data in the audit)');
select pg_temp.ok((select (x->>'created')::boolean = false and x->'order'->>'id' = (select id::text from t where k = 'order')
                     from (select mix_confirm_request((select id from t where k = 'req'), null, 10789, 'Ana Manual', 'ana@example.com', null, null, null, null, 'Carlo') x) y)
              and (select count(*) from mix_orders where payment_method = 'manual') = 1,
                  'a repeated confirmation returns the same order, never a second one');
select pg_temp.ok((mix_order_json((select id from t where k = 'order'))->>'paymentMethod') = 'manual'
              and (select bool_or(x->>'paymentMethod' = 'manual') from jsonb_array_elements(mix_admin_list2(50, false)) x),
                  'API views expose the payment method');
select pg_temp.ok(mix_lifecycle((select id from t where k = 'order')) = 'paid_awaiting_files', 'lifecycle continues as for an active order (awaiting files)');

-- never paid
select pg_temp.fails(format('update mix_orders set paid_at = now(), amount_paid_cents = 10789 where id = %L', (select id from t where k = 'order')),
                     'mix_orders_manual_unpaid', 'a manual order cannot receive a payment record');
select pg_temp.fails(format('update mix_orders set status = %L where id = %L', 'paid', (select id from t where k = 'order')),
                     'mix_orders_manual_unpaid', 'a manual order can never become paid');
select pg_temp.fails(format('select mix_mark_paid(%L, %L, %L, 10789, %L, 60)', (select id from t where k = 'order'), 'cs_fake', 'pi_fake', 'eur'),
                     'mix_orders_manual_unpaid', 'even a (forged) Stripe confirmation cannot mark it paid');
select pg_temp.fails($$insert into mix_orders (reference, service_id, service_name, file_profile, includes_mastering, net_cents, vat_bps, vat_cents, total_cents, currency,
                         customer_name, customer_email, status) values ('MRK-O-TEST0001', 'master', 'Mastering', 'stereo', true, 4950, 2100, 1039, 5989, 'eur', 'X Y', 'x@y.co', 'confirmed')$$,
                     'mix_orders_confirmed_is_manual', 'confirmed status only for manual orders with staff and time');
select pg_temp.fails(format('select mix_confirm_request(%L, null, 10789, %L, %L, null, null, null, null, %L)',
                            (select id from booking_requests where kind <> 'mix' limit 1), 'X Y', 'x@y.co', 'Carlo'),
                     'REQUEST_NOT_FOUND', 'unknown request refused');

-- ---------- 3. the private portal works exactly as for a paid order ----------
select pg_temp.ok((mix_link_nonce((select id from t where k = 'order'))->>'version')::int = 1, 'link version 1');
select mix_register_token((select id from t where k = 'order'), 1, repeat('a', 64));
select pg_temp.ok((mix_order_by_token(repeat('a', 64))->>'id')::uuid = (select id from t where k = 'order'), 'order found by its token hash');
insert into t values ('beat', pg_temp.upload((select id from t where k = 'order'), 'beat'));
insert into t values ('lead', pg_temp.upload((select id from t where k = 'order'), 'lead_vocals'));
select pg_temp.ok((select count(*) from mix_order_files where order_id = (select id from t where k = 'order') and status = 'received') = 2,
                  'the customer can upload to a confirmed order');
select pg_temp.fails(format('select mix_complete_file(%L, %L, %L, %L)', (select id from t where k = 'paid'), (select id from t where k = 'beat'), 'drive_other', md5('x')),
                     'ORDER_FILE_NOT_FOUND', 'a file of one order cannot be completed through another order (ownership)');
select pg_temp.fails(format('select mix_remove_file(%L, %L)', (select id from t where k = 'paid'), (select id from t where k = 'beat')),
                     'ORDER_FILE_NOT_FOUND', 'nor removed through another order');
select mix_admin_link((select id from t where k = 'order'), 'renew', 30, 'Carlo');
select pg_temp.ok(mix_order_by_token(repeat('a', 64)) is null, 'renewing the link revokes the old token');
select mix_admin_link((select id from t where k = 'order'), 'revoke', null, 'Carlo');
select pg_temp.fails(format('select pg_temp.upload(%L, %L)', (select id from t where k = 'order'), 'adlibs'), 'ORDER_LINK_REVOKED', 'revoked link: no upload');
select mix_admin_link((select id from t where k = 'order'), 'renew', 30, 'Carlo');
update mix_orders set link_expires_at = now() - interval '1 minute' where id = (select id from t where k = 'order');
select pg_temp.fails(format('select pg_temp.upload(%L, %L)', (select id from t where k = 'order'), 'adlibs'), 'ORDER_LINK_EXPIRED', 'expired link: no upload');
update mix_orders set link_expires_at = now() + interval '10 days' where id = (select id from t where k = 'order');

-- staff file checks, production and archiving
select mix_submit_files((select id from t where k = 'order'));
select mix_admin_check_file((select id from t where k = 'beat'), true, null, 'Carlo');
select mix_admin_check_file((select id from t where k = 'lead'), true, null, 'Carlo');
select pg_temp.ok((select drive_file_id like 'drive_%' and status = 'accepted' from mix_order_files where id = (select id from t where k = 'beat')),
                  'technician checks files of a confirmed order (the original Drive file id is kept)');
select pg_temp.ok((mix_enqueue_analysis((select id from t where k = 'order'), 'Carlo')->>'created')::boolean, 'analysis can be queued');
select pg_temp.fails(format('select mix_admin_archive(%L, %L)', (select id from t where k = 'order'), 'Carlo'), 'ORDER_NOT_FINISHED', 'an unfinished order cannot be archived');
select mix_admin_set_status((select id from t where k = 'order'), 'files_received', null, 'Carlo');
select mix_admin_set_status((select id from t where k = 'order'), 'in_production', null, 'Carlo');
select mix_admin_set_status((select id from t where k = 'order'), 'completed', 'https://drive.google.com/delivery', 'Carlo');
select pg_temp.ok((select status = 'confirmed' and production_status = 'completed' and paid_at is null from mix_orders where id = (select id from t where k = 'order')),
                  'completed without any payment being implied');

-- ---------- 4. retention ------------------------------------------------------------
update mix_orders set created_at = now() - interval '400 days' where id = (select id from t where k = 'order');
update booking_requests set created_at = now() - interval '400 days' where id = (select id from t where k = 'req');
select mix_purge_personal_data();
select request_housekeeping();
select pg_temp.ok((select customer_email = 'ana@example.com' and anonymised_at is null and archived_at is null from mix_orders where id = (select id from t where k = 'order'))
              and exists (select 1 from booking_requests where id = (select id from t where k = 'req')),
                  'a completed manual order is never anonymised, deleted or archived automatically');
select pg_temp.ok((select count(*) from mix_order_files where order_id = (select id from t where k = 'order')) = 2, 'its file records stay');
select mix_admin_archive((select id from t where k = 'order'), 'Carlo');
select pg_temp.ok((select archived_at is not null and status = 'confirmed' from mix_orders where id = (select id from t where k = 'order'))
              and (select count(*) from mix_order_files where order_id = (select id from t where k = 'order')) = 2,
                  'staff archive it manually (deletes nothing)');

-- ---------- 5. cancelling a manual order (no-show) ---------------------------------
insert into t select 'o2', (mix_confirm_request(pg_temp.mix_request('key-mix-manual-00002', 'master'), null, 5989, 'Bo Test', 'bo@example.com', null, null, null, null, 'Ana')->'order'->>'id')::uuid;
select pg_temp.fails(format('select mix_admin_cancel_manual(%L, %L)', (select id from t where k = 'paid'), 'Ana'), 'ORDER_NOT_MANUAL', 'paid orders are refunded through Stripe, not cancelled here');
select pg_temp.upload((select id from t where k = 'o2'), 'stereo_mix');
select pg_temp.fails(format('select mix_admin_cancel_manual(%L, %L)', (select id from t where k = 'o2'), 'Ana'), 'ORDER_HAS_FILES', 'an order with files is not cancelled');
insert into t select 'o3', (mix_confirm_request(pg_temp.mix_request('key-mix-manual-00003', 'mix-stems'), null, 14389, 'Cy Test', 'cy@example.com', null, null, null, null, 'Ana')->'order'->>'id')::uuid;
select mix_admin_cancel_manual((select id from t where k = 'o3'), 'Ana');
select pg_temp.ok((select status = 'cancelled' and link_revoked_at is not null and paid_at is null from mix_orders where id = (select id from t where k = 'o3')),
                  'a manual order without files is cancelled and its link closed');
select pg_temp.fails(format('select pg_temp.upload(%L, %L)', (select id from t where k = 'o3'), 'vocal_stems'), 'ORDER_NOT_PAID', 'a cancelled order accepts no upload');

-- ---------- 6. Stripe flow unchanged ---------------------------------------------
select pg_temp.ok((select count(*) from mix_orders where payment_method = 'stripe' and status = 'paid') = 1
              and (select paid_at is not null from mix_orders where id = (select id from t where k = 'paid')), 'paid order untouched');
insert into t values ('pbeat', pg_temp.upload((select id from t where k = 'paid'), 'instrument_stems'));
select pg_temp.ok(exists (select 1 from mix_order_files where id = (select id from t where k = 'pbeat') and status = 'received'), 'paid orders upload as before');

-- ---------- 7. privileges -----------------------------------------------------------
select pg_temp.ok(not has_function_privilege('anon', 'public.mix_confirm_request(uuid, text, int, text, text, text, text, text, int, text)', 'execute')
              and not has_function_privilege('authenticated', 'public.mix_admin_cancel_manual(uuid, text)', 'execute')
              and not has_function_privilege('anon', 'public.mix_assert_open(public.mix_orders)', 'execute'),
                  'public keys cannot confirm or cancel orders');
select pg_temp.ok(has_function_privilege('service_role', 'public.mix_confirm_request(uuid, text, int, text, text, text, text, text, int, text)', 'execute'),
                  'server role can');

rollback;

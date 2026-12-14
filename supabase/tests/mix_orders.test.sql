-- =====================================================================
-- MRKLL — Mixing & Mastering orders tests (migration 6)
-- Prices and VAT, payment only from the webhook path (exact amount),
-- uploads only on paid orders, required files before submission,
-- technician steps in order, links revocable (and refused by the database
-- when revoked or expired), refunds in any event order, data minimisation,
-- privileges.
-- Everything runs inside one transaction and is rolled back.
-- =====================================================================

\set ON_ERROR_STOP on
set client_min_messages = warning;
begin;
set local role service_role;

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

create function pg_temp.new_order(p_service text, p_ip text default null) returns uuid language sql as $$
  select (public.mix_create_order(p_service, 'Ana Test', 'Ana@Example.com', '+34 600 000 000', 'Song', p_ip)->>'id')::uuid;
$$;

create function pg_temp.pay(p_order uuid, p_session text) returns jsonb language sql as $$
  select public.mix_mark_paid(p_order, p_session, 'pi_' || p_session, (select total_cents from public.mix_orders where id = p_order), 'eur', 60);
$$;

create function pg_temp.upload(p_order uuid, p_slot text, p_size bigint default 1000) returns uuid language plpgsql as $$
declare v uuid;
begin
  v := public.mix_start_file(p_order, p_slot, p_slot || '.wav', p_size, 'audio/wav', md5(p_slot), md5(random()::text));
  perform public.mix_complete_file(p_order, v, 'drive_' || replace(v::text, '-', ''), md5(p_slot));
  return v;
end $$;

set client_min_messages = notice;

-- ---------- 1. catalogue and price snapshot --------------------------------
select pg_temp.ok((select string_agg(id || '=' || net_cents, ',' order by sort) from public.mix_services)
                  = 'mix-bv=8917,mix-stems=11892,master=4950,mixmaster-bv=13793,mixmaster-stems=16850',
                  'five products: net part of the approved VAT-inclusive prices');
select pg_temp.ok((select bool_and(vat_bps = 2100 and currency = 'eur') from public.mix_services), 'VAT 21 %, euro');

create temp table t (k text primary key, id uuid);
insert into t values ('bv', pg_temp.new_order('mix-bv', 'ip1')), ('stems', pg_temp.new_order('mixmaster-stems')), ('m', pg_temp.new_order('master'));

select pg_temp.ok((select net_cents = 8917 and vat_cents = 1872 and total_cents = 10789 and status = 'pending_payment'
                          and production_status = 'awaiting_files' and customer_email = 'ana@example.com' and reference ~ '^(MIX|MRK-O)-[0-9A-F]{8}$'
                     from public.mix_orders where id = (select id from t where k = 'bv')),
                  'order: €107.89 VAT included (net €89.17 + VAT €18.72), unpaid, e-mail lowercased');
select pg_temp.ok((select string_agg(service_id || ':' || total_cents, ',' order by total_cents) from public.mix_orders)
                  = 'master:5989,mix-bv:10789,mixmaster-stems:20389', 'totals incl. VAT: €59.89, €107.89, €203.89');
select pg_temp.fails($$select public.mix_create_order('mix-free', 'Ana', 'a@b.co', null, null, null)$$, 'ORDER_SERVICE_NOT_FOUND', 'unknown product refused');
select pg_temp.fails($$select public.mix_create_order('mix-bv', 'A', 'a@b.co', null, null, null)$$, 'mix_orders_customer_name_check', 'invalid name refused');

-- price snapshot: a later price change does not alter an existing order
reset role;
update public.mix_services set gross_cents = 11979, net_cents = 9900 where id = 'mix-bv';
set local role service_role;
select pg_temp.ok((select total_cents from public.mix_orders where id = (select id from t where k = 'bv')) = 10789, 'price snapshot kept');
reset role;
update public.mix_services set gross_cents = 10789, net_cents = 8917 where id = 'mix-bv';
set local role service_role;

-- rate limit per hashed address
select pg_temp.new_order('master', 'ip-flood') from generate_series(1, 10);
select pg_temp.fails($$select pg_temp.new_order('master', 'ip-flood')$$, 'ORDER_RATE_LIMITED', '11th order in one hour from one address refused');

-- ---------- 2. nothing before payment --------------------------------------
select pg_temp.fails(format($$select public.mix_start_file(%L, 'beat', 'b.wav', 10, null, null, 'h1')$$, (select id from t where k = 'bv')),
                     'ORDER_NOT_PAID', 'unpaid order: no upload');
select pg_temp.fails(format($$select public.mix_submit_files(%L)$$, (select id from t where k = 'bv')), 'ORDER_NOT_PAID', 'unpaid order: no submission');

-- ---------- 3. payment --------------------------------------------------------
select pg_temp.ok(public.mix_attach_session((select id from t where k = 'bv'), 'cs_bv'), 'checkout session attached');
select pg_temp.ok(public.mix_attach_session((select id from t where k = 'bv'), 'cs_other') is null, 'a second session is not attached');
select pg_temp.fails(format($$select public.mix_mark_paid(%L, 'cs_wrong', 'pi', 10789, 'eur', 60)$$, (select id from t where k = 'bv')),
                     'ORDER_SESSION_MISMATCH', 'payment from another session refused');
select pg_temp.ok((public.mix_mark_paid((select id from t where k = 'bv'), 'cs_bv', 'pi_bv', 10789, 'EUR', 60)->>'changed')::boolean,
                  'exact amount: paid');
select pg_temp.ok(not (public.mix_mark_paid((select id from t where k = 'bv'), 'cs_bv', 'pi_bv', 10789, 'eur', 60)->>'changed')::boolean,
                  'second delivery of the same event: no change (idempotent)');
select pg_temp.ok((select status = 'paid' and paid_at is not null and link_expires_at > now() + interval '59 days'
                          and production_status = 'awaiting_files'
                     from public.mix_orders where id = (select id from t where k = 'bv')),
                  'paid order: link valid 60 days; production NOT started by payment');
select public.mix_attach_session((select id from t where k = 'm'), 'cs_m');
select pg_temp.ok(public.mix_mark_paid((select id from t where k = 'm'), 'cs_m', 'pi_m', 100, 'eur', 60)->'order'->>'status' = 'needs_review',
                  'wrong amount: needs review, never paid');
select pg_temp.fails(format($$select public.mix_start_file(%L, 'stereo_mix', 'm.wav', 10, null, null, 'hm')$$, (select id from t where k = 'm')),
                     'ORDER_NOT_PAID', 'needs-review order: no upload');
select pg_temp.ok(public.mix_release('cs_m', 'expired') = false, 'expiry does not touch a non-pending order');
select public.mix_attach_session((select id from t where k = 'stems'), 'cs_stems');
select pg_temp.ok(public.mix_release('cs_stems', 'expired'), 'checkout expired: order expired');
select pg_temp.ok((public.mix_mark_paid((select id from t where k = 'stems'), 'cs_stems', 'pi_stems',
                   (select total_cents from public.mix_orders where id = (select id from t where k = 'stems')), 'eur', 60)->'order'->>'status') = 'paid',
                  'late payment of an expired checkout is still recorded as paid');

-- ---------- 4. uploads ---------------------------------------------------------
select pg_temp.fails(format($$select public.mix_start_file(%L, 'stereo_mix', 'x.wav', 10, null, null, 'h2')$$, (select id from t where k = 'bv')),
                     'ORDER_INVALID_SLOT', 'file type of another service refused');
select pg_temp.fails(format($$select public.mix_start_file(%L, 'beat', 'x.wav', 6442450944, null, null, 'h3')$$, (select id from t where k = 'bv')),
                     'mix_order_files_size_bytes_check', 'file over 5 GiB refused');
insert into t values ('beat', pg_temp.upload((select id from t where k = 'bv'), 'beat'));
select pg_temp.fails(format($$select public.mix_submit_files(%L)$$, (select id from t where k = 'bv')),
                     'ORDER_FILES_MISSING', 'submission with a required file missing refused, missing type named', 'lead_vocals');
insert into t values ('lead_running', public.mix_start_file((select id from t where k = 'bv'), 'lead_vocals', 'lead.wav', 500, null, md5('x'), 'hash-lead'));
select pg_temp.ok((public.mix_file_by_session((select id from t where k = 'bv'), 'hash-lead')->>'slot') = 'lead_vocals', 'session found for its own order');
select pg_temp.ok(public.mix_file_by_session((select id from t where k = 'stems'), 'hash-lead') is null, 'session not found for another order');
select pg_temp.fails(format($$select public.mix_complete_file(%L, %L, 'drv', 'abc')$$, (select id from t where k = 'stems'), (select id from t where k = 'lead_running')),
                     'ORDER_FILE_NOT_FOUND', 'a file cannot be completed through another order');
select public.mix_complete_file((select id from t where k = 'bv'), (select id from t where k = 'lead_running'), 'drive_lead', md5('x'));
select pg_temp.ok((public.mix_get_order((select id from t where k = 'bv'))->'slots') @> '[{"slot":"beat","received":true},{"slot":"lead_vocals","received":true},{"slot":"adlibs","received":false,"required":false}]',
                  'slot list shows received and optional types');
select pg_temp.ok(public.mix_complete_file((select id from t where k = 'bv'), (select id from t where k = 'lead_running'), 'drive_lead', md5('x')) is not null,
                  'repeated completion is harmless');
insert into t values ('running', public.mix_start_file((select id from t where k = 'bv'), 'adlibs', 'ad.wav', 50, null, null, 'hash-ad'));
select pg_temp.fails(format($$select public.mix_submit_files(%L)$$, (select id from t where k = 'bv')), 'ORDER_UPLOADS_RUNNING', 'submission while an upload runs refused');
select public.mix_remove_file((select id from t where k = 'bv'), (select id from t where k = 'running'));
select public.mix_save_notes((select id from t where k = 'bv'), 'Vocals up front, reference attached.');
select pg_temp.ok((public.mix_submit_files((select id from t where k = 'bv'))->>'changed')::boolean, 'all required files: submitted');
select pg_temp.ok((select production_status = 'files_submitted' and files_submitted_at is not null and customer_notes like 'Vocals%'
                     from public.mix_orders where id = (select id from t where k = 'bv')), 'order shows files submitted and notes');
select pg_temp.ok(not (public.mix_submit_files((select id from t where k = 'bv'))->>'changed')::boolean, 'second submission: no change');

-- per-order limits
select pg_temp.fails(format($$select public.mix_start_file(%L, 'instrument_stems', 'big.wav', 5000000000, null, null, 'h' || g) from generate_series(1, 5) g$$, (select id from t where k = 'stems')),
                     'ORDER_TOO_LARGE', 'more than 20 GiB per order refused');

-- ---------- 5. technician -------------------------------------------------------
select pg_temp.fails(format($$select public.mix_admin_set_status(%L, 'files_received', null, 'Tech')$$, (select id from t where k = 'bv')),
                     'ORDER_FILES_NOT_CHECKED', 'cannot mark received before checking the required files');
select pg_temp.fails(format($$select public.mix_admin_set_status(%L, 'in_production', null, 'Tech')$$, (select id from t where k = 'bv')),
                     'ORDER_BAD_TRANSITION', 'cannot start production before the files are received');
select public.mix_admin_check_file((select id from t where k = 'beat'), false, 'Clipping at 1:20, please export again', 'Tech');
select pg_temp.ok((select production_status = 'awaiting_files' from public.mix_orders where id = (select id from t where k = 'bv')),
                  'rejected file: the customer can upload again');
insert into t values ('beat2', pg_temp.upload((select id from t where k = 'bv'), 'beat'));
select public.mix_submit_files((select id from t where k = 'bv'));
select public.mix_admin_check_file((select id from t where k = 'beat2'), true, null, 'Tech');
select public.mix_admin_check_file((select id from t where k = 'lead_running'), true, null, 'Tech');
select pg_temp.ok((public.mix_admin_set_status((select id from t where k = 'bv'), 'files_received', null, 'Tech')->>'productionStatus') = 'files_received',
                  'files checked: received');
select pg_temp.fails(format($$select public.mix_start_file(%L, 'adlibs', 'late.wav', 10, null, null, 'hl')$$, (select id from t where k = 'bv')),
                     'ORDER_FILES_LOCKED', 'no more uploads once the files are received');
select pg_temp.ok((public.mix_admin_set_status((select id from t where k = 'bv'), 'in_production', null, 'Tech')->>'productionStatus') = 'in_production',
                  'technician starts production');
select pg_temp.fails(format($$select public.mix_admin_set_status(%L, 'completed', 'http://insecure.example', 'Tech')$$, (select id from t where k = 'bv')),
                     'ORDER_DELIVERY_URL_REQUIRED', 'completion needs an https delivery link');
select pg_temp.ok((public.mix_admin_set_status((select id from t where k = 'bv'), 'completed', 'https://drive.google.com/x', 'Tech')->>'deliveryUrl') = 'https://drive.google.com/x',
                  'completed with the delivery link');
select pg_temp.fails(format($$select public.mix_admin_set_status(%L, 'awaiting_files', null, 'Tech')$$, (select id from t where k = 'bv')),
                     'ORDER_BAD_TRANSITION', 'a completed order cannot be reopened');
select pg_temp.fails(format($$select public.mix_admin_check_file(%L, false, 'too late', 'Tech')$$, (select id from t where k = 'beat2')),
                     'ORDER_FILES_LOCKED', 'files of a completed order cannot be re-checked (no misleading re-upload e-mail)');
select pg_temp.ok((select string_agg(action, ',' order by id) from public.mix_order_events where order_id = (select id from t where k = 'bv'))
                  like 'order_created,payment_verified,upload_started,file_received,%,files_submitted,file_rejected,%,status_files_received,status_in_production,status_completed',
                  'history records every step in order');
select pg_temp.ok(not exists (select 1 from public.mix_order_events where detail::text ilike '%example.com%' or detail::text like '%600 000%'),
                  'history holds no e-mail or phone');

-- ---------- 6. links and refunds --------------------------------------------------
select pg_temp.ok((public.mix_admin_link((select id from t where k = 'stems'), 'revoke', null, 'Tech')->>'linkVersion')::int = 2, 'revoke: new link version');
select pg_temp.ok((select link_revoked_at is not null from public.mix_orders where id = (select id from t where k = 'stems')), 'revoked');
select pg_temp.fails(format($$select public.mix_start_file(%L, 'vocal_stems', 'v.wav', 10, null, null, 'h-rev')$$, (select id from t where k = 'stems')),
                     'ORDER_LINK_REVOKED', 'revoked link: the database refuses uploads too');
select public.mix_admin_link((select id from t where k = 'stems'), 'renew', 10, 'Tech');
select pg_temp.ok((select link_revoked_at is null and link_version = 3 and link_expires_at between now() + interval '9 days' and now() + interval '11 days'
                     from public.mix_orders where id = (select id from t where k = 'stems')), 'renew: open again, new version, new expiry');
select pg_temp.ok((public.mix_record_refund('pi_stems', true)->>'status') = 'refunded', 'full refund: refunded');
select pg_temp.ok((select link_revoked_at is not null from public.mix_orders where id = (select id from t where k = 'stems')), 'refund closes the upload link');
select pg_temp.fails(format($$select public.mix_start_file(%L, 'vocal_stems', 'v.wav', 10, null, null, 'hr')$$, (select id from t where k = 'stems')),
                     'ORDER_NOT_PAID', 'refunded order: no upload');
select pg_temp.ok(public.mix_record_refund('pi_unknown', true) is null, 'refund of a booking payment: no order touched');

-- expired link: refused by the database, not only by the API
insert into t values ('exp', pg_temp.new_order('master'));
select public.mix_attach_session((select id from t where k = 'exp'), 'cs_exp');
select pg_temp.pay((select id from t where k = 'exp'), 'cs_exp');
reset role;
update public.mix_orders set link_expires_at = now() - interval '1 minute' where id = (select id from t where k = 'exp');
set local role service_role;
select pg_temp.fails(format($$select public.mix_start_file(%L, 'stereo_mix', 'm.wav', 10, null, null, 'h-exp')$$, (select id from t where k = 'exp')),
                     'ORDER_LINK_EXPIRED', 'expired link: the database refuses uploads');
select pg_temp.fails(format($$select public.mix_save_notes(%L, 'late')$$, (select id from t where k = 'exp')),
                     'ORDER_LINK_EXPIRED', 'expired link: no notes either');

-- refund received BEFORE the payment confirmation (Stripe events out of order)
insert into t values ('early', pg_temp.new_order('master'));
select public.mix_attach_session((select id from t where k = 'early'), 'cs_early');
select public.record_refund('pi_cs_early', 'ch_early', 5989, 5989);
select pg_temp.ok((pg_temp.pay((select id from t where k = 'early'), 'cs_early')->'order'->>'status') = 'refunded',
                  'refund before confirmation: order refunded, never paid');
select pg_temp.ok((select link_revoked_at is not null and status = 'refunded' from public.mix_orders where id = (select id from t where k = 'early')),
                  'refund before confirmation: upload link closed');
select pg_temp.fails(format($$select public.mix_start_file(%L, 'stereo_mix', 'm.wav', 10, null, null, 'h-early')$$, (select id from t where k = 'early')),
                     'ORDER_NOT_PAID', 'refund before confirmation: no upload');
insert into t values ('partial', pg_temp.new_order('master'));
select public.mix_attach_session((select id from t where k = 'partial'), 'cs_partial');
select public.record_refund('pi_cs_partial', 'ch_partial', 5989, 1000);
select pg_temp.ok((pg_temp.pay((select id from t where k = 'partial'), 'cs_partial')->'order'->>'status') = 'paid',
                  'partial refund before confirmation: order still paid');

-- ---------- 6b. personal data minimisation --------------------------------------
insert into t values ('old_unpaid', pg_temp.new_order('master', 'ip-old')), ('old_expired', pg_temp.new_order('mix-bv', 'ip-old2'));
select public.mix_attach_session((select id from t where k = 'old_expired'), 'cs_old_expired');
select public.mix_release('cs_old_expired', 'expired');
reset role;
update public.mix_orders set created_at = now() - interval '31 days'
 where id in ((select id from t where k = 'old_unpaid'), (select id from t where k = 'old_expired'), (select id from t where k = 'bv'));
set local role service_role;
select pg_temp.fails($$select public.mix_purge_personal_data(interval '1 hour', interval '2 days')$$, 'INVALID_INTERVAL', 'purge refuses a too-short period');
select pg_temp.ok((public.mix_purge_personal_data()->>'unpaidOrdersAnonymised')::int = 2, 'purge: two old unpaid orders anonymised');
select pg_temp.ok((select bool_and(customer_name is null and customer_email is null and customer_phone is null and track_title is null
                                   and ip_hash is null and anonymised_at is not null)
                     from public.mix_orders where id in ((select id from t where k = 'old_unpaid'), (select id from t where k = 'old_expired'))),
                  'purge: name, e-mail, phone, track and address hash removed');
select pg_temp.ok((select customer_email = 'ana@example.com' and ip_hash is null and anonymised_at is null
                     from public.mix_orders where id = (select id from t where k = 'bv')),
                  'purge: an old PAID order keeps its customer data (accounting), loses only the address hash');
select pg_temp.ok((select ip_hash = 'ip-flood' from public.mix_orders where ip_hash = 'ip-flood' limit 1),
                  'purge: recent address hashes kept (1-hour order limit)');
select pg_temp.ok(exists (select 1 from public.mix_order_events where order_id = (select id from t where k = 'old_unpaid') and action = 'personal_data_removed'),
                  'purge recorded in the history');
select pg_temp.ok((public.mix_purge_personal_data()->>'unpaidOrdersAnonymised')::int = 0, 'purge is idempotent');
select pg_temp.ok(public.mix_order_json((select id from t where k = 'old_unpaid')) is not null, 'anonymised order still readable by staff');

-- ---------- 7. staff list ------------------------------------------------------------
select pg_temp.ok(jsonb_array_length(public.mix_admin_list(100)) >= 3, 'staff list');
select pg_temp.ok((select (x->>'missingRequired')::int = 0 from jsonb_array_elements(public.mix_admin_list(100)) x
                    where x->>'id' = (select id::text from t where k = 'bv')), 'staff list counts missing required files');

-- ---------- 8. privileges ---------------------------------------------------------------
reset role;
select pg_temp.ok(not has_function_privilege('anon', 'public.mix_create_order(text, text, text, text, text, text)', 'execute')
              and not has_function_privilege('authenticated', 'public.mix_mark_paid(uuid, text, text, int, text, int)', 'execute')
              and not has_function_privilege('anon', 'public.mix_admin_set_status(uuid, text, text, text)', 'execute')
              and not has_function_privilege('anon', 'public.mix_purge_personal_data(interval, interval)', 'execute')
              and has_function_privilege('service_role', 'public.mix_purge_personal_data(interval, interval)', 'execute'),
                  'public keys cannot call order functions');
select pg_temp.ok(not has_table_privilege('anon', 'public.mix_orders', 'select')
              and not has_table_privilege('authenticated', 'public.mix_order_files', 'select'), 'orders not readable with a public key');
select pg_temp.ok(has_table_privilege('service_role', 'public.mix_order_events', 'insert')
              and not has_table_privilege('service_role', 'public.mix_order_events', 'update')
              and not has_table_privilege('service_role', 'public.mix_order_events', 'delete')
              and not has_table_privilege('service_role', 'public.mix_orders', 'delete'), 'history append-only, orders never deleted by the API');
select pg_temp.ok((select bool_and(relrowsecurity) from pg_class where oid in ('public.mix_orders'::regclass, 'public.mix_order_files'::regclass,
                   'public.mix_order_events'::regclass, 'public.mix_services'::regclass)), 'RLS enabled on all order tables');

rollback;

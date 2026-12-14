-- =====================================================================
-- MRKLL — WhatsApp booking requests (migration 9)
-- Requests never block the calendar, duplicates return the same request,
-- limits, expiry / retention, staff confirmation (locks, conflicts,
-- 24-hour exception, audit) and privileges.
-- Everything runs inside one transaction and is rolled back.
-- (Parallel confirmations are tested in scripts/db-test.sh.)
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

create function pg_temp.next_day(p_isodow int, p_min_days int) returns date language sql as $$
  select d from (
    select (now() at time zone 'Europe/Madrid')::date + i as d from generate_series(p_min_days, p_min_days + 6) i
  ) x where extract(isodow from d) = p_isodow limit 1;
$$;

create function pg_temp.slot_free(p_pkg text, p_day date, p_start text) returns boolean language sql as $$
  select (e->>'available')::boolean from get_availability(p_pkg, p_day, p_day) g, jsonb_array_elements(g.slots) e
   where e->>'start' = p_start;
$$;

-- Recording Pro request (catalogue snapshot €129.90 incl. 21 % VAT).
create function pg_temp.rec(p_key text, p_day date, p_time time, p_ip text default null) returns jsonb language sql as $$
  select request_create(p_key, 'recording', 'pro', 'Recording Pro', p_day, p_time, 240, 12990, 10736, 2254, 2100, p_ip);
$$;
create function pg_temp.rid(p_ref text) returns uuid language sql as $$ select id from booking_requests where reference = p_ref; $$;

delete from blackout_periods where reason like 'Festiu %';  -- relative dates must not land on a holiday (rolled back)
create temp table d (name text primary key, day date);
insert into d values ('a', pg_temp.next_day(2, 10)), ('b', pg_temp.next_day(3, 10)), ('c', pg_temp.next_day(4, 10));
create function pg_temp.day(p text) returns date language sql as $$ select day from d where name = p; $$;
create temp table refs (name text primary key, ref text);
create function pg_temp.ref(p text) returns text language sql as $$ select ref from refs where name = p; $$;
set client_min_messages = notice;

-- ---------- 1. registration and duplicates -------------------------------
insert into refs values ('r1', pg_temp.rec('key-aaaaaaaaaaaaaaaa', pg_temp.day('a'), '15:00')->>'reference');
select pg_temp.ok(pg_temp.ref('r1') ~ '^MRK-R-[0-9A-HJKMNP-TV-Z]{8}$', 'server reference MRK-R-XXXXXXXX (Crockford base 32)');
select pg_temp.ok((select status = 'prepared' and kind = 'recording' and gross_cents = 12990 and net_cents + vat_cents = 12990
                          and duration_minutes = 240 and ends_at - starts_at = interval '4 hours' and booking_id is null
                     from booking_requests where reference = pg_temp.ref('r1')), 'request stored as prepared with its price snapshot');
select pg_temp.ok((pg_temp.rec('key-aaaaaaaaaaaaaaaa', pg_temp.day('a'), '15:00')->>'reference') = pg_temp.ref('r1')
              and (pg_temp.rec('key-aaaaaaaaaaaaaaaa', pg_temp.day('a'), '15:00')->>'created') = 'false',
                  'the same request again (retry / double click) returns the same reference');
select pg_temp.ok((select count(*) from booking_requests where client_ref = 'key-aaaaaaaaaaaaaaaa') = 1, 'and no second row');
select pg_temp.fails($$select request_create('key-aaaaaaaaaaaaaaaa', 'mix', 'mix-bv', 'Mix', null, null, null, 10769, 8900, 1869, 2100, null)$$,
                     'REQUEST_INVALID', 'a key cannot be reused for another request', 'already used');
select pg_temp.ok((select count(distinct reference) from (select request_new_reference() as reference from generate_series(1, 2000)) x) = 2000,
                  '2000 references without a collision');
select pg_temp.ok(not exists (select 1 from information_schema.columns where table_name = 'booking_requests'
                               and column_name ~ '(name|email|phone|note|message)' and column_name <> 'staff_note'),
                  'no customer name, e-mail, phone or notes are stored');

-- ---------- 2. invalid input ----------------------------------------------
select pg_temp.fails($$select request_create('short', 'recording', 'pro', 'Pro', current_date + 10, '15:00', 240, 12990, 10736, 2254, 2100, null)$$, 'REQUEST_INVALID', 'invalid key refused');
select pg_temp.fails($$select request_create('key-bbbbbbbbbbbbbbbb', 'gift', 'pro', 'Pro', current_date + 10, '15:00', 240, 12990, 10736, 2254, 2100, null)$$, 'REQUEST_INVALID', 'unknown kind refused');
select pg_temp.fails($$select request_create('key-bbbbbbbbbbbbbbbb', 'recording', 'Pro!', 'Pro', current_date + 10, '15:00', 240, 12990, 10736, 2254, 2100, null)$$, 'REQUEST_INVALID', 'invalid service id refused');
select pg_temp.fails($$select request_create('key-bbbbbbbbbbbbbbbb', 'rental', '4', '4 hours', null, null, 240, 7490, 6190, 1300, 2100, null)$$, 'REQUEST_INVALID', 'rental without date refused', 'required');
select pg_temp.fails($$select request_create('key-bbbbbbbbbbbbbbbb', 'recording', 'pro', 'Pro', current_date + 10, '15:00', 240, 12990, 10000, 2254, 2100, null)$$, 'REQUEST_INVALID', 'inconsistent price (gross <> net + VAT) refused');
select pg_temp.fails($$select request_create('key-bbbbbbbbbbbbbbbb', 'recording', 'pro', 'Pro', current_date + 10, '15:00', 240, null, null, null, null, null)$$, 'REQUEST_INVALID', 'booking request without price snapshot refused');
select pg_temp.fails($$select request_create('key-bbbbbbbbbbbbbbbb', 'project', 'mixing', 'Mixing', null, null, null, 100, 83, 17, 2100, null)$$, 'REQUEST_INVALID', 'project request never carries a price');
select pg_temp.fails($$select request_create('key-bbbbbbbbbbbbbbbb', 'rental', '4', '4 hours', current_date - 1, '15:00', 240, 7490, 6190, 1300, 2100, null)$$, 'REQUEST_IN_PAST', 'past date refused');
select pg_temp.fails($$select request_create('key-bbbbbbbbbbbbbbbb', 'rental', '4', '4 hours', current_date + 200, '15:00', 240, 7490, 6190, 1300, 2100, null)$$, 'REQUEST_TOO_FAR', 'beyond the booking horizon refused');
select pg_temp.ok((select count(*) from booking_requests) = 1, 'refused requests stored nothing');
select pg_temp.ok((request_create('key-mixmixmixmixmix01', 'mix', 'mix-bv', 'Mix — Beat + Vocals', null, null, null, 10769, 8900, 1869, 2100, null)->>'created') = 'true'
              and (request_create('key-projprojprojproj1', 'project', 'mixing', 'Mixing', current_date + 3, null, null, null, null, null, null, null)->>'created') = 'true',
                  'Mix & Master and project requests registered');

-- ---------- 3. requests never block the calendar -------------------------
insert into refs values ('r2', pg_temp.rec('key-cccccccccccccccc', pg_temp.day('a'), '15:00')->>'reference');
insert into refs values ('r3', (request_create('key-dddddddddddddddd', 'rental', '4', '4 hours', pg_temp.day('a'), '14:00', 240, 7490, 6190, 1300, 2100, null))->>'reference');
select pg_temp.ok(pg_temp.ref('r1') <> pg_temp.ref('r2'), 'two customers asking for the same time get two requests');
select pg_temp.ok(pg_temp.slot_free('pro', pg_temp.day('a'), '15:00') and pg_temp.slot_free('starter', pg_temp.day('a'), '15:00'),
                  'requested slot still available on the public calendar');
select pg_temp.ok(slot_is_free(((pg_temp.day('a') + time '15:00') at time zone 'Europe/Madrid'), ((pg_temp.day('a') + time '19:00') at time zone 'Europe/Madrid'),
                               ((pg_temp.day('a') + time '19:30') at time zone 'Europe/Madrid')), 'slot_is_free ignores requests');
select pg_temp.ok((select occupied_minutes from get_occupancy('pro', pg_temp.day('a'), pg_temp.day('a'))) = 0, 'occupancy ignores requests');
select pg_temp.ok((select (request_get(pg_temp.rid(pg_temp.ref('r1')))->'overlappingRequests') @> to_jsonb(array[pg_temp.ref('r2'), pg_temp.ref('r3')])),
                  'staff view lists the other open requests for an overlapping time');
select pg_temp.ok(jsonb_array_length(request_get(pg_temp.rid(pg_temp.ref('r1')))->'conflicts') = 0, 'no conflict with the real calendar yet');

-- ---------- 4. staff list, search, filters, status changes ----------------
select pg_temp.ok((select (x->'counts'->>'prepared')::int = 5 from (select request_admin_list(null, null, null, null, null, 100) x) y), 'counts per status');
select pg_temp.ok((select jsonb_array_length(request_admin_list('open', 'rental', null, null, null, 100)->'items')) = 1, 'filter by type');
select pg_temp.ok((select jsonb_array_length(request_admin_list(null, null, pg_temp.day('a'), pg_temp.day('a'), null, 100)->'items')) = 3, 'filter by requested date');
select pg_temp.ok((select (request_admin_list(null, null, null, null, lower(substr(pg_temp.ref('r3'), 7)), 100)->'items'->0->>'reference')) = pg_temp.ref('r3'),
                  'search by part of the reference, any case');
select pg_temp.ok((select request_set_status(pg_temp.rid(pg_temp.ref('r3')), 'contacted', null, 'Carlo')->>'status') = 'contacted', 'marked as contacted');
select pg_temp.ok((select request_set_status(pg_temp.rid(pg_temp.ref('r3')), 'contacted', null, 'Carlo')->>'status') = 'contacted', 'repeated click changes nothing');
select pg_temp.ok((select count(*) from admin_audit_log where entity = 'request' and action = 'contacted') = 1, 'contact audited once');
select pg_temp.fails(format('select request_set_status(%L, %L, null, %L)', pg_temp.rid(pg_temp.ref('r3')), 'confirmed', 'Carlo'), 'REQUEST_INVALID', 'confirmation only through the confirmation function');
select pg_temp.fails(format('select request_set_status(%L, %L, null, %L)', pg_temp.rid(pg_temp.ref('r3')), 'declined', ''), 'REQUEST_INVALID', 'staff name required');

-- ---------- 5. confirmation ----------------------------------------------
select pg_temp.ok((select request_confirm_booking(pg_temp.rid(pg_temp.ref('r1')), null, null, null, null, null,
                     'Nova', 'nova@example.com', '+34 600 000 000', null, 'Bring drums', false, 'Carlo')->>'status') = 'confirmed',
                  'staff confirm the first request');
select pg_temp.ok((select b.status = 'confirmed' and b.source = 'admin' and b.admin_kind = 'recording' and b.price_cents = 12990
                          and b.starts_at = r.starts_at and b.ends_at = r.ends_at and b.blocked_until = b.ends_at + interval '30 minutes'
                          and b.admin_notes like 'Request ' || r.reference || ' · Bring drums' and r.booking_id = b.id
                          and r.decided_by = 'Carlo' and not r.short_notice
                     from booking_requests r join bookings b on b.id = r.booking_id where r.reference = pg_temp.ref('r1')),
                  'a confirmed Recording booking (not a rental) with the snapshot price, linked to the request');
select pg_temp.ok(not pg_temp.slot_free('pro', pg_temp.day('a'), '15:00') and not pg_temp.slot_free('starter', pg_temp.day('a'), '17:30'),
                  'the confirmed booking blocks the public calendar');
select pg_temp.ok((select count(*) from admin_audit_log where entity = 'request' and action = 'confirm' and actor = 'Carlo'
                     and summary->>'reference' = pg_temp.ref('r1') and summary->>'kind' = 'recording' and summary->>'booking' like 'MRK-%') = 1
              and (select count(*) from admin_audit_log where entity = 'booking' and action = 'create' and summary->>'kind' = 'recording') = 1,
                  'confirmation audited (request and booking)');
select pg_temp.ok((select bool_and(summary::text !~ 'nova@|600 000|Nova|drums') from admin_audit_log), 'audit keeps no customer data');
select pg_temp.fails(format('select request_confirm_booking(%L, null, null, null, null, null, %L, null, null, null, null, false, %L)', pg_temp.rid(pg_temp.ref('r1')), 'X', 'Carlo'),
                     'REQUEST_NOT_OPEN', 'a confirmed request cannot be confirmed twice');

-- the other requests for the same time stay open and show the conflict
select pg_temp.ok((select status from booking_requests where reference = pg_temp.ref('r2')) = 'prepared'
              and (select status from booking_requests where reference = pg_temp.ref('r3')) = 'contacted',
                  'other requests for that time are not declined automatically');
select pg_temp.ok((select (request_get(pg_temp.rid(pg_temp.ref('r2')))->'conflicts'->>0) like 'recording session MRK-%'), 'their conflict is shown to staff');
select pg_temp.fails(format('select request_confirm_booking(%L, null, null, null, null, null, %L, null, null, null, null, false, %L)', pg_temp.rid(pg_temp.ref('r2')), 'Second', 'Carlo'),
                     'AGENDA_CONFLICT', 'confirming an overlapping request is refused', 'recording session MRK-');
select pg_temp.ok((select status = 'prepared' and booking_id is null and decided_at is null from booking_requests where reference = pg_temp.ref('r2'))
              and (select count(*) from bookings where admin_kind is not null) = 1, 'a refused confirmation leaves the request unchanged and creates nothing');

-- staff agree another time on WhatsApp
select pg_temp.ok((select request_confirm_booking(pg_temp.rid(pg_temp.ref('r3')), null, pg_temp.day('b'), '10:00', pg_temp.day('b'), '14:00',
                     'Band B', null, null, 7000, null, false, 'Ana')->'booking'->>'kind') = 'rental',
                  'rental confirmed at another agreed time and amount');
select pg_temp.ok((select summary ? 'requested_start' and (summary->>'requested_price_cents')::int = 7490 and (summary->>'price_cents')::int = 7000
                     from admin_audit_log where entity = 'request' and action = 'confirm' and summary->>'reference' = pg_temp.ref('r3')),
                  'changed time and amount are recorded in the audit');
select pg_temp.fails(format('select request_confirm_booking(%L, null, null, null, null, null, %L, null, null, null, null, false, %L)',
                            pg_temp.rid((select reference from booking_requests where kind = 'mix')), 'M', 'Carlo'), 'REQUEST_WRONG_KIND', 'Mix & Master requests are not studio bookings');
select pg_temp.fails(format('select request_confirm_booking(%L, null, %L, %L, %L, %L, %L, null, null, 5000, null, false, %L)',
                            pg_temp.rid((select reference from booking_requests where kind = 'project')), pg_temp.day('c'), '10:00', pg_temp.day('c'), '12:00', 'P', 'Carlo'),
                     'REQUEST_INVALID', 'a project request needs the booking type', 'Choose');
select pg_temp.ok((select request_confirm_booking(pg_temp.rid((select reference from booking_requests where kind = 'project')), 'recording',
                     pg_temp.day('c'), '10:00', pg_temp.day('c'), '12:00', 'Project Artist', null, null, 5000, null, false, 'Carlo')->'booking'->>'kind') = 'recording',
                  'a project request confirmed as a recording session');

-- closures are respected
insert into blackout_periods (period, reason, kind) values
  (tstzrange((pg_temp.day('c') + time '15:00') at time zone 'Europe/Madrid', (pg_temp.day('c') + time '18:00') at time zone 'Europe/Madrid', '[)'), 'Console repair', 'maintenance');
insert into refs values ('r4', pg_temp.rec('key-eeeeeeeeeeeeeeee', pg_temp.day('c'), '15:00')->>'reference');
select pg_temp.ok((select (request_get(pg_temp.rid(pg_temp.ref('r4')))->'conflicts'->>0) like 'maintenance%'), 'closure shown as a conflict');
select pg_temp.fails(format('select request_confirm_booking(%L, null, null, null, null, null, %L, null, null, null, null, true, %L)', pg_temp.rid(pg_temp.ref('r4')), 'X', 'Carlo'),
                     'AGENDA_CONFLICT', 'confirmation inside a maintenance period refused (even with the short-notice flag)');

-- ---------- 6. minimum notice: explicit staff exception -------------------
insert into refs values ('r5', (request_create('key-ffffffffffffffff', 'rental', '2', '2 hours',
  ((now() + interval '5 hours') at time zone 'Europe/Madrid')::date, date_trunc('hour', (now() + interval '5 hours') at time zone 'Europe/Madrid')::time,
  120, 3990, 3298, 692, 2100, null))->>'reference');
select pg_temp.ok((request_get(pg_temp.rid(pg_temp.ref('r5')))->>'withinNotice')::boolean, 'a request starting within 24 hours is flagged');
select pg_temp.fails(format('select request_confirm_booking(%L, null, null, null, null, null, %L, null, null, null, null, false, %L)', pg_temp.rid(pg_temp.ref('r5')), 'Late', 'Carlo'),
                     'REQUEST_SHORT_NOTICE', 'less than 24 hours: refused without the exception', 'short-notice');
select pg_temp.ok((select status from booking_requests where reference = pg_temp.ref('r5')) = 'prepared', 'request still open');
select pg_temp.ok((select request_confirm_booking(pg_temp.rid(pg_temp.ref('r5')), null, null, null, null, null, 'Late', null, null, null, null, true, 'Carlo')->>'shortNotice')::boolean,
                  'confirmed with the explicit short-notice exception');
select pg_temp.ok((select (summary->>'short_notice')::boolean from admin_audit_log where entity = 'request' and action = 'confirm' and summary->>'reference' = pg_temp.ref('r5')),
                  'the exception is in the audit log');

-- ---------- 7. decline / cancel -------------------------------------------
select pg_temp.ok((select request_set_status(pg_temp.rid(pg_temp.ref('r2')), 'declined', 'Time taken', 'Ana')->>'status') = 'declined', 'request declined');
select pg_temp.fails(format('select request_confirm_booking(%L, null, null, null, null, null, %L, null, null, null, null, false, %L)', pg_temp.rid(pg_temp.ref('r2')), 'X', 'Carlo'),
                     'REQUEST_NOT_OPEN', 'a declined request cannot be confirmed');
select pg_temp.fails(format('select request_set_status(%L, %L, null, %L)', pg_temp.rid(pg_temp.ref('r2')), 'contacted', 'Ana'), 'REQUEST_NOT_OPEN', 'a declined request cannot be reopened');
select pg_temp.ok((select count(*) from admin_audit_log where entity = 'request' and action = 'decline') = 1, 'decline audited');

-- ---------- 8. limits -------------------------------------------------------
select pg_temp.rec('key-ip' || lpad(i::text, 14, '0'), pg_temp.day('b'), '15:00', repeat('a', 64)) from generate_series(1, 10) i;
select pg_temp.fails(format('select pg_temp.rec(%L, %L, %L, %L)', 'key-ip-eleventh-0001', pg_temp.day('b'), '15:00', repeat('a', 64)),
                     'REQUEST_RATE_LIMITED', 'the 11th request in an hour from one address is refused');
select pg_temp.ok((pg_temp.rec('key-ip' || lpad('3', 14, '0'), pg_temp.day('b'), '15:00', repeat('a', 64))->>'created') = 'false',
                  'a retry of an existing request still answers (same reference)');
select pg_temp.ok((pg_temp.rec('key-other-address-01', pg_temp.day('b'), '15:00', repeat('b', 64))->>'created') = 'true', 'another address is not affected');
insert into booking_requests (reference, client_ref, kind, service_id, service_label)
select 'MRK-R-' || lpad(upper(to_hex(i)), 8, '0'), 'key-flood-' || lpad(i::text, 10, '0'), 'project', 'other', 'Other'
  from generate_series(1, 300) i;
select pg_temp.fails($$select request_create('key-after-flood-0001', 'project', 'other', 'Other', null, null, null, null, null, null, null, null)$$,
                     'REQUEST_RATE_LIMITED', 'at most 300 new requests per hour in total');
delete from booking_requests where client_ref like 'key-flood-%';

-- ---------- 9. expiry and retention ----------------------------------------
update booking_requests set starts_at = now() - interval '1 hour', ends_at = now() + interval '1 hour', created_at = now() - interval '3 days'
 where reference = pg_temp.ref('r4');
update booking_requests set created_at = now() - interval '91 days' where client_ref = 'key-mixmixmixmixmix01';
update booking_requests set created_at = now() - interval '120 days' where reference = pg_temp.ref('r1');   -- confirmed
update booking_requests set created_at = now() - interval '95 days' where reference = pg_temp.ref('r2');   -- declined
select pg_temp.ok((select (request_housekeeping()->>'purged')::int) = 2, 'housekeeping deletes unconfirmed requests older than 90 days');
select pg_temp.ok((select status from booking_requests where reference = pg_temp.ref('r4')) = 'expired', 'a request whose time has passed expires');
select pg_temp.ok(not exists (select 1 from booking_requests where client_ref = 'key-mixmixmixmixmix01' or reference = pg_temp.ref('r2')),
                  '90-day-old open and declined requests are gone');
select pg_temp.ok(exists (select 1 from booking_requests where reference = pg_temp.ref('r1') and status = 'confirmed')
              and exists (select 1 from bookings b join booking_requests r on r.booking_id = b.id where r.reference = pg_temp.ref('r1')),
                  'confirmed requests and their bookings are never deleted');
select pg_temp.ok((select ip_hash is null from booking_requests where client_ref = 'key-ip' || lpad('1', 14, '0')) is false, 'recent address hash kept for the limit');
update booking_requests set created_at = now() - interval '3 days' where ip_hash is not null;
select request_housekeeping();
select pg_temp.ok(not exists (select 1 from booking_requests where ip_hash is not null), 'address hashes removed after 2 days');
select pg_temp.fails(format('select request_set_status(%L, %L, null, %L)', pg_temp.rid(pg_temp.ref('r4')), 'contacted', 'Ana'), 'REQUEST_NOT_OPEN', 'an expired request cannot be handled');

-- ---------- 10. the recording kind in the agenda ---------------------------
select pg_temp.ok((select kind from admin_list_agenda(pg_temp.day('a'), pg_temp.day('a')) where reference = (
                     select b.reference from bookings b join booking_requests r on r.booking_id = b.id where r.reference = pg_temp.ref('r1'))) = 'session',
                  'agenda shows the confirmed request as a staff recording session (not an online one)');
select pg_temp.ok((select editable from admin_list_agenda(pg_temp.day('a'), pg_temp.day('a')) where reference = (
                     select b.reference from bookings b join booking_requests r on r.booking_id = b.id where r.reference = pg_temp.ref('r1'))),
                  'a staff recording session can be edited in the agenda');
select pg_temp.ok((select count(*) from admin_save_entry(null, 'recording', pg_temp.day('b'), '18:00', pg_temp.day('b'), '20:00', 'Walk-in', null, null, null, 12990, 'Ana')) = 1,
                  'staff can add a recording session directly in the agenda');
select pg_temp.fails($$select * from admin_save_entry(null, 'gift', current_date + 10, '10:00', current_date + 10, '11:00', 'X', null, null, null, null, 'Ana')$$,
                     'AGENDA_INVALID_INPUT', 'unknown agenda kinds still refused');
select pg_temp.fails($$insert into bookings (reference, package_id, status, source, admin_kind, starts_at, ends_at, blocked_until, price_cents, currency)
                       values ('MRK-X1', 'staff-entry', 'confirmed', 'admin', 'gift', now() + interval '30 days', now() + interval '31 days', now() + interval '31 days', 0, 'eur')$$,
                     'bookings_admin_kind_check', 'bookings.admin_kind still constrained');

-- ---------- 11. privileges ---------------------------------------------------
select pg_temp.ok(not has_function_privilege('anon', 'public.request_create(text, text, text, text, date, time, int, int, int, int, int, text)', 'execute')
              and not has_function_privilege('authenticated', 'public.request_confirm_booking(uuid, text, date, time, date, time, text, text, text, int, text, boolean, text)', 'execute')
              and not has_function_privilege('anon', 'public.request_admin_list(text, text, date, date, text, int)', 'execute')
              and not has_function_privilege('anon', 'public.request_get(uuid)', 'execute'),
                  'public keys cannot register, list or confirm requests');
select pg_temp.ok(has_function_privilege('service_role', 'public.request_create(text, text, text, text, date, time, int, int, int, int, int, text)', 'execute')
              and has_function_privilege('service_role', 'public.request_confirm_booking(uuid, text, date, time, date, time, text, text, text, int, text, boolean, text)', 'execute'),
                  'server role can call them');
select pg_temp.ok(not has_table_privilege('anon', 'public.booking_requests', 'select') and not has_table_privilege('authenticated', 'public.booking_requests', 'insert'),
                  'requests table not reachable with a public key');
select pg_temp.ok((select relrowsecurity from pg_class where oid = 'public.booking_requests'::regclass), 'RLS enabled on the requests table');

rollback;

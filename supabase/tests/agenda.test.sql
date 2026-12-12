-- =====================================================================
-- MRKLL booking system — technician agenda tests (migration 5, Phase 5.1)
-- Rentals, internal use, maintenance and closures: overlaps refused with a
-- clear message, nothing overwritten, every change audited.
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

-- Runs SQL and asserts it fails with the given message (and, optionally, detail).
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

create function pg_temp.at(p_day date, p_time time) returns timestamptz language sql as $$
  select (p_day + p_time) at time zone 'Europe/Madrid';
$$;

-- Save helper: same-day entry, returns the id.
create function pg_temp.save(p_kind text, p_day date, p_start time, p_end time, p_title text default 'Test entry',
                             p_id uuid default null) returns uuid language sql as $$
  select id from admin_save_entry(p_id, p_kind, p_day, p_start, p_day, p_end, p_title, null, null, null, null, 'Tester');
$$;

create function pg_temp.save_sql(p_kind text, p_day date, p_start time, p_end time, p_title text default 'Test entry',
                                 p_id uuid default null) returns text language sql as $$
  select format('select * from admin_save_entry(%L, %L, %L, %L, %L, %L, %L, null, null, null, null, %L)',
                p_id, p_kind, p_day, p_start, p_day, p_end, p_title, 'Tester');
$$;

create function pg_temp.slot_free(p_pkg text, p_day date, p_start text) returns boolean language sql as $$
  select (e->>'available')::boolean from get_availability(p_pkg, p_day, p_day) g, jsonb_array_elements(g.slots) e
   where e->>'start' = p_start;
$$;

delete from blackout_periods where reason like 'Festiu %';  -- relative dates must not land on a holiday (rolled back)
create temp table ids (name text primary key, id uuid);
create temp table d (name text primary key, day date);
insert into d values ('a', pg_temp.next_day(1, 10)), ('b', pg_temp.next_day(2, 10)), ('c', pg_temp.next_day(3, 10)),
                     ('e', pg_temp.next_day(4, 10)), ('f', pg_temp.next_day(5, 10)), ('g', pg_temp.next_day(6, 10));
create function pg_temp.day(p text) returns date language sql as $$ select day from d where name = p; $$;
create function pg_temp.id(p text) returns uuid language sql as $$ select id from ids where name = p; $$;
set client_min_messages = notice;

-- ---------- 1. create a confirmed Studio Rental ------------------------
insert into ids select 'rental', id from admin_save_entry(null, 'rental', pg_temp.day('a'), '10:00', pg_temp.day('a'), '13:00',
  'Nova Band', 'Bring own engineer', 'nova@example.com', '+34 600 000 000', 15000, 'Carlo');
select pg_temp.ok((select status = 'confirmed' and source = 'admin' and admin_kind = 'rental' and package_id = 'staff-entry'
                          and starts_at = pg_temp.at(pg_temp.day('a'), '10:00') and ends_at = pg_temp.at(pg_temp.day('a'), '13:00')
                          and blocked_until = ends_at + interval '30 minutes' and price_cents = 15000
                          and customer_name = 'Nova Band' and reference like 'MRK-%' and confirmed_at is not null
                     from bookings where id = pg_temp.id('rental')), 'rental stored as a confirmed booking with its own end and the buffer');
select pg_temp.ok((select not active and price_cents > 0 from packages where id = 'staff-entry'), 'technical package exists and is never sold online');
select pg_temp.fails($$select * from get_availability('staff-entry', current_date, current_date)$$, 'PACKAGE_NOT_FOUND', 'technical package is not public');
select pg_temp.ok(not pg_temp.slot_free('starter', pg_temp.day('a'), '10:00') and not pg_temp.slot_free('starter', pg_temp.day('a'), '12:30'),
                  'rental blocks the public recording slots');
select pg_temp.ok(pg_temp.slot_free('starter', pg_temp.day('a'), '15:00'), 'slot after rental + buffer stays free');
select pg_temp.ok((select occupied_minutes from get_occupancy('pro', pg_temp.day('a'), pg_temp.day('a'))) = 210, 'rental counts in occupancy (3 h + buffer)');
select pg_temp.ok((select count(*) from admin_audit_log where entity_id = pg_temp.id('rental') and action = 'create' and actor = 'Carlo') = 1,
                  'creation audited with the staff name');
select pg_temp.ok((select summary::text !~ 'nova@|600 000|Nova Band|Bring own' from admin_audit_log where entity_id = pg_temp.id('rental')),
                  'audit keeps no name, e-mail, phone or note of the client');

-- ---------- 2. overlaps are refused, nothing is overwritten ------------
select pg_temp.fails(pg_temp.save_sql('internal', pg_temp.day('a'), '12:00', '14:00'), 'AGENDA_CONFLICT', 'overlapping internal use refused', 'studio rental MRK-');
select pg_temp.fails(pg_temp.save_sql('rental', pg_temp.day('a'), '13:00', '15:00'), 'AGENDA_CONFLICT', 'start inside the 30-minute buffer refused', 'cleaning buffer included');
select pg_temp.ok(pg_temp.save('internal', pg_temp.day('a'), '13:30', '15:00') is not null, 'start right after the buffer accepted');
select pg_temp.fails(pg_temp.save_sql('rental', pg_temp.day('a'), '09:00', '10:15'), 'AGENDA_CONFLICT', 'end overlapping the next entry refused');
select pg_temp.ok((select count(*) from bookings where admin_kind is not null and status = 'confirmed') = 2, 'refused attempts created nothing');
select pg_temp.ok((select starts_at = pg_temp.at(pg_temp.day('a'), '10:00') and customer_name = 'Nova Band' from bookings where id = pg_temp.id('rental')),
                  'existing rental untouched');

-- website booking (confirmed) and live payment hold
insert into ids values ('web', (select booking_id from create_booking_hold('pro', pg_temp.day('b'), '10:00', 'ag-ip-1', repeat(md5('ag1'), 2))));
select pg_temp.fails(pg_temp.save_sql('rental', pg_temp.day('b'), '13:00', '14:00'), 'AGENDA_CONFLICT', 'a customer payment in progress is never overwritten', 'customer payment in progress');
select attach_checkout_session(pg_temp.id('web'), 'cs_ag');
select confirm_booking(pg_temp.id('web'), 'cs_ag', 'pi_ag', 20000, 'eur', 'Web Client', 'web@example.com', null);
select pg_temp.fails(pg_temp.save_sql('internal', pg_temp.day('b'), '14:00', '15:00'), 'AGENDA_CONFLICT', 'a paid website booking is never overwritten', 'recording session MRK-');
select pg_temp.ok(pg_temp.save('internal', pg_temp.day('b'), '15:00', '16:00') is not null, 'internal use after the website session + buffer');

-- stale hold (payment window over) is expired, not a conflict
insert into ids values ('stale', (select booking_id from create_booking_hold('starter', pg_temp.day('c'), '10:00', 'ag-ip-2', repeat(md5('ag2'), 2))));
update bookings set hold_expires_at = now() - interval '1 minute' where id = pg_temp.id('stale');
select pg_temp.ok(pg_temp.save('rental', pg_temp.day('c'), '10:00', '12:00', 'After stale hold') is not null, 'stale hold does not block the agenda');
select pg_temp.ok((select status = 'expired' from bookings where id = pg_temp.id('stale')), 'stale hold expired');

-- ---------- 3. maintenance and closures --------------------------------
select pg_temp.fails(pg_temp.save_sql('maintenance', pg_temp.day('a'), '11:00', '12:00'), 'AGENDA_CONFLICT', 'maintenance over a rental refused', 'Move or cancel it first');
insert into ids values ('maint', pg_temp.save('maintenance', pg_temp.day('e'), '10:00', '14:00', 'Console service'));
select pg_temp.ok((select kind = 'maintenance' and reason = 'Console service' and created_by = 'Tester' from blackout_periods where id = pg_temp.id('maint')),
                  'maintenance stored as a closure of kind maintenance');
select pg_temp.ok(not pg_temp.slot_free('pro', pg_temp.day('e'), '10:00') and not pg_temp.slot_free('pro', pg_temp.day('e'), '12:30'),
                  'maintenance closes the overlapping public slots');
select pg_temp.fails(pg_temp.save_sql('closure', pg_temp.day('e'), '13:00', '15:00'), 'AGENDA_CONFLICT', 'overlapping closures refused', 'maintenance "Console service"');
select pg_temp.fails(pg_temp.save_sql('rental', pg_temp.day('e'), '13:30', '15:00'), 'AGENDA_CONFLICT', 'rental inside maintenance refused');
select pg_temp.ok(pg_temp.save('rental', pg_temp.day('e'), '14:00', '16:00') is not null, 'rental starting when maintenance ends accepted');
select pg_temp.fails(format($$select * from create_booking_hold('starter', %L, '12:30', 'ag-ip-3', %L)$$, pg_temp.day('e'), repeat(md5('ag3'), 2)),
                     'SLOT_UNAVAILABLE', 'website cannot book into maintenance');
select pg_temp.fails(format($$insert into bookings (package_id, starts_at, status, source, customer_name) values ('starter', %L, 'confirmed', 'admin', 'Direct')$$,
                            pg_temp.at(pg_temp.day('e'), '11:00')), 'SLOT_UNAVAILABLE', 'even a direct insert cannot land inside a closure (trigger)');
-- a public holiday (read-only)
insert into blackout_periods (period, reason)
values (tstzrange(pg_temp.at(pg_temp.day('f'), '00:00'), pg_temp.at(pg_temp.day('f') + 1, '00:00'), '[)'), 'Festiu Test');
insert into ids values ('holiday', (select id from blackout_periods where reason = 'Festiu Test'));
select pg_temp.fails(pg_temp.save_sql('rental', pg_temp.day('f'), '10:00', '12:00'), 'AGENDA_CONFLICT', 'rental on a public holiday refused', 'public holiday "Festiu Test"');
select pg_temp.fails(pg_temp.save_sql('closure', pg_temp.day('f'), '10:00', '12:00', 'x', pg_temp.id('holiday')), 'AGENDA_NOT_EDITABLE', 'holiday cannot be edited');
select pg_temp.fails(format($$select * from admin_cancel_entry('blackout', %L, 'Tester')$$, pg_temp.id('holiday')), 'AGENDA_NOT_EDITABLE', 'holiday cannot be removed');

-- payment confirmations are never blocked by a closure added later
insert into ids values ('late', (select booking_id from create_booking_hold('starter', pg_temp.day('g'), '17:30', 'ag-ip-4', repeat(md5('ag4'), 2))));
insert into blackout_periods (period, reason)
values (tstzrange(pg_temp.at(pg_temp.day('g'), '17:00'), pg_temp.at(pg_temp.day('g'), '18:00'), '[)'), 'Loaded later by SQL');
select attach_checkout_session(pg_temp.id('late'), 'cs_late');
select pg_temp.ok(confirm_booking(pg_temp.id('late'), 'cs_late', 'pi_late', 12000, 'eur', 'Late', 'late@example.com', null) = 'confirmed',
                  'status-only confirmation still works (money is never lost)');
delete from blackout_periods where reason = 'Loaded later by SQL';

-- ---------- 4. validation ------------------------------------------------
select pg_temp.fails(pg_temp.save_sql('rental', pg_temp.day('g'), '12:00', '11:00'), 'AGENDA_INVALID_TIME', 'end before start refused');
select pg_temp.fails(pg_temp.save_sql('rental', pg_temp.day('g'), '12:00', '12:00'), 'AGENDA_INVALID_TIME', 'zero length refused');
select pg_temp.fails(pg_temp.save_sql('rental', current_date - 2, '10:00', '12:00'), 'AGENDA_IN_PAST', 'past entry refused');
select pg_temp.fails(format($$select * from admin_save_entry(null, 'rental', %L, '10:00', %L, '10:00', 'Long', null, null, null, null, 'Tester')$$,
                            pg_temp.day('g'), pg_temp.day('g') + 15), 'AGENDA_TOO_LONG', 'rental longer than 14 days refused');
select pg_temp.fails(pg_temp.save_sql('rental', pg_temp.day('g'), '10:00', '11:00', '  '), 'AGENDA_INVALID_INPUT', 'rental without a name refused', 'name of the client');
select pg_temp.fails(pg_temp.save_sql('party', pg_temp.day('g'), '10:00', '11:00'), 'AGENDA_INVALID_INPUT', 'unknown kind refused');
select pg_temp.fails(format($$select * from admin_save_entry(null, 'rental', %L, '10:00', %L, '11:00', 'X', null, 'not-an-email', null, null, 'Tester')$$,
                            pg_temp.day('g'), pg_temp.day('g')), 'AGENDA_INVALID_INPUT', 'invalid e-mail refused');
select pg_temp.fails(format($$select * from admin_save_entry(null, 'closure', %L, '10:00', %L, '11:00', 'X', null, null, null, 5000, 'Tester')$$,
                            pg_temp.day('g'), pg_temp.day('g')), 'AGENDA_INVALID_INPUT', 'closure with an amount refused');
select pg_temp.fails(format($$select * from admin_save_entry(null, 'rental', %L, '10:00', %L, '11:00', 'X', null, null, null, -1, 'Tester')$$,
                            pg_temp.day('g'), pg_temp.day('g')), 'AGENDA_INVALID_INPUT', 'negative amount refused');
select pg_temp.fails(format($$select * from admin_save_entry(null, 'rental', %L, '10:00', %L, '11:00', 'X', null, null, null, null, ' ')$$,
                            pg_temp.day('g'), pg_temp.day('g')), 'AGENDA_INVALID_INPUT', 'anonymous change refused (audit needs a name)');

-- ---------- 5. editing -----------------------------------------------------
select pg_temp.save('rental', pg_temp.day('a'), '10:30', '13:00', 'Nova Band', pg_temp.id('rental'));
select pg_temp.ok((select starts_at = pg_temp.at(pg_temp.day('a'), '10:30') and ends_at = pg_temp.at(pg_temp.day('a'), '13:00')
                          and blocked_until = pg_temp.at(pg_temp.day('a'), '13:30') from bookings where id = pg_temp.id('rental')),
                  'moving the start keeps the end chosen by staff (not the package duration)');
select pg_temp.fails(pg_temp.save_sql('rental', pg_temp.day('a'), '12:00', '14:00', 'Nova Band', pg_temp.id('rental')), 'AGENDA_CONFLICT',
                     'edit into the next entry refused');
select pg_temp.ok((select starts_at = pg_temp.at(pg_temp.day('a'), '10:30') from bookings where id = pg_temp.id('rental')), 'refused edit changed nothing');
select pg_temp.ok(pg_temp.save('rental', pg_temp.day('a'), '10:00', '13:00', 'Nova Band', pg_temp.id('rental')) = pg_temp.id('rental'),
                  'an entry never conflicts with itself');
select pg_temp.save('internal', pg_temp.day('a'), '10:00', '13:00', 'Label meeting', pg_temp.id('rental'));
select pg_temp.ok((select admin_kind = 'internal' and customer_name = 'Label meeting' and customer_email is null from bookings where id = pg_temp.id('rental')),
                  'rental can become internal use (fields replaced, not merged)');
select pg_temp.fails(pg_temp.save_sql('maintenance', pg_temp.day('a'), '10:00', '13:00', 'x', pg_temp.id('rental')), 'AGENDA_NOT_FOUND',
                     'a booking cannot be turned into a closure');
select pg_temp.fails(pg_temp.save_sql('internal', pg_temp.day('b'), '10:00', '14:00', 'x', pg_temp.id('web')), 'AGENDA_NOT_EDITABLE',
                     'website bookings cannot be edited in the agenda');
select pg_temp.save('maintenance', pg_temp.day('e'), '09:00', '14:00', 'Console service', pg_temp.id('maint'));
select pg_temp.ok((select lower(period) = pg_temp.at(pg_temp.day('e'), '09:00') from blackout_periods where id = pg_temp.id('maint')), 'maintenance moved');
select pg_temp.ok((select count(*) from admin_audit_log where entity_id = pg_temp.id('rental') and action = 'update') = 3, 'each edit audited');
select pg_temp.ok((select summary ? 'previous_start' from admin_audit_log where entity_id = pg_temp.id('maint') and action = 'update'),
                  'audit keeps the previous times');
-- legacy manual booking (no admin_kind) keeps the migration-1 behaviour
insert into bookings (package_id, starts_at, status, source, customer_name)
values ('starter', pg_temp.at(pg_temp.day('g'), '10:00'), 'confirmed', 'admin', 'Legacy walk-in');
update bookings set starts_at = starts_at + interval '1 hour' where customer_name = 'Legacy walk-in';
select pg_temp.ok((select ends_at - starts_at = interval '2 hours' from bookings where customer_name = 'Legacy walk-in'),
                  'legacy manual bookings still keep the package duration when moved');

-- ---------- 6. cancelling ------------------------------------------------
select pg_temp.fails(format($$select * from admin_cancel_entry('booking', %L, 'Tester')$$, pg_temp.id('web')), 'AGENDA_NOT_EDITABLE',
                     'website booking cannot be cancelled here (refund flow)', 'refund');
select * from admin_cancel_entry('booking', pg_temp.id('rental'), 'Carlo');
select pg_temp.ok((select status = 'cancelled' and released_at is not null from bookings where id = pg_temp.id('rental')), 'agenda entry cancelled (kept, not deleted)');
select pg_temp.ok(pg_temp.slot_free('starter', pg_temp.day('a'), '10:00'), 'cancelled entry frees the public slot');
select pg_temp.fails(format($$select * from admin_cancel_entry('booking', %L, 'Carlo')$$, pg_temp.id('rental')), 'AGENDA_NOT_EDITABLE', 'cannot cancel twice');
select * from admin_cancel_entry('blackout', pg_temp.id('maint'), 'Carlo');
select pg_temp.ok(not exists (select 1 from blackout_periods where id = pg_temp.id('maint')), 'maintenance removed');
select pg_temp.ok((select summary->>'reason' = 'Console service' and summary->>'start' like '% 09:00'
                     from admin_audit_log where entity_id = pg_temp.id('maint') and action = 'cancel'), 'removed closure remains in the audit log');
select pg_temp.fails(format($$select * from admin_cancel_entry('blackout', %L, 'Carlo')$$, gen_random_uuid()), 'AGENDA_NOT_FOUND', 'unknown entry');

-- ---------- 7. listing ---------------------------------------------------
select pg_temp.fails($$select * from admin_list_agenda(current_date, current_date + 70)$$, 'INVALID_RANGE', 'list range limited');
insert into ids values ('hold2', (select booking_id from create_booking_hold('starter', pg_temp.day('c'), '15:00', 'ag-ip-5', repeat(md5('ag5'), 2))));
create temp table l as select * from admin_list_agenda(pg_temp.day('a') - 7, pg_temp.day('a') + 13);
select pg_temp.ok((select kind = 'recording' and not editable and title like 'Recording Pro%' from l where id = pg_temp.id('web')),
                  'website booking listed read-only');
select pg_temp.ok((select kind = 'hold' and not editable and customer_email is null and title = 'Payment in progress' from l where id = pg_temp.id('hold2')),
                  'live hold listed as payment in progress, no customer data');
select pg_temp.ok((select kind = 'holiday' and not editable from l where id = pg_temp.id('holiday')), 'holiday listed read-only');
select pg_temp.ok(not exists (select 1 from l where id in (pg_temp.id('rental'), pg_temp.id('stale'))), 'cancelled and expired entries not listed');
select pg_temp.ok((select bool_and(editable) from l where kind in ('rental', 'internal')), 'own upcoming entries editable');
select pg_temp.ok((select start_local from l where id = pg_temp.id('web')) = pg_temp.day('b')::text || ' 10:00', 'local studio time');
select pg_temp.ok((select count(*) from admin_recent_audit(5)) = 5 and (select action from admin_recent_audit(1)) = 'cancel', 'recent changes, newest first');

-- ---------- 8. daylight saving -------------------------------------------
-- 2027-10-31 is a Sunday (closed, but the agenda may still book the room).
select admin_save_entry(null, 'internal', date '2027-10-31', '01:00', date '2027-10-31', '05:00', 'DST night', null, null, null, null, 'Tester');
select pg_temp.ok((select ends_at - starts_at = interval '5 hours' from bookings where customer_name = 'DST night'),
                  '01:00–05:00 local on the fall-back night lasts 5 real hours');

-- ---------- 9. privileges --------------------------------------------------
select pg_temp.ok(not has_function_privilege('anon', 'public.admin_save_entry(uuid, text, date, time, date, time, text, text, text, text, int, text)', 'execute')
              and not has_function_privilege('authenticated', 'public.admin_cancel_entry(text, uuid, text)', 'execute')
              and not has_function_privilege('anon', 'public.admin_list_agenda(date, date)', 'execute'),
                  'public keys cannot call the agenda');
select pg_temp.ok(has_function_privilege('service_role', 'public.admin_save_entry(uuid, text, date, time, date, time, text, text, text, text, int, text)', 'execute'),
                  'server role can call the agenda');
select pg_temp.ok(not has_table_privilege('anon', 'public.admin_audit_log', 'select'), 'audit log not readable with a public key');
select pg_temp.ok(has_table_privilege('service_role', 'public.admin_audit_log', 'insert')
              and not has_table_privilege('service_role', 'public.admin_audit_log', 'update')
              and not has_table_privilege('service_role', 'public.admin_audit_log', 'delete'), 'audit log is append-only for the server role');
select pg_temp.ok((select relrowsecurity from pg_class where oid = 'public.admin_audit_log'::regclass), 'RLS enabled on the audit log');

rollback;

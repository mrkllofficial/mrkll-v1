-- =====================================================================
-- MRKLL booking system — occupancy tests (migration 4, Phase 5.1)
-- Union of real occupied intervals ∩ opening hours; holds excluded from
-- the percentage but still blocking; "full" independent of the percentage.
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

create function pg_temp.fails(sql text, expected text, label text) returns void language plpgsql as $$
declare msg text;
begin
  begin
    execute sql;
  exception when others then
    msg := sqlerrm;
  end;
  if msg is null then raise exception 'FAIL: % (no error raised)', label; end if;
  if position(expected in msg) = 0 then
    raise exception 'FAIL: % (expected "%", got "%")', label, expected, msg;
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

-- Staff booking (confirmed), like section 13 of booking_system.test.sql.
create function pg_temp.book(p_pkg text, p_day date, p_time time, p_status booking_status default 'confirmed') returns uuid
language sql as $$
  insert into bookings (package_id, starts_at, status, source, customer_name)
  values (p_pkg, pg_temp.at(p_day, p_time), p_status, 'admin', 'Occupancy test')
  returning id;
$$;

create function pg_temp.occ(p_pkg text, p_day date) returns record language sql as $$
  select (o.open_minutes, o.occupied_minutes, o.free_slots) from get_occupancy(p_pkg, p_day, p_day) o;
$$;

create function pg_temp.occupied(p_pkg text, p_day date) returns int language sql as $$
  select occupied_minutes from get_occupancy(p_pkg, p_day, p_day);
$$;

create function pg_temp.free(p_pkg text, p_day date) returns int language sql as $$
  select free_slots from get_occupancy(p_pkg, p_day, p_day);
$$;

delete from blackout_periods;  -- relative dates must not land on a holiday (rolled back)
set client_min_messages = notice;

-- ---------- shape and validation --------------------------------------
select pg_temp.fails($$select * from get_occupancy('pro', current_date, current_date + 70)$$, 'INVALID_RANGE', 'range > 62 days rejected');
select pg_temp.fails($$select * from get_occupancy('pro', current_date, current_date - 1)$$, 'INVALID_RANGE', 'reversed range rejected');
select pg_temp.fails($$select * from get_occupancy('vip', current_date, current_date + 1)$$, 'PACKAGE_NOT_FOUND', 'unknown package rejected');
select pg_temp.ok((select count(*) from get_occupancy('pro', current_date, current_date + 30)) = 31, 'one row per day, bounds included');
select pg_temp.ok((select count(*) from information_schema.parameters
                    where specific_name like 'get_occupancy%' and parameter_mode = 'OUT') = 4,
                  'only aggregated columns are returned (day, open, occupied, free)');

-- ---------- empty days -------------------------------------------------
create temp table d (name text primary key, day date);
insert into d values ('mon', pg_temp.next_day(1, 14)), ('tue', pg_temp.next_day(2, 14)), ('wed', pg_temp.next_day(3, 14)),
                     ('thu', pg_temp.next_day(4, 14)), ('fri', pg_temp.next_day(4, 14) + 1), ('sat', pg_temp.next_day(4, 14) + 2),
                     ('sun', pg_temp.next_day(7, 14));
create function pg_temp.day(p text) returns date language sql as $$ select day from d where name = p; $$;

select pg_temp.ok(pg_temp.occ('pro', pg_temp.day('mon')) = row(720, 0, 4), 'free Monday: 12 h open, nothing occupied, 4 Pro start times');
select pg_temp.ok(pg_temp.occ('starter', pg_temp.day('mon')) = row(720, 0, 5), 'free Monday: 5 Starter start times');
select pg_temp.ok(pg_temp.occ('pro', pg_temp.day('sun')) = row(0, 0, 0), 'Sunday is closed: no open minutes, no slots');

-- ---------- a confirmed booking (buffer included) ---------------------
select pg_temp.book('pro', pg_temp.day('mon'), '10:00');
select pg_temp.ok(pg_temp.occupied('pro', pg_temp.day('mon')) = 270, 'Pro 10:00 occupies 4 h + 30 min buffer');
select pg_temp.ok(pg_temp.free('pro', pg_temp.day('mon')) = 2, 'Pro 10:00 and 12:30 no longer free, 15:00 and 17:30 still free');
select pg_temp.ok(pg_temp.occupied('legend', pg_temp.day('mon')) = 270, 'occupancy is the same for every package (one room)');

-- ---------- overlaps are counted once ---------------------------------
insert into blackout_periods (period, reason)
values (tstzrange(pg_temp.at(pg_temp.day('mon'), '11:00'), pg_temp.at(pg_temp.day('mon'), '13:00'), '[)'), 'Maintenance');
select pg_temp.ok(pg_temp.occupied('pro', pg_temp.day('mon')) = 270, 'a closure inside a booking adds nothing (union, not sum)');
insert into blackout_periods (period, reason)
values (tstzrange(pg_temp.at(pg_temp.day('mon'), '14:00'), pg_temp.at(pg_temp.day('mon'), '15:00'), '[)'), 'Maintenance');
select pg_temp.ok(pg_temp.occupied('pro', pg_temp.day('mon')) = 300, 'a partly overlapping closure adds only the new 30 minutes');

-- ---------- payment holds: not counted, but still blocking -------------
select create_booking_hold('pro', pg_temp.day('mon'), '17:30', 'occ-ip-1', repeat(md5('occ1'), 2));
select pg_temp.ok(pg_temp.occupied('pro', pg_temp.day('mon')) = 300, 'a temporary payment hold does not change the occupancy');
select pg_temp.ok(pg_temp.free('pro', pg_temp.day('mon')) = 0, 'but the held start time is not free');
select pg_temp.ok((select status from get_availability('pro', pg_temp.day('mon'), pg_temp.day('mon'))) = 'unavailable',
                  'and the public calendar still shows the day as taken');

-- ---------- cancelled / expired / refunded are not counted -------------
select pg_temp.book('starter', pg_temp.day('tue'), '10:00', 'cancelled');
select pg_temp.book('starter', pg_temp.day('tue'), '12:30', 'expired');
select pg_temp.book('starter', pg_temp.day('tue'), '15:00', 'refunded');
select pg_temp.ok(pg_temp.occ('starter', pg_temp.day('tue')) = row(720, 0, 5), 'cancelled, expired and refunded bookings are ignored');
select pg_temp.book('starter', pg_temp.day('tue'), '17:30', 'needs_review');
select pg_temp.ok(pg_temp.occupied('starter', pg_temp.day('tue')) = 150, 'a paid booking under review counts');

-- ---------- clipped to opening hours ----------------------------------
select pg_temp.book('starter', pg_temp.day('wed'), '20:00');
select pg_temp.ok(pg_temp.occupied('starter', pg_temp.day('wed')) = 120, 'buffer after closing time is not counted');
insert into blackout_periods (period, reason)
values (tstzrange(pg_temp.at(pg_temp.day('thu'), '18:00'), pg_temp.at(pg_temp.day('thu') + 2, '12:00'), '[)'), 'Works');
select pg_temp.ok(pg_temp.occupied('pro', pg_temp.day('thu')) = 240, 'multi-day closure: first day counts 18:00–22:00');
select pg_temp.ok(pg_temp.occ('pro', pg_temp.day('fri')) = row(720, 720, 0), 'multi-day closure: middle day fully occupied');
select pg_temp.ok(pg_temp.occupied('pro', pg_temp.day('sat')) = 120, 'multi-day closure: last day counts 10:00–12:00');

-- ---------- "full" can happen below 100 % ------------------------------
-- next Monday: Legend 10:00 (10:00–16:30 incl. buffer) + Starter 17:30 (17:30–20:00)
select pg_temp.book('legend', pg_temp.day('mon') + 7, '10:00');
select pg_temp.book('starter', pg_temp.day('mon') + 7, '17:30');
select pg_temp.ok(pg_temp.occupied('legend', pg_temp.day('mon') + 7) = 540, '540 of 720 minutes occupied (75 %)');
select pg_temp.ok(pg_temp.free('legend', pg_temp.day('mon') + 7) = 0, 'no Legend start time left: the day is full for Legend');
select pg_temp.ok(pg_temp.free('starter', pg_temp.day('mon') + 7) = 1, 'fullness is per package: Starter 20:00 is still free');

-- ---------- local time and daylight saving ----------------------------
-- The window is built from local times, so its UTC position follows DST.
insert into bookings (package_id, starts_at, status, source, customer_name)
values ('starter', timestamptz '2027-03-27 20:00Z', 'confirmed', 'admin', 'Occupancy test'),   -- 21:00 CET
       ('starter', timestamptz '2027-03-29 19:00Z', 'confirmed', 'admin', 'Occupancy test');   -- 21:00 CEST
select pg_temp.ok(pg_temp.occupied('pro', date '2027-03-27') = 60, 'winter time: a booking at 21:00 local leaves 1 h before closing');
select pg_temp.ok(pg_temp.occupied('pro', date '2027-03-29') = 60, 'summer time: the same local hour, one hour earlier in UTC');
select pg_temp.ok((select open_minutes from get_occupancy('pro', date '2027-03-27', date '2027-03-27')) = 720
                  and (select open_minutes from get_occupancy('pro', date '2027-03-29', date '2027-03-29')) = 720,
                  'open minutes stay 720 on both sides of the change');
-- Open the studio on the DST Sundays (rolled back): a 02:00–23:00 window is 20 h in spring and 22 h in autumn.
insert into opening_hours (weekday, opens_at, closes_at) values (7, '01:00', '23:00');
select pg_temp.ok(pg_temp.occ('pro', date '2027-03-28') = row(1260, 0, 4), 'spring-forward Sunday 01:00–23:00 lasts 21 h');
select pg_temp.ok(pg_temp.occ('pro', date '2027-10-31') = row(1380, 0, 4), 'fall-back Sunday 01:00–23:00 lasts 23 h');
insert into bookings (package_id, starts_at, status, source, customer_name)
values ('starter', timestamptz '2027-10-31 00:30Z', 'confirmed', 'admin', 'Occupancy test');  -- 02:30 CEST, before the change
select pg_temp.ok(pg_temp.occupied('pro', date '2027-10-31') = 150, 'booking across the fall-back hour: 2 h + 30 min buffer, real time');

-- ---------- privileges --------------------------------------------------
select pg_temp.ok(not has_function_privilege('anon', 'public.get_occupancy(text, date, date)', 'execute'), 'anon cannot call get_occupancy');
select pg_temp.ok(not has_function_privilege('authenticated', 'public.get_occupancy(text, date, date)', 'execute'), 'authenticated cannot call get_occupancy');
select pg_temp.ok(has_function_privilege('service_role', 'public.get_occupancy(text, date, date)', 'execute'), 'service_role can call get_occupancy');

rollback;

-- =====================================================================
-- MRKLL Studios — Booking system, migration 5 (Phase 5.1: technician agenda)
-- Run after 20261213000000_occupancy.sql. Run once.
--
-- Lets authenticated studio staff (through /api/admin/agenda, server side,
-- service_role only) manage the single studio room:
--
--   * confirmed Studio Rentals and internal use  -> rows in public.bookings
--     (source 'admin', status 'confirmed', new column admin_kind), so the
--     existing overlap rule (bookings_no_overlap, buffer included) applies
--     to them exactly as to website bookings;
--   * maintenance periods and operational closures -> rows in
--     public.blackout_periods (new columns kind / note / created_by /
--     updated_at). Public holidays (reason 'Festiu …') stay read-only.
--
-- Additive only: two tables untouched in shape except for NEW nullable /
-- defaulted columns, one new append-only table (admin_audit_log), one new
-- trigger, eight new functions (including the new trigger's function). One
-- existing trigger function
-- (bookings_fill_defaults) is replaced with the same body plus ONE
-- condition, so that moving an agenda entry keeps the end time chosen by
-- the technician; every existing row (admin_kind null) behaves as before.
--
-- Safety:
--   * every write takes the same two table locks in the same order
--     (bookings, then blackout_periods), re-reads under the lock and
--     refuses overlaps with a clear AGENDA_CONFLICT message (never
--     overwrites); the exclusion constraint remains the last line of
--     defence;
--   * a new BEFORE trigger refuses active bookings inside a closure, so a
--     website hold racing with a new maintenance period cannot slip in;
--   * every create / update / cancel writes one row in admin_audit_log
--     (who, when, what; no customer e-mail or phone);
--   * nothing here is readable with a public key (RLS on, no policy,
--     functions granted to service_role only).
-- =====================================================================
-- Note: no DO blocks (the Supabase SQL Editor rejects them); checks run in
-- session-only pg_temp functions instead, inside the same transaction.

begin;

create or replace function pg_temp.mrkll_m5_guard() returns void language plpgsql as $$
begin
  if to_regclass('public.bookings') is null or to_regclass('public.payment_refunds') is null then
    raise exception 'Run migrations 20261110000000, 20261111000000 and 20261112000000 first.';
  end if;
  if to_regprocedure('public.get_occupancy(text, date, date)') is null then
    raise exception 'Run migration 20261213000000_occupancy.sql first.';
  end if;
  if exists (select 1 from information_schema.columns
             where table_schema = 'public' and table_name = 'bookings' and column_name = 'admin_kind') then
    raise exception 'Migration 5 is already applied (bookings.admin_kind exists): skip this file.';
  end if;
end $$;
select pg_temp.mrkll_m5_guard();

-- ---------------------------------------------------------------------
-- Columns
-- ---------------------------------------------------------------------

alter table public.bookings
  add column admin_kind text check (admin_kind in ('rental', 'internal')),
  add constraint admin_kind_only_for_admin check (admin_kind is null or source = 'admin');

comment on column public.bookings.admin_kind is
  'Technician agenda entry: rental (confirmed Studio Rental) or internal (internal use). Null for website and legacy manual bookings.';

alter table public.blackout_periods
  add column kind       text not null default 'closure' check (kind in ('closure', 'maintenance')),
  add column note       text check (note is null or length(note) <= 1000),
  add column created_by text,
  add column updated_at timestamptz not null default now();

comment on column public.blackout_periods.kind is
  'closure (operational closure) or maintenance. Public holidays are rows whose reason starts with "Festiu " and are read-only in the agenda.';

-- ---------------------------------------------------------------------
-- Audit log (append-only for the API role)
-- ---------------------------------------------------------------------

create table public.admin_audit_log (
  id        bigint generated always as identity primary key,
  at        timestamptz not null default now(),
  actor     text not null check (length(actor) between 1 and 80),
  action    text not null check (action in ('create', 'update', 'cancel')),
  entity    text not null check (entity in ('booking', 'blackout')),
  entity_id uuid not null,
  summary   jsonb not null default '{}'::jsonb
);

create index admin_audit_log_at_idx on public.admin_audit_log (at desc);

comment on table public.admin_audit_log is
  'Technician agenda changes: who, when, what (kind, times, reference). No customer e-mail or phone.';

-- ---------------------------------------------------------------------
-- Triggers
-- ---------------------------------------------------------------------

-- Same body as migration 1, plus "and new.admin_kind is null" on the
-- duration rule: an agenda entry has its own end time, chosen by staff.
create or replace function public.bookings_fill_defaults() returns trigger
language plpgsql set search_path = public as $$
declare
  v_pkg public.packages;
  v_buffer int;
begin
  select * into v_pkg from public.packages where id = new.package_id;
  if not found then
    raise exception 'PACKAGE_NOT_FOUND' using errcode = 'P0001';
  end if;
  select buffer_minutes into v_buffer from public.studio_settings;

  if tg_op = 'INSERT' then
    new.reference     := coalesce(new.reference, public.new_booking_reference());
    new.price_cents   := coalesce(new.price_cents, v_pkg.price_cents);
    new.currency      := coalesce(new.currency, v_pkg.currency);
    new.ends_at       := coalesce(new.ends_at, new.starts_at + make_interval(mins => v_pkg.duration_minutes));
    new.blocked_until := coalesce(new.blocked_until, new.ends_at + make_interval(mins => coalesce(v_buffer, 0)));
    if new.status = 'confirmed' and new.confirmed_at is null then
      new.confirmed_at := now();
    end if;
  else
    -- Studio moved the start (or changed package) without touching the end:
    -- keep the package duration (not for agenda entries, which have their own end).
    if (new.starts_at is distinct from old.starts_at or new.package_id is distinct from old.package_id)
       and new.ends_at is not distinct from old.ends_at
       and new.admin_kind is null then
      new.ends_at := new.starts_at + make_interval(mins => v_pkg.duration_minutes);
    end if;
    if new.ends_at is distinct from old.ends_at then
      new.blocked_until := new.ends_at + make_interval(mins => coalesce(v_buffer, 0));
    end if;
  end if;
  return new;
end $$;

-- An active booking can never start inside a closure, whoever writes it.
-- The SHARE lock serialises with closures being added (the agenda takes
-- SHARE ROW EXCLUSIVE), and the check below then sees the committed rows.
-- Status-only updates (payment confirmations) are not affected.
create or replace function public.bookings_respect_closures() returns trigger
language plpgsql set search_path = public as $$
begin
  if new.status in ('pending_payment', 'confirmed', 'needs_review') then
    lock table public.blackout_periods in share mode;
    if exists (select 1 from public.blackout_periods bp
               where bp.period && tstzrange(new.starts_at, new.ends_at, '[)')) then
      raise exception 'SLOT_UNAVAILABLE' using errcode = 'P0001';
    end if;
  end if;
  return new;
end $$;

create trigger bookings_respect_closures before insert or update of starts_at, ends_at
  on public.bookings for each row execute function public.bookings_respect_closures();

-- ---------------------------------------------------------------------
-- Agenda helpers
-- ---------------------------------------------------------------------

-- Local "YYYY-MM-DD HH:MI" of an instant, in studio time.
create or replace function public.agenda_local(p_at timestamptz) returns text
language sql stable set search_path = public as $$
  select to_char(p_at at time zone (select timezone from public.studio_settings), 'YYYY-MM-DD HH24:MI');
$$;

-- What an existing item is, for conflict messages (staff only).
create or replace function public.agenda_describe_booking(b public.bookings) returns text
language sql stable set search_path = public as $$
  select case
           when b.status = 'pending_payment' then 'a customer payment in progress'
           when b.admin_kind = 'rental'      then 'studio rental ' || b.reference
           when b.admin_kind = 'internal'    then 'internal use ' || b.reference
           when b.source = 'admin'           then 'staff booking ' || b.reference
           else 'recording session ' || b.reference
         end
         || ' (' || public.agenda_local(b.starts_at) || ' – ' || substr(public.agenda_local(b.blocked_until), 12)
         || ', cleaning buffer included)';
$$;

create or replace function public.agenda_describe_blackout(bp public.blackout_periods) returns text
language sql stable set search_path = public as $$
  select case
           when bp.reason like 'Festiu %' then 'public holiday'
           when bp.kind = 'maintenance' then 'maintenance'
           else 'closure'
         end
         || coalesce(' "' || nullif(bp.reason, '') || '"', '')
         || ' (' || public.agenda_local(lower(bp.period)) || ' – ' || public.agenda_local(upper(bp.period)) || ')';
$$;

-- ---------------------------------------------------------------------
-- admin_list_agenda: everything occupying the room between two local dates
-- ---------------------------------------------------------------------

create or replace function public.admin_list_agenda(p_from date, p_to date)
returns table (
  entry_type    text,     -- 'booking' | 'blackout'
  id            uuid,
  kind          text,     -- recording | hold | rental | internal | staff | maintenance | closure | holiday
  editable      boolean,
  status        text,
  reference     text,
  start_local   text,
  end_local     text,
  blocked_until_local text,
  title         text,
  customer_email text,
  customer_phone text,
  note          text,
  price_cents   int
)
language plpgsql stable set search_path = public as $$
declare
  v_tz   text;
  v_from timestamptz;
  v_to   timestamptz;
begin
  if p_from is null or p_to is null or p_to < p_from or p_to - p_from > 62 then
    raise exception 'INVALID_RANGE' using errcode = 'P0001';
  end if;
  select s.timezone into v_tz from public.studio_settings s;
  v_from := p_from::timestamp at time zone v_tz;
  v_to   := (p_to + 1)::timestamp at time zone v_tz;

  return query
  select 'booking'::text, b.id,
         case
           when b.status = 'pending_payment' then 'hold'
           when b.admin_kind is not null then b.admin_kind
           when b.source = 'admin' then 'staff'
           else 'recording'
         end,
         (b.admin_kind is not null and b.status = 'confirmed' and b.ends_at > now()),
         b.status::text, b.reference,
         public.agenda_local(b.starts_at), public.agenda_local(b.ends_at), public.agenda_local(b.blocked_until),
         case when b.status = 'pending_payment' then 'Payment in progress'
              when b.admin_kind is not null or b.source = 'admin' then b.customer_name
              else coalesce(p.name, b.package_id) || coalesce(' · ' || b.customer_name, '') end,
         case when b.status = 'pending_payment' then null else b.customer_email end,
         case when b.status = 'pending_payment' then null else b.customer_phone end,
         b.admin_notes,
         b.price_cents
    from public.bookings b
    left join public.packages p on p.id = b.package_id
   where b.during && tstzrange(v_from, v_to, '[)')
     and (b.status in ('confirmed', 'needs_review')
          or (b.status = 'pending_payment' and b.hold_expires_at > now()))
  union all
  select 'blackout'::text, bp.id,
         case when bp.reason like 'Festiu %' then 'holiday' else bp.kind end,
         (bp.reason is null or bp.reason not like 'Festiu %') and upper(bp.period) > now(),
         'active'::text, null::text,
         public.agenda_local(lower(bp.period)), public.agenda_local(upper(bp.period)), public.agenda_local(upper(bp.period)),
         bp.reason, null::text, null::text, bp.note, null::int
    from public.blackout_periods bp
   where bp.period && tstzrange(v_from, v_to, '[)')
  order by 7, 1;
end $$;

-- ---------------------------------------------------------------------
-- admin_save_entry: create (p_id null) or update one agenda entry
-- ---------------------------------------------------------------------

create or replace function public.admin_save_entry(
  p_id             uuid,
  p_kind           text,     -- rental | internal | maintenance | closure
  p_start_date     date,
  p_start_time     time,
  p_end_date       date,
  p_end_time       time,
  p_title          text,     -- rental / internal: who or what; closures: reason
  p_note           text,
  p_customer_email text,
  p_customer_phone text,
  p_price_cents    int,
  p_actor          text
)
returns table (entry_type text, id uuid, reference text, start_local text, end_local text)
language plpgsql volatile set search_path = public as $$
declare
  v_tz      text;
  v_buffer  int;
  v_start   timestamptz;
  v_end     timestamptz;
  v_block   timestamptz;
  v_is_bk   boolean := p_kind in ('rental', 'internal');
  v_title   text := nullif(btrim(coalesce(p_title, '')), '');
  v_note    text := nullif(btrim(coalesce(p_note, '')), '');
  v_email   text := nullif(btrim(coalesce(p_customer_email, '')), '');
  v_phone   text := nullif(btrim(coalesce(p_customer_phone, '')), '');
  v_actor   text := nullif(btrim(coalesce(p_actor, '')), '');
  v_old_b   public.bookings;
  v_old_bp  public.blackout_periods;
  v_b       public.bookings;
  v_bp      public.blackout_periods;
  v_id      uuid;
  v_ref     text;
  v_try     int := 0;
begin
  -- 1. input
  if p_kind is null or p_kind not in ('rental', 'internal', 'maintenance', 'closure') then
    raise exception 'AGENDA_INVALID_INPUT' using errcode = 'P0001', detail = 'Unknown entry type.';
  end if;
  if v_actor is null or length(v_actor) > 80 then
    raise exception 'AGENDA_INVALID_INPUT' using errcode = 'P0001', detail = 'Staff name missing.';
  end if;
  if v_title is null then
    raise exception 'AGENDA_INVALID_INPUT' using errcode = 'P0001',
      detail = case when p_kind = 'rental' then 'Enter the name of the client or artist.'
                    when p_kind = 'internal' then 'Describe the internal use.'
                    else 'Enter a reason.' end;
  end if;
  if length(v_title) > 120 or length(coalesce(v_note, '')) > 1000
     or length(coalesce(v_email, '')) > 254 or length(coalesce(v_phone, '')) > 40 then
    raise exception 'AGENDA_INVALID_INPUT' using errcode = 'P0001', detail = 'A field is too long.';
  end if;
  if v_email is not null and v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'AGENDA_INVALID_INPUT' using errcode = 'P0001', detail = 'The e-mail address is not valid.';
  end if;
  if p_price_cents is not null and (p_price_cents < 0 or p_price_cents > 10000000) then
    raise exception 'AGENDA_INVALID_INPUT' using errcode = 'P0001', detail = 'The amount is not valid.';
  end if;
  if not v_is_bk and (v_email is not null or v_phone is not null or coalesce(p_price_cents, 0) <> 0) then
    raise exception 'AGENDA_INVALID_INPUT' using errcode = 'P0001', detail = 'Closures have no client, contact or amount.';
  end if;
  if p_start_date is null or p_start_time is null or p_end_date is null or p_end_time is null then
    raise exception 'AGENDA_INVALID_TIME' using errcode = 'P0001', detail = 'Start and end are required.';
  end if;

  select s.timezone, s.buffer_minutes into v_tz, v_buffer from public.studio_settings s;
  v_start := (p_start_date + p_start_time) at time zone v_tz;
  v_end   := (p_end_date + p_end_time) at time zone v_tz;
  v_block := v_end + make_interval(mins => case when v_is_bk then coalesce(v_buffer, 0) else 0 end);
  if v_end <= v_start then
    raise exception 'AGENDA_INVALID_TIME' using errcode = 'P0001', detail = 'The end must be after the start.';
  end if;
  if v_end - v_start > (case when v_is_bk then interval '14 days' else interval '62 days' end) then
    raise exception 'AGENDA_TOO_LONG' using errcode = 'P0001',
      detail = case when v_is_bk then 'A rental or internal use can last at most 14 days.'
                    else 'A closure can last at most 62 days.' end;
  end if;

  -- 2. locks: always bookings first, then closures (same order everywhere)
  lock table public.bookings in share row exclusive mode;
  lock table public.blackout_periods in share row exclusive mode;

  -- 3. the entry being edited
  if p_id is not null then
    if v_is_bk then
      select * into v_old_b from public.bookings b where b.id = p_id for update;
      if not found then
        raise exception 'AGENDA_NOT_FOUND' using errcode = 'P0001';
      end if;
      if v_old_b.admin_kind is null or v_old_b.status <> 'confirmed' or v_old_b.ends_at <= now() then
        raise exception 'AGENDA_NOT_EDITABLE' using errcode = 'P0001',
          detail = 'Only upcoming rentals and internal use created in the agenda can be edited here.';
      end if;
    else
      select * into v_old_bp from public.blackout_periods bp where bp.id = p_id for update;
      if not found then
        raise exception 'AGENDA_NOT_FOUND' using errcode = 'P0001';
      end if;
      if v_old_bp.reason like 'Festiu %' or upper(v_old_bp.period) <= now() then
        raise exception 'AGENDA_NOT_EDITABLE' using errcode = 'P0001',
          detail = 'Public holidays and past closures cannot be edited.';
      end if;
    end if;
  end if;

  -- 4. not in the past (an entry already running may keep its start)
  if v_end <= now() then
    raise exception 'AGENDA_IN_PAST' using errcode = 'P0001', detail = 'The end is in the past.';
  end if;
  if v_start < now() - interval '1 minute' and (
       p_id is null
       or v_start is distinct from coalesce(v_old_b.starts_at, lower(v_old_bp.period))) then
    raise exception 'AGENDA_IN_PAST' using errcode = 'P0001', detail = 'The start is in the past.';
  end if;

  -- 5. stale payment holds in the way are expired first (as for the website)
  update public.bookings b
     set status = 'expired', released_at = now()
   where b.status = 'pending_payment'
     and b.hold_expires_at <= now()
     and b.during && tstzrange(v_start, greatest(v_block, v_end), '[)');

  -- 6. conflicts (re-read under the locks; never overwrite)
  if v_is_bk then
    select * into v_b from public.bookings b
     where b.during && tstzrange(v_start, v_block, '[)')
       and b.status in ('pending_payment', 'confirmed', 'needs_review')
       and b.id is distinct from p_id
     order by b.starts_at limit 1;
    if found then
      raise exception 'AGENDA_CONFLICT' using errcode = 'P0001',
        detail = 'Overlaps ' || public.agenda_describe_booking(v_b) || '.';
    end if;
    select * into v_bp from public.blackout_periods bp
     where bp.period && tstzrange(v_start, v_end, '[)')
     order by lower(bp.period) limit 1;
    if found then
      raise exception 'AGENDA_CONFLICT' using errcode = 'P0001',
        detail = 'Overlaps ' || public.agenda_describe_blackout(v_bp) || '.';
    end if;
  else
    select * into v_b from public.bookings b
     where tstzrange(b.starts_at, b.ends_at, '[)') && tstzrange(v_start, v_end, '[)')
       and b.status in ('pending_payment', 'confirmed', 'needs_review')
     order by b.starts_at limit 1;
    if found then
      raise exception 'AGENDA_CONFLICT' using errcode = 'P0001',
        detail = 'Overlaps ' || public.agenda_describe_booking(v_b) || '. Move or cancel it first.';
    end if;
    select * into v_bp from public.blackout_periods bp
     where bp.period && tstzrange(v_start, v_end, '[)')
       and bp.id is distinct from p_id
     order by lower(bp.period) limit 1;
    if found then
      raise exception 'AGENDA_CONFLICT' using errcode = 'P0001',
        detail = 'Overlaps ' || public.agenda_describe_blackout(v_bp) || '.';
    end if;
  end if;

  -- 7. write
  if v_is_bk then
    -- Inactive technical package for agenda entries (never sold online).
    insert into public.packages (id, name, duration_minutes, price_cents, currency, active, sort_order)
    values ('staff-entry', 'Studio (staff entry)', 120, 100, 'eur', false, 99)
    on conflict on constraint packages_pkey do nothing;

    if p_id is null then
      loop
        begin
          insert into public.bookings as b (
            reference, package_id, status, source, admin_kind,
            starts_at, ends_at, blocked_until, price_cents, currency,
            customer_name, customer_email, customer_phone, admin_notes, confirmed_at)
          values (
            public.new_booking_reference(), 'staff-entry', 'confirmed', 'admin', p_kind,
            v_start, v_end, v_block, coalesce(p_price_cents, 0), 'eur',
            v_title, v_email, v_phone, v_note, now())
          returning b.id, b.reference into v_id, v_ref;
          exit;
        exception
          when exclusion_violation then
            raise exception 'AGENDA_CONFLICT' using errcode = 'P0001', detail = 'Overlaps another booking.';
          when unique_violation then
            v_try := v_try + 1;
            if v_try >= 5 then raise; end if;
        end;
      end loop;
    else
      begin
        update public.bookings b
           set admin_kind = p_kind, starts_at = v_start, ends_at = v_end, blocked_until = v_block,
               price_cents = coalesce(p_price_cents, 0), customer_name = v_title,
               customer_email = v_email, customer_phone = v_phone, admin_notes = v_note, updated_at = now()
         where b.id = p_id
        returning b.id, b.reference into v_id, v_ref;
      exception
        when exclusion_violation then
          raise exception 'AGENDA_CONFLICT' using errcode = 'P0001', detail = 'Overlaps another booking.';
      end;
    end if;

    insert into public.admin_audit_log (actor, action, entity, entity_id, summary)
    values (v_actor, case when p_id is null then 'create' else 'update' end, 'booking', v_id,
            jsonb_strip_nulls(jsonb_build_object(
              'kind', p_kind, 'reference', v_ref,
              'start', public.agenda_local(v_start), 'end', public.agenda_local(v_end),
              'previous_start', public.agenda_local(v_old_b.starts_at),
              'previous_end', public.agenda_local(v_old_b.ends_at),
              'price_cents', coalesce(p_price_cents, 0))));
  else
    if p_id is null then
      insert into public.blackout_periods as bp (period, reason, kind, note, created_by)
      values (tstzrange(v_start, v_end, '[)'), v_title, p_kind, v_note, v_actor)
      returning bp.id into v_id;
    else
      update public.blackout_periods bp
         set period = tstzrange(v_start, v_end, '[)'), reason = v_title, kind = p_kind, note = v_note, updated_at = now()
       where bp.id = p_id
      returning bp.id into v_id;
    end if;

    insert into public.admin_audit_log (actor, action, entity, entity_id, summary)
    values (v_actor, case when p_id is null then 'create' else 'update' end, 'blackout', v_id,
            jsonb_strip_nulls(jsonb_build_object(
              'kind', p_kind, 'reason', v_title,
              'start', public.agenda_local(v_start), 'end', public.agenda_local(v_end),
              'previous_start', public.agenda_local(lower(v_old_bp.period)),
              'previous_end', public.agenda_local(upper(v_old_bp.period)))));
  end if;

  return query select case when v_is_bk then 'booking' else 'blackout' end, v_id, v_ref,
                      public.agenda_local(v_start), public.agenda_local(v_end);
end $$;

-- ---------------------------------------------------------------------
-- admin_cancel_entry: cancel a rental / internal use, or remove a closure
-- ---------------------------------------------------------------------

create or replace function public.admin_cancel_entry(p_entry_type text, p_id uuid, p_actor text)
returns table (entry_type text, id uuid, reference text)
language plpgsql volatile set search_path = public as $$
declare
  v_actor text := nullif(btrim(coalesce(p_actor, '')), '');
  v_b     public.bookings;
  v_bp    public.blackout_periods;
begin
  if v_actor is null or length(v_actor) > 80 then
    raise exception 'AGENDA_INVALID_INPUT' using errcode = 'P0001', detail = 'Staff name missing.';
  end if;
  if p_entry_type is null or p_entry_type not in ('booking', 'blackout') or p_id is null then
    raise exception 'AGENDA_INVALID_INPUT' using errcode = 'P0001', detail = 'Unknown entry.';
  end if;

  lock table public.bookings in share row exclusive mode;
  lock table public.blackout_periods in share row exclusive mode;

  if p_entry_type = 'booking' then
    select * into v_b from public.bookings b where b.id = p_id for update;
    if not found then
      raise exception 'AGENDA_NOT_FOUND' using errcode = 'P0001';
    end if;
    if v_b.admin_kind is null or v_b.status <> 'confirmed' or v_b.ends_at <= now() then
      raise exception 'AGENDA_NOT_EDITABLE' using errcode = 'P0001',
        detail = 'Only upcoming rentals and internal use created in the agenda can be cancelled here. Website bookings are handled with a refund.';
    end if;
    update public.bookings b set status = 'cancelled', released_at = now(), updated_at = now() where b.id = p_id;
    insert into public.admin_audit_log (actor, action, entity, entity_id, summary)
    values (v_actor, 'cancel', 'booking', p_id, jsonb_build_object(
      'kind', v_b.admin_kind, 'reference', v_b.reference,
      'start', public.agenda_local(v_b.starts_at), 'end', public.agenda_local(v_b.ends_at)));
    return query select 'booking'::text, p_id, v_b.reference;
  else
    select * into v_bp from public.blackout_periods bp where bp.id = p_id for update;
    if not found then
      raise exception 'AGENDA_NOT_FOUND' using errcode = 'P0001';
    end if;
    if v_bp.reason like 'Festiu %' or upper(v_bp.period) <= now() then
      raise exception 'AGENDA_NOT_EDITABLE' using errcode = 'P0001',
        detail = 'Public holidays and past closures cannot be removed here.';
    end if;
    delete from public.blackout_periods bp where bp.id = p_id;
    insert into public.admin_audit_log (actor, action, entity, entity_id, summary)
    values (v_actor, 'cancel', 'blackout', p_id, jsonb_strip_nulls(jsonb_build_object(
      'kind', v_bp.kind, 'reason', v_bp.reason,
      'start', public.agenda_local(lower(v_bp.period)), 'end', public.agenda_local(upper(v_bp.period)))));
    return query select 'blackout'::text, p_id, null::text;
  end if;
end $$;

-- ---------------------------------------------------------------------
-- admin_recent_audit: last changes, newest first
-- ---------------------------------------------------------------------

create or replace function public.admin_recent_audit(p_limit int)
returns table (at_local text, actor text, action text, entity text, summary jsonb)
language sql stable set search_path = public as $$
  select public.agenda_local(a.at), a.actor, a.action, a.entity, a.summary
    from public.admin_audit_log a
   order by a.at desc, a.id desc
   limit least(greatest(coalesce(p_limit, 20), 1), 100);
$$;

-- ---------------------------------------------------------------------
-- Security
-- ---------------------------------------------------------------------

alter table public.admin_audit_log enable row level security;

create or replace function pg_temp.mrkll_m5_privileges() returns void language plpgsql as $$
declare
  r text;
  f text;
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    -- append-only for the API role: no update, no delete (Supabase's
    -- default privileges would otherwise grant them)
    grant select, insert on public.admin_audit_log to service_role;
    revoke update, delete, truncate on public.admin_audit_log from service_role;
  end if;
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on public.admin_audit_log from %I', r);
    end if;
  end loop;

  foreach f in array array[
    'public.bookings_respect_closures()',
    'public.agenda_local(timestamptz)',
    'public.agenda_describe_booking(public.bookings)',
    'public.agenda_describe_blackout(public.blackout_periods)',
    'public.admin_list_agenda(date, date)',
    'public.admin_save_entry(uuid, text, date, time, date, time, text, text, text, text, int, text)',
    'public.admin_cancel_entry(text, uuid, text)',
    'public.admin_recent_audit(int)'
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
select pg_temp.mrkll_m5_privileges();

commit;

-- =====================================================================
-- MRKLL Studios — migration 9: WhatsApp booking requests
-- Run after migration 5 (20261214000000_agenda.sql), which itself needs
-- migration 4. Independent of migrations 6–8. Run once.
--
-- The website registers every WhatsApp request here BEFORE WhatsApp opens,
-- and gets back a server reference (MRK-R-XXXXXXXX) that is written into
-- the WhatsApp message. Staff find the request by that reference and
-- confirm or decline it in the staff area.
--
--   booking_requests   one row per request: kind, service, requested time,
--                      price snapshot (from the server catalogue), status.
--                      NO name, e-mail, phone or notes: those travel only in
--                      the customer's WhatsApp message. The reference opens
--                      nothing: it is a label for the chat.
--
-- Rules enforced here (not only in the API):
--   * a request NEVER blocks the calendar: it is not a booking, holds no
--     slot and is not read by get_availability / slot_is_free /
--     get_occupancy. Any number of requests may ask for the same time;
--   * one idempotency key per request (client_ref, random per browser
--     session + content): a retry or a double click returns the SAME
--     request and reference, never a second row;
--   * at most 10 requests per hour from one (keyed-hash) address and 300
--     per hour in total; the address hash is removed after 2 days;
--   * only staff confirm (functions granted to service_role only, called by
--     the staff API after the session check). Confirmation locks the
--     request, re-checks it is still open, then creates the confirmed
--     booking through admin_save_entry (migration 5: same table locks in
--     the same order, re-check under the locks, AGENDA_CONFLICT, exclusion
--     constraint and closure trigger as last line of defence) and links it,
--     in ONE transaction. Two conflicting confirmations never both succeed;
--     a refused confirmation leaves the request open and unchanged;
--   * minimum notice (studio_settings.min_notice_hours, 24 h): a start
--     sooner than that is confirmed only with the explicit short-notice
--     flag, which is stored on the request and in the audit log. It never
--     bypasses overlap, buffer or closure checks;
--   * the booking price is always passed explicitly (the request's price
--     snapshot, or the amount staff enter): never filled in from the
--     packages table;
--   * unconfirmed requests expire when the requested start has passed or
--     90 days after creation, and are deleted 90 days after creation.
--     Confirmed requests (and their bookings) are never deleted here.
--     Housekeeping runs inside request_create and request_admin_list (no
--     scheduler needed); request_housekeeping() can also be called alone.
--
-- Changes to migration 5 objects (same behaviour for every existing row):
--   * bookings.admin_kind accepts 'recording' (a Recording Session
--     confirmed by staff is not classified as a rental);
--   * admin_audit_log accepts the actions contacted / confirm / decline and
--     the entity 'request';
--   * admin_save_entry, agenda_describe_booking and admin_list_agenda are
--     replaced with the same bodies plus the 'recording' kind (listed in
--     the staff agenda as 'session'); nothing else changes.
-- Additive otherwise: one new table, new functions. Nothing is deleted.
-- Nothing is readable with a public key (RLS on, no policy; functions
-- granted to service_role only).
-- =====================================================================
-- Note: no DO blocks (the Supabase SQL Editor rejects them); checks run in
-- session-only pg_temp functions instead, inside the same transaction.

begin;

create or replace function pg_temp.mrkll_m9_guard() returns void language plpgsql as $$
begin
  if to_regclass('public.admin_audit_log') is null
     or to_regprocedure('public.admin_save_entry(uuid, text, date, time, date, time, text, text, text, text, int, text)') is null then
    raise exception 'Run migration 20261214000000_agenda.sql (and 20261213000000_occupancy.sql before it) first.';
  end if;
  if to_regclass('public.booking_requests') is not null then
    raise exception 'Migration 9 is already applied (public.booking_requests exists): skip this file.';
  end if;
  if exists (select 1 from public.bookings where admin_kind is not null and admin_kind not in ('rental', 'internal')) then
    raise exception 'Unexpected bookings.admin_kind values: review before applying.';
  end if;
end $$;
select pg_temp.mrkll_m9_guard();

-- ---------------------------------------------------------------------
-- Migration 5 objects: the 'recording' kind and the request audit entries
-- ---------------------------------------------------------------------

alter table public.bookings drop constraint bookings_admin_kind_check;
alter table public.bookings add constraint bookings_admin_kind_check
  check (admin_kind in ('rental', 'internal', 'recording'));

comment on column public.bookings.admin_kind is
  'Staff entry: rental (confirmed Studio Rental), recording (Recording Session confirmed by staff) or internal (internal use). Null for website and legacy manual bookings.';

alter table public.admin_audit_log drop constraint admin_audit_log_action_check;
alter table public.admin_audit_log add constraint admin_audit_log_action_check
  check (action in ('create', 'update', 'cancel', 'contacted', 'confirm', 'decline'));
alter table public.admin_audit_log drop constraint admin_audit_log_entity_check;
alter table public.admin_audit_log add constraint admin_audit_log_entity_check
  check (entity in ('booking', 'blackout', 'request'));

-- Same body as migration 5, plus the 'recording' line.
create or replace function public.agenda_describe_booking(b public.bookings) returns text
language sql stable set search_path = public as $$
  select case
           when b.status = 'pending_payment' then 'a customer payment in progress'
           when b.admin_kind = 'rental'      then 'studio rental ' || b.reference
           when b.admin_kind = 'recording'   then 'recording session ' || b.reference
           when b.admin_kind = 'internal'    then 'internal use ' || b.reference
           when b.source = 'admin'           then 'staff booking ' || b.reference
           else 'recording session ' || b.reference
         end
         || ' (' || public.agenda_local(b.starts_at) || ' – ' || substr(public.agenda_local(b.blocked_until), 12)
         || ', cleaning buffer included)';
$$;

-- Same body as migration 5; the only changes: the kind 'recording' is a
-- booking like 'rental' and 'internal' (comments, kind list, v_is_bk and
-- two messages).
create or replace function public.admin_save_entry(
  p_id             uuid,
  p_kind           text,     -- rental | internal | recording | maintenance | closure
  p_start_date     date,
  p_start_time     time,
  p_end_date       date,
  p_end_time       time,
  p_title          text,     -- rental / recording / internal: who or what; closures: reason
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
  v_is_bk   boolean := p_kind in ('rental', 'internal', 'recording');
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
  if p_kind is null or p_kind not in ('rental', 'internal', 'recording', 'maintenance', 'closure') then
    raise exception 'AGENDA_INVALID_INPUT' using errcode = 'P0001', detail = 'Unknown entry type.';
  end if;
  if v_actor is null or length(v_actor) > 80 then
    raise exception 'AGENDA_INVALID_INPUT' using errcode = 'P0001', detail = 'Staff name missing.';
  end if;
  if v_title is null then
    raise exception 'AGENDA_INVALID_INPUT' using errcode = 'P0001',
      detail = case when p_kind in ('rental', 'recording') then 'Enter the name of the client or artist.'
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
      detail = case when v_is_bk then 'A rental, recording session or internal use can last at most 14 days.'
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

-- Staff agenda: same body as migration 5 plus one line — a recording
-- session confirmed by staff is listed as 'session' (editable), apart from
-- 'recording' (booked online, read-only). Same signature: grants are kept.
create or replace function public.admin_list_agenda(p_from date, p_to date)
returns table (
  entry_type    text,     -- 'booking' | 'blackout'
  id            uuid,
  kind          text,     -- recording | hold | rental | session | internal | staff | maintenance | closure | holiday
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
           when b.admin_kind = 'recording' then 'session'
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
-- Requests
-- ---------------------------------------------------------------------

create table public.booking_requests (
  id               uuid primary key default gen_random_uuid(),
  reference        text not null unique check (reference ~ '^MRK-R-[0-9A-HJKMNP-TV-Z]{8}$'),
  client_ref       text not null unique check (client_ref ~ '^[A-Za-z0-9-]{16,80}$'),
  kind             text not null check (kind in ('rental', 'recording', 'mix', 'project')),
  service_id       text not null check (service_id ~ '^[a-z0-9-]{1,32}$'),
  service_label    text not null check (length(service_label) between 1 and 80),
  duration_minutes int  check (duration_minutes between 30 and 1440),
  starts_at        timestamptz,
  ends_at          timestamptz,
  preferred_date   date,
  gross_cents      int  check (gross_cents between 0 and 10000000),
  net_cents        int  check (net_cents >= 0),
  vat_cents        int  check (vat_cents >= 0),
  vat_bps          int  check (vat_bps between 0 and 10000),
  currency         text not null default 'eur' check (currency ~ '^[a-z]{3}$'),
  status           text not null default 'prepared'
                   check (status in ('prepared', 'contacted', 'confirmed', 'declined', 'cancelled', 'expired')),
  staff_note       text check (staff_note is null or length(staff_note) <= 500),
  booking_id       uuid unique references public.bookings(id),
  short_notice     boolean not null default false,
  ip_hash          text check (ip_hash is null or ip_hash ~ '^[0-9a-f]{64}$'),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  contacted_at     timestamptz,
  decided_at       timestamptz,
  decided_by       text check (decided_by is null or length(decided_by) between 1 and 80),
  constraint booking_requests_price_complete check (
    (gross_cents is null and net_cents is null and vat_cents is null and vat_bps is null)
    or (gross_cents is not null and net_cents is not null and vat_cents is not null and vat_bps is not null
        and gross_cents = net_cents + vat_cents)),
  constraint booking_requests_times check (
    (starts_at is null and ends_at is null)
    or (starts_at is not null and (ends_at is null or ends_at > starts_at))),
  constraint booking_requests_kind_shape check (
    case kind
      when 'rental'    then starts_at is not null and ends_at is not null and duration_minutes is not null and gross_cents is not null
      when 'recording' then starts_at is not null and ends_at is not null and duration_minutes is not null and gross_cents is not null
      when 'mix'       then starts_at is null and preferred_date is null and gross_cents is not null
      else gross_cents is null
    end),
  constraint booking_requests_confirmed_has_booking check (status <> 'confirmed' or booking_id is not null),
  constraint booking_requests_booking_only_confirmed check (booking_id is null or status = 'confirmed'),
  constraint booking_requests_decided check (status in ('prepared', 'contacted', 'expired') or decided_at is not null)
);

create index booking_requests_status_idx  on public.booking_requests (status, starts_at);
create index booking_requests_created_idx on public.booking_requests (created_at);
create index booking_requests_ip_idx      on public.booking_requests (ip_hash, created_at) where ip_hash is not null;
create index booking_requests_during_idx  on public.booking_requests using gist (tstzrange(starts_at, ends_at, '[)'))
  where starts_at is not null and ends_at is not null;

comment on table public.booking_requests is
  'WhatsApp booking requests registered by the website. Not bookings: they never block the calendar. No name, e-mail, phone or notes (those stay in WhatsApp). Unconfirmed rows are deleted 90 days after creation.';

-- MRK-R- + 8 Crockford base-32 characters from 40 random bits.
create function public.request_new_reference() returns text
language sql volatile set search_path = public as $$
  select 'MRK-R-' || string_agg(substr('0123456789ABCDEFGHJKMNPQRSTVWXYZ', get_byte(x.b, i.n) % 32 + 1, 1), '' order by i.ord)
    from (select decode(replace(gen_random_uuid()::text, '-', ''), 'hex') as b) x,
         unnest(array[0, 1, 2, 3, 4, 5, 9, 10]) with ordinality as i(n, ord);
$$;

-- Staff view of one request: times in studio time, conflicts with the
-- real calendar (confirmed bookings, payments in progress, closures) and
-- other open requests for an overlapping time. Never any customer data.
create function public.request_json(p_id uuid)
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

-- Expiry and retention. Never touches confirmed requests or bookings.
-- Rows locked by a staff action in progress are skipped (next run).
create function public.request_housekeeping()
returns jsonb language plpgsql volatile set search_path = public as $$
declare
  v_expired int;
  v_purged  int;
  v_ip      int;
begin
  with due as (
    select id from public.booking_requests
     where status in ('prepared', 'contacted')
       and (starts_at <= now()
            or preferred_date < (now() at time zone (select timezone from public.studio_settings))::date
            or created_at < now() - interval '90 days')
     for update skip locked
  )
  update public.booking_requests r set status = 'expired', updated_at = now()
    from due where r.id = due.id;
  get diagnostics v_expired = row_count;

  with old as (
    select id from public.booking_requests
     where status in ('prepared', 'contacted', 'declined', 'cancelled', 'expired')
       and created_at < now() - interval '90 days'
     for update skip locked
  )
  delete from public.booking_requests r using old where r.id = old.id;
  get diagnostics v_purged = row_count;

  with ips as (
    select id from public.booking_requests
     where ip_hash is not null and created_at < now() - interval '2 days'
     for update skip locked
  )
  update public.booking_requests r set ip_hash = null from ips where r.id = ips.id;
  get diagnostics v_ip = row_count;

  return jsonb_build_object('expired', v_expired, 'purged', v_purged, 'addressHashesRemoved', v_ip);
end $$;

-- ---------------------------------------------------------------------
-- Website side (called by the API with the service key, after the origin,
-- honeypot, timing and in-memory checks). The price comes from the
-- server catalogue (api/_lib/catalog.js), never from the browser.
-- ---------------------------------------------------------------------

create function public.request_create(
  p_client_ref    text,
  p_kind          text,
  p_service_id    text,
  p_service_label text,
  p_start_date    date,
  p_start_time    time,
  p_duration      int,
  p_gross_cents   int,
  p_net_cents     int,
  p_vat_cents     int,
  p_vat_bps       int,
  p_ip_hash       text
)
returns jsonb language plpgsql volatile set search_path = public as $$
declare
  v_s      public.studio_settings;
  v_today  date;
  v_start  timestamptz;
  v_end    timestamptz;
  v_pref   date;
  v_r      public.booking_requests;
  v_try    int := 0;
begin
  -- 1. the same request again (retry, double click): same row, nothing new
  select * into v_r from public.booking_requests where client_ref = p_client_ref;
  if found then
    if v_r.kind is distinct from p_kind or v_r.service_id is distinct from p_service_id then
      raise exception 'REQUEST_INVALID' using errcode = 'P0001', detail = 'This request key was already used for another request.';
    end if;
    return jsonb_build_object('created', false, 'reference', v_r.reference, 'kind', v_r.kind);
  end if;

  -- 2. input
  if p_client_ref is null or p_client_ref !~ '^[A-Za-z0-9-]{16,80}$' then
    raise exception 'REQUEST_INVALID' using errcode = 'P0001', detail = 'Missing request key.';
  end if;
  if p_kind is null or p_kind not in ('rental', 'recording', 'mix', 'project') then
    raise exception 'REQUEST_INVALID' using errcode = 'P0001', detail = 'Unknown request type.';
  end if;
  if p_service_id is null or p_service_id !~ '^[a-z0-9-]{1,32}$'
     or p_service_label is null or length(btrim(p_service_label)) not between 1 and 80 then
    raise exception 'REQUEST_INVALID' using errcode = 'P0001', detail = 'Unknown service.';
  end if;
  if (p_kind = 'project') <> (p_gross_cents is null) then
    raise exception 'REQUEST_INVALID' using errcode = 'P0001', detail = 'Price snapshot missing or not expected.';
  end if;

  select * into v_s from public.studio_settings;
  v_today := (now() at time zone v_s.timezone)::date;

  if p_kind in ('rental', 'recording') then
    if p_start_date is null or p_start_time is null or p_duration is null or p_duration not between 30 and 1440 then
      raise exception 'REQUEST_INVALID' using errcode = 'P0001', detail = 'Date, start time and duration are required.';
    end if;
    v_start := (p_start_date + p_start_time) at time zone v_s.timezone;
    v_end   := v_start + make_interval(mins => p_duration);
  elsif p_kind = 'project' and p_start_date is not null then
    if p_start_time is not null then
      v_start := (p_start_date + p_start_time) at time zone v_s.timezone;
    else
      v_pref := p_start_date;
    end if;
  end if;
  if v_start is not null and v_start <= now() then
    raise exception 'REQUEST_IN_PAST' using errcode = 'P0001';
  end if;
  if coalesce(v_pref, (v_start at time zone v_s.timezone)::date) < v_today then
    raise exception 'REQUEST_IN_PAST' using errcode = 'P0001';
  end if;
  if coalesce(v_pref, (v_start at time zone v_s.timezone)::date) > v_today + v_s.max_advance_days then
    raise exception 'REQUEST_TOO_FAR' using errcode = 'P0001';
  end if;

  -- 3. anti-abuse (database side, shared by every server instance)
  if p_ip_hash is not null and (select count(*) from public.booking_requests
                                 where ip_hash = p_ip_hash and created_at > now() - interval '1 hour') >= 10 then
    raise exception 'REQUEST_RATE_LIMITED' using errcode = 'P0001';
  end if;
  if (select count(*) from public.booking_requests where created_at > now() - interval '1 hour') >= 300 then
    raise exception 'REQUEST_RATE_LIMITED' using errcode = 'P0001';
  end if;

  perform public.request_housekeeping();

  -- 4. write (a reference collision is retried; a concurrent first call
  --    with the same key wins and its row is returned)
  loop
    begin
      insert into public.booking_requests as r (
        reference, client_ref, kind, service_id, service_label, duration_minutes,
        starts_at, ends_at, preferred_date, gross_cents, net_cents, vat_cents, vat_bps, ip_hash)
      values (
        public.request_new_reference(), p_client_ref, p_kind, p_service_id, btrim(p_service_label),
        case when p_kind in ('rental', 'recording') then p_duration end,
        v_start, v_end, v_pref,
        p_gross_cents, p_net_cents, p_vat_cents, p_vat_bps, p_ip_hash)
      on conflict (client_ref) do nothing
      returning * into v_r;
      if v_r.id is null then
        select * into v_r from public.booking_requests where client_ref = p_client_ref;
        return jsonb_build_object('created', false, 'reference', v_r.reference, 'kind', v_r.kind);
      end if;
      exit;
    exception
      when unique_violation then
        v_try := v_try + 1;
        if v_try >= 5 then raise; end if;
      when check_violation then
        raise exception 'REQUEST_INVALID' using errcode = 'P0001', detail = 'The request is not complete.';
    end;
  end loop;

  return jsonb_build_object('created', true, 'reference', v_r.reference, 'kind', v_r.kind);
end $$;

-- ---------------------------------------------------------------------
-- Staff side (the staff API checks the signed session first)
-- ---------------------------------------------------------------------

-- p_status: null (all), 'open' (prepared + contacted) or one status.
-- p_from / p_to: requested date (or creation date when none was asked).
-- p_search: part of a reference (case-insensitive).
create function public.request_admin_list(
  p_status text, p_kind text, p_from date, p_to date, p_search text, p_limit int
)
returns jsonb language plpgsql volatile set search_path = public as $$
declare
  v_tz     text;
  v_search text := upper(regexp_replace(coalesce(p_search, ''), '[^A-Za-z0-9-]', '', 'g'));
  v_items  jsonb;
  v_counts jsonb;
begin
  if p_status is not null and p_status not in ('open', 'prepared', 'contacted', 'confirmed', 'declined', 'cancelled', 'expired') then
    raise exception 'REQUEST_INVALID' using errcode = 'P0001', detail = 'Unknown status.';
  end if;
  if p_kind is not null and p_kind not in ('rental', 'recording', 'mix', 'project') then
    raise exception 'REQUEST_INVALID' using errcode = 'P0001', detail = 'Unknown request type.';
  end if;
  perform public.request_housekeeping();
  select s.timezone into v_tz from public.studio_settings s;

  select coalesce(jsonb_agg(public.request_json(x.id) order by x.ord1, x.ord2, x.created_at desc), '[]'::jsonb) into v_items
    from (
      select r.id, r.created_at,
             case when r.status in ('prepared', 'contacted') then 0 else 1 end as ord1,
             case when r.status in ('prepared', 'contacted') then coalesce(r.starts_at, r.preferred_date::timestamp at time zone v_tz)
                  else null end as ord2
        from public.booking_requests r
       where (p_status is null
              or (p_status = 'open' and r.status in ('prepared', 'contacted'))
              or r.status = p_status)
         and (p_kind is null or r.kind = p_kind)
         and (p_from is null or coalesce((r.starts_at at time zone v_tz)::date, r.preferred_date, (r.created_at at time zone v_tz)::date) >= p_from)
         and (p_to is null or coalesce((r.starts_at at time zone v_tz)::date, r.preferred_date, (r.created_at at time zone v_tz)::date) <= p_to)
         and (v_search = '' or r.reference like '%' || v_search || '%')
       order by ord1, ord2 nulls last, r.created_at desc
       limit least(greatest(coalesce(p_limit, 100), 1), 300)
    ) x;

  select jsonb_object_agg(st, n) into v_counts from (
    select st, (select count(*) from public.booking_requests r where r.status = st) as n
      from unnest(array['prepared', 'contacted', 'confirmed', 'declined', 'cancelled', 'expired']) as st) c;

  return jsonb_build_object('items', v_items, 'counts', v_counts);
end $$;

create function public.request_get(p_id uuid)
returns jsonb language sql stable set search_path = public as $$
  select public.request_json(p_id);
$$;

-- contacted (staff saw the WhatsApp message), declined or cancelled.
create function public.request_set_status(p_id uuid, p_status text, p_note text, p_actor text)
returns jsonb language plpgsql volatile set search_path = public as $$
declare
  v_actor text := nullif(btrim(coalesce(p_actor, '')), '');
  v_note  text := nullif(btrim(coalesce(p_note, '')), '');
  v_r     public.booking_requests;
begin
  if v_actor is null or length(v_actor) > 80 then
    raise exception 'REQUEST_INVALID' using errcode = 'P0001', detail = 'Staff name missing.';
  end if;
  if p_status is null or p_status not in ('contacted', 'declined', 'cancelled') then
    raise exception 'REQUEST_INVALID' using errcode = 'P0001', detail = 'Unknown status.';
  end if;
  if length(coalesce(v_note, '')) > 500 then
    raise exception 'REQUEST_INVALID' using errcode = 'P0001', detail = 'The note is too long.';
  end if;
  select * into v_r from public.booking_requests where id = p_id for update;
  if not found then
    raise exception 'REQUEST_NOT_FOUND' using errcode = 'P0001';
  end if;
  if v_r.status = p_status then
    return public.request_json(p_id);                   -- repeated click
  end if;
  if v_r.status not in ('prepared', 'contacted') then
    raise exception 'REQUEST_NOT_OPEN' using errcode = 'P0001', detail = 'This request is ' || v_r.status || '.';
  end if;
  update public.booking_requests
     set status = p_status,
         staff_note = coalesce(v_note, staff_note),
         contacted_at = case when p_status = 'contacted' then now() else contacted_at end,
         decided_at = case when p_status <> 'contacted' then now() else decided_at end,
         decided_by = case when p_status <> 'contacted' then v_actor else decided_by end,
         updated_at = now()
   where id = p_id;
  insert into public.admin_audit_log (actor, action, entity, entity_id, summary)
  values (v_actor, case p_status when 'contacted' then 'contacted' when 'declined' then 'decline' else 'cancel' end,
          'request', p_id, jsonb_strip_nulls(jsonb_build_object(
            'reference', v_r.reference, 'kind', v_r.kind, 'service', v_r.service_id,
            'start', public.agenda_local(v_r.starts_at), 'from', v_r.status, 'to', p_status)));
  return public.request_json(p_id);
end $$;

-- Confirm a Rental / Recording / project request: creates the confirmed
-- booking (admin_save_entry: locks, conflict re-check, audit) and links it,
-- all or nothing. p_booking_kind: null for rental / recording requests
-- (their own kind); 'recording' or 'rental' for a project request.
-- Times default to the requested ones (staff may agree another time on
-- WhatsApp); the price defaults to the request's snapshot.
create function public.request_confirm_booking(
  p_id           uuid,
  p_booking_kind text,
  p_start_date   date,
  p_start_time   time,
  p_end_date     date,
  p_end_time     time,
  p_name         text,
  p_email        text,
  p_phone        text,
  p_price_cents  int,
  p_note         text,
  p_short_notice boolean,
  p_actor        text
)
returns jsonb language plpgsql volatile set search_path = public as $$
declare
  v_actor  text := nullif(btrim(coalesce(p_actor, '')), '');
  v_r      public.booking_requests;
  v_s      public.studio_settings;
  v_kind   text;
  v_sd     date;
  v_st     time;
  v_ed     date;
  v_et     time;
  v_start  timestamptz;
  v_price  int;
  v_short  boolean;
  v_note   text;
  v_saved  record;
begin
  if v_actor is null or length(v_actor) > 80 then
    raise exception 'REQUEST_INVALID' using errcode = 'P0001', detail = 'Staff name missing.';
  end if;

  -- 1. the request, locked: one decision at a time
  select * into v_r from public.booking_requests where id = p_id for update;
  if not found then
    raise exception 'REQUEST_NOT_FOUND' using errcode = 'P0001';
  end if;
  if v_r.status not in ('prepared', 'contacted') then
    raise exception 'REQUEST_NOT_OPEN' using errcode = 'P0001', detail = 'This request is ' || v_r.status || '.';
  end if;
  if v_r.kind = 'mix' then
    raise exception 'REQUEST_WRONG_KIND' using errcode = 'P0001', detail = 'Mix & Master requests are confirmed as orders.';
  end if;
  v_kind := case when v_r.kind in ('rental', 'recording') then v_r.kind else p_booking_kind end;
  if v_kind is null or v_kind not in ('rental', 'recording')
     or (p_booking_kind is not null and p_booking_kind <> v_kind) then
    raise exception 'REQUEST_INVALID' using errcode = 'P0001', detail = 'Choose Recording session or Studio rental.';
  end if;

  -- 2. the time and price to confirm
  select * into v_s from public.studio_settings;
  v_sd := coalesce(p_start_date, (v_r.starts_at at time zone v_s.timezone)::date);
  v_st := coalesce(p_start_time, (v_r.starts_at at time zone v_s.timezone)::time);
  v_ed := coalesce(p_end_date, (v_r.ends_at at time zone v_s.timezone)::date);
  v_et := coalesce(p_end_time, (v_r.ends_at at time zone v_s.timezone)::time);
  if v_sd is null or v_st is null or v_ed is null or v_et is null then
    raise exception 'AGENDA_INVALID_TIME' using errcode = 'P0001', detail = 'Start and end are required.';
  end if;
  v_start := (v_sd + v_st) at time zone v_s.timezone;
  v_price := coalesce(p_price_cents, v_r.gross_cents);
  if v_price is null then
    raise exception 'REQUEST_INVALID' using errcode = 'P0001', detail = 'Enter the agreed amount.';
  end if;

  -- 3. minimum notice: only with the explicit staff exception
  v_short := v_start < now() + make_interval(hours => v_s.min_notice_hours);
  if v_short and coalesce(p_short_notice, false) is not true then
    raise exception 'REQUEST_SHORT_NOTICE' using errcode = 'P0001',
      detail = 'Starts in less than ' || v_s.min_notice_hours || ' hours. Confirm the short-notice exception to continue.';
  end if;

  -- 4. the booking: same locks, checks, constraint and audit as the agenda
  v_note := left('Request ' || v_r.reference || coalesce(' · ' || nullif(btrim(coalesce(p_note, '')), ''), ''), 1000);
  select * into v_saved from public.admin_save_entry(
    null, v_kind, v_sd, v_st, v_ed, v_et, p_name, v_note, p_email, p_phone, v_price, v_actor);

  -- 5. the request points at its booking
  update public.booking_requests
     set status = 'confirmed', booking_id = v_saved.id, short_notice = v_short,
         decided_at = now(), decided_by = v_actor, updated_at = now()
   where id = p_id;

  insert into public.admin_audit_log (actor, action, entity, entity_id, summary)
  values (v_actor, 'confirm', 'request', p_id, jsonb_strip_nulls(jsonb_build_object(
    'reference', v_r.reference, 'kind', v_kind, 'booking', v_saved.reference,
    'start', v_saved.start_local, 'end', v_saved.end_local,
    'requested_start', case when v_start is distinct from v_r.starts_at then public.agenda_local(v_r.starts_at) end,
    'price_cents', v_price,
    'requested_price_cents', case when v_price is distinct from v_r.gross_cents then v_r.gross_cents end,
    'short_notice', case when v_short then true end)));

  return public.request_json(p_id);
end $$;

-- ---------------------------------------------------------------------
-- Security
-- ---------------------------------------------------------------------

alter table public.booking_requests enable row level security;

create or replace function pg_temp.mrkll_m9_privileges() returns void language plpgsql as $$
declare
  r text;
  f text;
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select, insert, update, delete on public.booking_requests to service_role;
    revoke truncate on public.booking_requests from service_role;
  end if;
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on public.booking_requests from %I', r);
    end if;
  end loop;

  foreach f in array array[
    'public.agenda_describe_booking(public.bookings)',
    'public.admin_save_entry(uuid, text, date, time, date, time, text, text, text, text, int, text)',
    'public.request_new_reference()',
    'public.request_json(uuid)',
    'public.request_housekeeping()',
    'public.request_create(text, text, text, text, date, time, int, int, int, int, int, text)',
    'public.request_admin_list(text, text, date, date, text, int)',
    'public.request_get(uuid)',
    'public.request_set_status(uuid, text, text, text)',
    'public.request_confirm_booking(uuid, text, date, time, date, time, text, text, text, int, text, boolean, text)'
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
select pg_temp.mrkll_m9_privileges();

commit;

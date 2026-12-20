-- =====================================================================
-- MRKLL Studios — project inquiries, clients and internal notes
-- Migration 14, forward-only, additive: after migration 13.
--
-- Why a migration: until now a message sent with the Contact or Records
-- form was only e-mailed to the studio (api/contact.js) and nothing was
-- stored, so the staff area could not list it, follow it up or link it to
-- a client. The project inquiry form (/api/contact?op=inquiry) now saves
-- every inquiry BEFORE any e-mail is sent, and the staff area (/admin)
-- reviews it. Existing tables cannot hold this: booking_requests
-- (migration 9) deliberately stores no name, e-mail or phone.
--
-- New tables (personal data; nothing is readable with a public key):
--   clients         one row per e-mail address (lower case): name,
--                   artist / company, Instagram. Every inquiry from the
--                   same address is attached to the same client.
--   inquiries       one row per project inquiry: what the person wrote,
--                   consent time and privacy notice version, a keyed hash
--                   of the IP address (never the address), status
--                   pending -> contacted -> approved | rejected.
--   inquiry_emails  delivery record of the two e-mails of each inquiry
--                   (client_confirmation, internal_notification):
--                   pending | sending | accepted | failed | abandoned.
--                   'accepted' means the provider (Brevo) accepted the
--                   message for delivery, NOT that it reached an inbox.
--   client_notes    private staff notes on a client (optionally about one
--                   inquiry). Never sent to anyone.
-- admin_audit_log (migration 5) also accepts the actions approve, reject,
-- note, erase and the entities inquiry, client. Audit summaries hold the
-- reference and status only: no e-mail, no note text.
--
-- Idempotency and abuse limits (shared by every server instance):
--   * the same submission id returns the inquiry already saved;
--   * the same text from the same address within 24 hours too;
--   * at most 5 inquiries per hour per IP hash and 3 per hour per address.
-- Inquiries never touch bookings: they reserve nothing and never block
-- availability. A booking is only made by staff (agenda / request confirm,
-- which recheck conflicts, buffer and opening hours on the server).
--
-- Data protection: client_erase removes the personal data of a client
-- (profile, inquiries, notes) on request and keeps only what is needed to
-- show that an inquiry existed. Bookings and orders are separate records.
--
-- Requires migrations 1 to 9 (13 is unrelated: data only). Order: 1 … 13, 14.
-- Stops (and rolls back, changing nothing) if it was already applied.
-- Row Level Security on every new table with no policy; table and function
-- privileges for service_role only (the server API); revoked from anon,
-- authenticated and public.
-- =====================================================================
-- Note: no DO blocks (the Supabase SQL Editor rejects them); checks run in
-- session-only pg_temp functions instead, inside the same transaction.

begin;

create or replace function pg_temp.mrkll_m14_guard() returns void language plpgsql as $$
begin
  if to_regclass('public.booking_requests') is null
     or to_regclass('public.admin_audit_log') is null
     or to_regprocedure('public.agenda_local(timestamptz)') is null then
    raise exception 'Run migrations 1 to 9 (up to 20261218000000_booking_requests.sql) first.';
  end if;
  if to_regclass('public.inquiries') is not null or to_regclass('public.clients') is not null then
    raise exception 'Migration 14 is already applied (public.inquiries exists): skip this file.';
  end if;
  if exists (select 1 from public.admin_audit_log
              where action not in ('create', 'update', 'cancel', 'contacted', 'confirm', 'decline')
                 or entity not in ('booking', 'blackout', 'request')) then
    raise exception 'Unexpected admin_audit_log rows: review before applying.';
  end if;
end $$;
select pg_temp.mrkll_m14_guard();

-- ---------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------

create table public.clients (
  id              uuid primary key default gen_random_uuid(),
  email           text unique
                  check (email is null or (email = lower(email) and length(email) between 3 and 254 and email like '%_@_%')),
  name            text check (name is null or length(name) between 1 and 100),
  artist          text check (artist is null or length(artist) between 1 and 100),
  instagram       text check (instagram is null or length(instagram) between 1 and 60),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  last_inquiry_at timestamptz,
  erased_at       timestamptz,
  constraint client_has_email check (erased_at is not null or email is not null)
);

comment on table public.clients is
  'Clients of the studio, one per e-mail address (lower case). Personal data: staff only, through the server API.';

create table public.inquiries (
  id              uuid primary key default gen_random_uuid(),
  reference       text not null unique check (reference ~ '^INQ-[0-9A-F]{8}$'),
  submission_id   uuid not null unique,
  client_id       uuid not null references public.clients(id),
  name            text check (name is null or length(name) between 2 and 100),
  email           text check (email is null or length(email) between 3 and 254),
  artist          text check (artist is null or length(artist) between 1 and 100),
  instagram       text check (instagram is null or length(instagram) between 1 and 60),
  service         text not null check (service in ('recording', 'content', 'rental', 'mixing', 'mastering', 'mixmaster',
                                                   'records', 'producer', 'live', 'clothing', 'press', 'other')),
  description     text check (description is null or length(description) between 10 and 4000),
  tracks          int  check (tracks is null or tracks between 1 and 100),
  deadline        date,
  links           text[] not null default '{}' check (cardinality(links) <= 5),
  budget          text check (budget is null or budget in ('under_250', '250_500', '500_1000', '1000_2500', 'over_2500', 'not_sure')),
  notes           text check (notes is null or length(notes) <= 2000),
  status          text not null default 'pending' check (status in ('pending', 'contacted', 'approved', 'rejected')),
  content_hash    text not null check (length(content_hash) between 16 and 128),
  ip_hash         text,
  consent_at      timestamptz not null,
  privacy_version text not null check (length(privacy_version) between 1 and 40),
  page            text check (page is null or length(page) <= 120),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  contacted_at    timestamptz,
  decided_at      timestamptz,
  decided_by      text,
  erased_at       timestamptz,
  constraint inquiry_personal_data check (erased_at is not null or (name is not null and email is not null and description is not null))
);

create index inquiries_client_idx on public.inquiries (client_id, created_at desc);
create index inquiries_status_idx on public.inquiries (status, created_at desc);
create index inquiries_ip_idx     on public.inquiries (ip_hash, created_at) where ip_hash is not null;

comment on table public.inquiries is
  'Project inquiries from the website (Contact, Records). Saved before any e-mail is sent. Never blocks availability.';

create table public.inquiry_emails (
  inquiry_id          uuid not null references public.inquiries(id),
  kind                text not null check (kind in ('client_confirmation', 'internal_notification')),
  status              text not null default 'pending' check (status in ('pending', 'sending', 'accepted', 'failed', 'abandoned')),
  attempts            int  not null default 0 check (attempts >= 0),
  claimed_at          timestamptz,
  accepted_at         timestamptz,
  provider_message_id text check (provider_message_id is null or length(provider_message_id) <= 200),
  last_error          text check (last_error is null or length(last_error) <= 300),
  updated_at          timestamptz not null default now(),
  primary key (inquiry_id, kind)
);

comment on table public.inquiry_emails is
  'Delivery record of the inquiry e-mails. accepted = accepted by the e-mail provider, not proof of inbox delivery.';

create table public.client_notes (
  id         bigint generated always as identity primary key,
  client_id  uuid not null references public.clients(id),
  inquiry_id uuid references public.inquiries(id),
  body       text not null check (length(body) between 1 and 2000),
  actor      text not null check (length(actor) between 1 and 80),
  created_at timestamptz not null default now()
);

create index client_notes_client_idx on public.client_notes (client_id, created_at desc);

comment on table public.client_notes is
  'Private staff notes. Never included in any e-mail or public answer.';

alter table public.admin_audit_log drop constraint admin_audit_log_action_check;
alter table public.admin_audit_log add constraint admin_audit_log_action_check
  check (action in ('create', 'update', 'cancel', 'contacted', 'confirm', 'decline', 'approve', 'reject', 'note', 'erase'));
alter table public.admin_audit_log drop constraint admin_audit_log_entity_check;
alter table public.admin_audit_log add constraint admin_audit_log_entity_check
  check (entity in ('booking', 'blackout', 'request', 'inquiry', 'client'));

-- ---------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------

create or replace function public.inquiry_emails_json(p_inquiry uuid) returns jsonb
language sql stable set search_path = public as $$
  select coalesce(jsonb_object_agg(e.kind, jsonb_strip_nulls(jsonb_build_object(
           'status', e.status, 'attempts', e.attempts,
           'acceptedAt', public.agenda_local(e.accepted_at),
           'providerMessageId', e.provider_message_id, 'lastError', e.last_error))), '{}'::jsonb)
    from public.inquiry_emails e where e.inquiry_id = p_inquiry;
$$;

create or replace function public.inquiry_json(i public.inquiries) returns jsonb
language sql stable set search_path = public as $$
  select jsonb_build_object(
    'id', i.id, 'reference', i.reference, 'clientId', i.client_id, 'status', i.status,
    'name', i.name, 'email', i.email, 'artist', i.artist, 'instagram', i.instagram,
    'service', i.service, 'description', i.description, 'tracks', i.tracks,
    'deadline', i.deadline, 'links', to_jsonb(i.links), 'budget', i.budget, 'notes', i.notes,
    'page', i.page, 'privacyVersion', i.privacy_version,
    'consentAt', public.agenda_local(i.consent_at),
    'createdAt', public.agenda_local(i.created_at),
    'contactedAt', public.agenda_local(i.contacted_at),
    'decidedAt', public.agenda_local(i.decided_at), 'decidedBy', i.decided_by,
    'erased', i.erased_at is not null,
    'emails', public.inquiry_emails_json(i.id));
$$;

-- Answer of inquiry_create (no personal data: the API already has it).
create or replace function public.inquiry_created_json(i public.inquiries, p_created boolean, p_reason text) returns jsonb
language sql stable set search_path = public as $$
  select jsonb_strip_nulls(jsonb_build_object(
    'id', i.id, 'reference', i.reference, 'created', p_created, 'duplicate', not p_created,
    'reason', p_reason, 'createdAt', public.agenda_local(i.created_at),
    'emails', public.inquiry_emails_json(i.id)));
$$;

-- ---------------------------------------------------------------------
-- Public inquiry (called by the server API only)
-- ---------------------------------------------------------------------

create or replace function public.inquiry_create(
  p_submission uuid, p_name text, p_email text, p_artist text, p_instagram text, p_service text,
  p_description text, p_tracks int, p_deadline date, p_links text[], p_budget text, p_notes text,
  p_consent boolean, p_privacy_version text, p_content_hash text, p_ip_hash text, p_page text
)
returns jsonb
language plpgsql volatile set search_path = public as $$
declare
  v_email  text := lower(btrim(coalesce(p_email, '')));
  v_client public.clients;
  v_inq    public.inquiries;
  v_ref    text;
begin
  if p_submission is null or p_content_hash is null then
    raise exception 'INQUIRY_INVALID' using errcode = 'P0001';
  end if;

  -- 1. The same submission (double click, retry after a lost answer).
  select * into v_inq from public.inquiries where submission_id = p_submission;
  if found then
    return public.inquiry_created_json(v_inq, false, 'submission');
  end if;

  if coalesce(p_consent, false) is not true then
    raise exception 'INQUIRY_CONSENT_REQUIRED' using errcode = 'P0001';
  end if;
  if v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' or length(v_email) > 254 then
    raise exception 'INQUIRY_INVALID' using errcode = 'P0001';
  end if;

  -- 2. The same text from the same address within 24 hours.
  select i.* into v_inq
    from public.inquiries i join public.clients c on c.id = i.client_id
   where c.email = v_email and i.content_hash = p_content_hash
     and i.created_at > now() - interval '24 hours'
   order by i.created_at desc limit 1;
  if found then
    return public.inquiry_created_json(v_inq, false, 'content');
  end if;

  -- 3. Limits shared by every server instance.
  if p_ip_hash is not null and (select count(*) from public.inquiries
                                 where ip_hash = p_ip_hash and created_at > now() - interval '1 hour') >= 5 then
    raise exception 'INQUIRY_RATE_LIMITED' using errcode = 'P0001';
  end if;
  if (select count(*) from public.inquiries i join public.clients c on c.id = i.client_id
       where c.email = v_email and i.created_at > now() - interval '1 hour') >= 3 then
    raise exception 'INQUIRY_RATE_LIMITED' using errcode = 'P0001';
  end if;
  if (select count(*) from public.inquiries where created_at > now() - interval '1 hour') >= 200 then
    raise exception 'INQUIRY_RATE_LIMITED' using errcode = 'P0001';
  end if;

  -- 4. One client per address; empty fields never overwrite known ones.
  insert into public.clients as c (email, name, artist, instagram, last_inquiry_at)
  values (v_email, nullif(btrim(p_name), ''), nullif(btrim(p_artist), ''), nullif(btrim(p_instagram), ''), now())
  on conflict (email) do update
     set name            = coalesce(excluded.name, c.name),
         artist          = coalesce(excluded.artist, c.artist),
         instagram       = coalesce(excluded.instagram, c.instagram),
         last_inquiry_at = now(),
         updated_at      = now()
  returning * into v_client;

  loop
    v_ref := 'INQ-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8));
    exit when not exists (select 1 from public.inquiries where reference = v_ref);
  end loop;

  begin
    insert into public.inquiries (reference, submission_id, client_id, name, email, artist, instagram, service,
                                  description, tracks, deadline, links, budget, notes, content_hash, ip_hash,
                                  consent_at, privacy_version, page)
    values (v_ref, p_submission, v_client.id, btrim(p_name), v_email, nullif(btrim(p_artist), ''),
            nullif(btrim(p_instagram), ''), p_service, btrim(p_description), p_tracks, p_deadline,
            coalesce(p_links, '{}'), p_budget, nullif(btrim(p_notes), ''), p_content_hash, p_ip_hash,
            now(), p_privacy_version, p_page)
    returning * into v_inq;
  exception
    when unique_violation then
      -- The same submission saved at the same moment by another request.
      select * into v_inq from public.inquiries where submission_id = p_submission;
      if found then
        return public.inquiry_created_json(v_inq, false, 'submission');
      end if;
      raise;
    when check_violation or not_null_violation then
      raise exception 'INQUIRY_INVALID' using errcode = 'P0001';
  end;

  insert into public.inquiry_emails (inquiry_id, kind)
  values (v_inq.id, 'client_confirmation'), (v_inq.id, 'internal_notification');

  return public.inquiry_created_json(v_inq, true, null);
end $$;

-- Claims one e-mail of an inquiry for sending. Only one server request can
-- hold it; a claim left 'sending' for p_stale_seconds (crash) can be taken
-- again. p_force (staff retry) also takes an abandoned e-mail.
create or replace function public.inquiry_email_claim(
  p_inquiry uuid, p_kind text, p_force boolean default false, p_stale_seconds int default 120
)
returns boolean
language plpgsql volatile set search_path = public as $$
begin
  update public.inquiry_emails e
     set status = 'sending', attempts = e.attempts + 1, claimed_at = now(), last_error = null, updated_at = now()
    from public.inquiries i
   where e.inquiry_id = p_inquiry and e.kind = p_kind and i.id = e.inquiry_id and i.erased_at is null
     and (e.status in ('pending', 'failed')
          or (e.status = 'abandoned' and coalesce(p_force, false))
          or (e.status = 'sending' and e.claimed_at < now() - make_interval(secs => p_stale_seconds)));
  return found;
end $$;

-- p_outcome: accepted (by the provider) | failed (may be retried) | abandoned (permanent error)
create or replace function public.inquiry_email_complete(
  p_inquiry uuid, p_kind text, p_outcome text, p_provider_message_id text, p_error text
)
returns boolean
language plpgsql volatile set search_path = public as $$
begin
  if p_outcome not in ('accepted', 'failed', 'abandoned') then
    raise exception 'INVALID_OUTCOME' using errcode = 'P0001';
  end if;
  update public.inquiry_emails
     set status              = p_outcome,
         accepted_at         = case when p_outcome = 'accepted' then now() else accepted_at end,
         provider_message_id = coalesce(left(p_provider_message_id, 200), provider_message_id),
         last_error          = left(p_error, 300),
         updated_at          = now()
   where inquiry_id = p_inquiry and kind = p_kind and status = 'sending';
  return found;
end $$;

-- ---------------------------------------------------------------------
-- Staff (called by the server API after the staff session is checked)
-- ---------------------------------------------------------------------

create or replace function public.inquiry_admin_list(p_status text, p_search text, p_limit int)
returns jsonb
language sql stable set search_path = public as $$
  with filtered as (
    select i.* from public.inquiries i
     where (p_status is null or i.status = p_status)
       and (nullif(btrim(p_search), '') is null
            or i.reference ilike '%' || btrim(p_search) || '%'
            or i.name      ilike '%' || btrim(p_search) || '%'
            or i.email     ilike '%' || btrim(p_search) || '%'
            or i.artist    ilike '%' || btrim(p_search) || '%'
            or i.instagram ilike '%' || btrim(p_search) || '%')
     order by i.created_at desc
     limit least(greatest(coalesce(p_limit, 100), 1), 500)
  )
  select jsonb_build_object(
    'items', coalesce((select jsonb_agg(jsonb_build_object(
               'id', f.id, 'reference', f.reference, 'clientId', f.client_id, 'status', f.status,
               'name', f.name, 'email', f.email, 'artist', f.artist, 'service', f.service,
               'deadline', f.deadline, 'budget', f.budget, 'erased', f.erased_at is not null,
               'createdAt', public.agenda_local(f.created_at),
               'emails', public.inquiry_emails_json(f.id)) order by f.created_at desc) from filtered f), '[]'::jsonb),
    'counts', (select jsonb_build_object(
                 'pending',   count(*) filter (where status = 'pending'),
                 'contacted', count(*) filter (where status = 'contacted'),
                 'approved',  count(*) filter (where status = 'approved'),
                 'rejected',  count(*) filter (where status = 'rejected'),
                 'all',       count(*))
                 from public.inquiries),
    'emailProblems', (select count(distinct e.inquiry_id) from public.inquiry_emails e
                       where e.status in ('failed', 'abandoned')
                          or (e.status in ('pending', 'sending') and e.updated_at < now() - interval '10 minutes')));
$$;

create or replace function public.inquiry_get(p_id uuid) returns jsonb
language sql stable set search_path = public as $$
  select public.inquiry_json(i) || jsonb_build_object(
           'client', (select jsonb_build_object('id', c.id, 'email', c.email, 'name', c.name, 'artist', c.artist,
                               'instagram', c.instagram,
                               'inquiries', (select count(*) from public.inquiries x where x.client_id = c.id))
                        from public.clients c where c.id = i.client_id),
           'staffNotes', coalesce((select jsonb_agg(jsonb_build_object('id', n.id, 'body', n.body, 'actor', n.actor,
                                'at', public.agenda_local(n.created_at)) order by n.created_at desc)
                                from public.client_notes n where n.inquiry_id = i.id), '[]'::jsonb))
    from public.inquiries i where i.id = p_id;
$$;

create or replace function public.client_add_note(p_client uuid, p_inquiry uuid, p_body text, p_actor text)
returns jsonb
language plpgsql volatile set search_path = public as $$
declare
  v_client uuid := p_client;
  v_ref    text;
  v_note   public.client_notes;
  v_actor  text := left(nullif(btrim(p_actor), ''), 80);
begin
  if v_actor is null then raise exception 'ADMIN_ACTOR_REQUIRED' using errcode = 'P0001'; end if;
  if p_inquiry is not null then
    select client_id, reference into v_client, v_ref from public.inquiries where id = p_inquiry;
    if not found or (p_client is not null and p_client <> v_client) then
      raise exception 'INQUIRY_NOT_FOUND' using errcode = 'P0001';
    end if;
  end if;
  if v_client is null or not exists (select 1 from public.clients where id = v_client and erased_at is null) then
    raise exception 'CLIENT_NOT_FOUND' using errcode = 'P0001';
  end if;
  if length(btrim(coalesce(p_body, ''))) not between 1 and 2000 then
    raise exception 'NOTE_INVALID' using errcode = 'P0001';
  end if;
  insert into public.client_notes (client_id, inquiry_id, body, actor)
  values (v_client, p_inquiry, btrim(p_body), v_actor)
  returning * into v_note;
  insert into public.admin_audit_log (actor, action, entity, entity_id, summary)
  values (v_actor, 'note', 'client', v_client, jsonb_strip_nulls(jsonb_build_object('inquiry', v_ref)));
  return jsonb_build_object('id', v_note.id, 'body', v_note.body, 'actor', v_note.actor,
                            'at', public.agenda_local(v_note.created_at), 'inquiryId', v_note.inquiry_id);
end $$;

-- pending -> contacted | approved | rejected; contacted -> approved | rejected.
-- approved and rejected are final. Approving an inquiry books nothing: a
-- session is booked separately (agenda), with the server-side checks.
create or replace function public.inquiry_set_status(p_id uuid, p_status text, p_note text, p_actor text)
returns jsonb
language plpgsql volatile set search_path = public as $$
declare
  v_inq   public.inquiries;
  v_from  text;
  v_actor text := left(nullif(btrim(p_actor), ''), 80);
begin
  if v_actor is null then raise exception 'ADMIN_ACTOR_REQUIRED' using errcode = 'P0001'; end if;
  if p_status not in ('contacted', 'approved', 'rejected') then
    raise exception 'INQUIRY_STATUS_INVALID' using errcode = 'P0001';
  end if;
  select * into v_inq from public.inquiries where id = p_id for update;
  if not found or v_inq.erased_at is not null then
    raise exception 'INQUIRY_NOT_FOUND' using errcode = 'P0001';
  end if;
  v_from := v_inq.status;
  if v_from in ('approved', 'rejected') then
    raise exception 'INQUIRY_ALREADY_DECIDED' using errcode = 'P0001';
  end if;
  if v_from = p_status then
    raise exception 'INQUIRY_STATUS_UNCHANGED' using errcode = 'P0001';
  end if;

  update public.inquiries
     set status       = p_status,
         contacted_at = case when p_status = 'contacted' then now() else contacted_at end,
         decided_at   = case when p_status in ('approved', 'rejected') then now() else decided_at end,
         decided_by   = case when p_status in ('approved', 'rejected') then v_actor else decided_by end,
         updated_at   = now()
   where id = p_id
  returning * into v_inq;

  if nullif(btrim(p_note), '') is not null then
    perform public.client_add_note(v_inq.client_id, v_inq.id, p_note, v_actor);
  end if;

  insert into public.admin_audit_log (actor, action, entity, entity_id, summary)
  values (v_actor,
          case p_status when 'contacted' then 'contacted' when 'approved' then 'approve' else 'reject' end,
          'inquiry', v_inq.id, jsonb_build_object('reference', v_inq.reference, 'from', v_from, 'to', p_status));
  return public.inquiry_get(v_inq.id);
end $$;

create or replace function public.client_admin_list(p_search text, p_limit int) returns jsonb
language sql stable set search_path = public as $$
  select coalesce(jsonb_agg(x.j order by x.last_at desc nulls last), '[]'::jsonb)
    from (
      select c.coalesce_last as last_at, jsonb_build_object(
               'id', c.id, 'email', c.email, 'name', c.name, 'artist', c.artist, 'instagram', c.instagram,
               'erased', c.erased_at is not null,
               'createdAt', public.agenda_local(c.created_at),
               'lastInquiryAt', public.agenda_local(c.last_inquiry_at),
               'inquiries', (select count(*) from public.inquiries i where i.client_id = c.id),
               'open', (select count(*) from public.inquiries i where i.client_id = c.id and i.status in ('pending', 'contacted')),
               'bookings', (select count(*) from public.bookings b
                             where c.email is not null and lower(b.customer_email) = c.email
                               and b.status in ('confirmed', 'needs_review')),
               'notes', (select count(*) from public.client_notes n where n.client_id = c.id)) as j
        from (select cl.*, coalesce(cl.last_inquiry_at, cl.created_at) as coalesce_last from public.clients cl) c
       where nullif(btrim(p_search), '') is null
          or c.email     ilike '%' || btrim(p_search) || '%'
          or c.name      ilike '%' || btrim(p_search) || '%'
          or c.artist    ilike '%' || btrim(p_search) || '%'
          or c.instagram ilike '%' || btrim(p_search) || '%'
       order by c.coalesce_last desc
       limit least(greatest(coalesce(p_limit, 100), 1), 500)
    ) x;
$$;

-- Profile, inquiry history, bookings and Mixing & Mastering orders made
-- with the same e-mail address, and the private notes.
create or replace function public.client_get(p_id uuid) returns jsonb
language sql stable set search_path = public as $$
  select jsonb_build_object(
    'id', c.id, 'email', c.email, 'name', c.name, 'artist', c.artist, 'instagram', c.instagram,
    'erased', c.erased_at is not null,
    'createdAt', public.agenda_local(c.created_at),
    'lastInquiryAt', public.agenda_local(c.last_inquiry_at),
    'inquiries', coalesce((select jsonb_agg(jsonb_build_object(
                    'id', i.id, 'reference', i.reference, 'status', i.status, 'service', i.service,
                    'createdAt', public.agenda_local(i.created_at), 'deadline', i.deadline,
                    'emails', public.inquiry_emails_json(i.id)) order by i.created_at desc)
                    from public.inquiries i where i.client_id = c.id), '[]'::jsonb),
    'bookings', coalesce((select jsonb_agg(jsonb_build_object(
                    'id', b.id, 'reference', b.reference, 'status', b.status, 'package', b.package_id,
                    'kind', b.admin_kind, 'start', public.agenda_local(b.starts_at),
                    'end', public.agenda_local(b.ends_at)) order by b.starts_at desc)
                    from public.bookings b where c.email is not null and lower(b.customer_email) = c.email), '[]'::jsonb),
    'projects', coalesce((select jsonb_agg(jsonb_build_object(
                    'id', o.id, 'reference', o.reference, 'service', o.service_name, 'status', o.status,
                    'production', o.production_status,
                    'createdAt', public.agenda_local(o.created_at)) order by o.created_at desc)
                    from public.mix_orders o where c.email is not null and lower(o.customer_email) = c.email), '[]'::jsonb),
    'notes', coalesce((select jsonb_agg(jsonb_build_object(
                    'id', n.id, 'body', n.body, 'actor', n.actor, 'at', public.agenda_local(n.created_at),
                    'inquiryId', n.inquiry_id,
                    'inquiry', (select i.reference from public.inquiries i where i.id = n.inquiry_id)) order by n.created_at desc)
                    from public.client_notes n where n.client_id = c.id), '[]'::jsonb))
    from public.clients c where c.id = p_id;
$$;

create or replace function public.client_update(p_id uuid, p_name text, p_artist text, p_instagram text, p_actor text)
returns jsonb
language plpgsql volatile set search_path = public as $$
declare
  v_actor text := left(nullif(btrim(p_actor), ''), 80);
begin
  if v_actor is null then raise exception 'ADMIN_ACTOR_REQUIRED' using errcode = 'P0001'; end if;
  begin
    update public.clients
       set name = nullif(btrim(p_name), ''), artist = nullif(btrim(p_artist), ''),
           instagram = nullif(btrim(p_instagram), ''), updated_at = now()
     where id = p_id and erased_at is null;
  exception when check_violation then
    raise exception 'CLIENT_INVALID' using errcode = 'P0001';
  end;
  if not found then raise exception 'CLIENT_NOT_FOUND' using errcode = 'P0001'; end if;
  insert into public.admin_audit_log (actor, action, entity, entity_id, summary)
  values (v_actor, 'update', 'client', p_id, '{}'::jsonb);
  return public.client_get(p_id);
end $$;

-- Right to erasure: removes the personal data of a client and of every
-- inquiry and note attached to it. Keeps the references, services, dates
-- and statuses (no personal data) so the history stays consistent.
create or replace function public.client_erase(p_id uuid, p_actor text) returns jsonb
language plpgsql volatile set search_path = public as $$
declare
  v_actor text := left(nullif(btrim(p_actor), ''), 80);
  v_count int;
begin
  if v_actor is null then raise exception 'ADMIN_ACTOR_REQUIRED' using errcode = 'P0001'; end if;
  perform 1 from public.clients where id = p_id and erased_at is null for update;
  if not found then raise exception 'CLIENT_NOT_FOUND' using errcode = 'P0001'; end if;
  delete from public.client_notes where client_id = p_id;
  update public.inquiries
     set name = null, email = null, artist = null, instagram = null, description = null, links = '{}',
         notes = null, ip_hash = null, page = null, erased_at = now(), updated_at = now()
   where client_id = p_id;
  get diagnostics v_count = row_count;
  update public.inquiry_emails e
     set status = 'abandoned', last_error = 'personal data erased', updated_at = now()
    from public.inquiries i
   where i.id = e.inquiry_id and i.client_id = p_id and e.status in ('pending', 'failed', 'sending');
  update public.clients
     set email = null, name = null, artist = null, instagram = null, erased_at = now(), updated_at = now()
   where id = p_id;
  insert into public.admin_audit_log (actor, action, entity, entity_id, summary)
  values (v_actor, 'erase', 'client', p_id, jsonb_build_object('inquiries', v_count));
  return jsonb_build_object('id', p_id, 'erased', true, 'inquiries', v_count);
end $$;

-- ---------------------------------------------------------------------
-- Security
-- ---------------------------------------------------------------------

alter table public.clients        enable row level security;
alter table public.inquiries      enable row level security;
alter table public.inquiry_emails enable row level security;
alter table public.client_notes   enable row level security;

create or replace function pg_temp.mrkll_m14_privileges() returns void language plpgsql as $$
declare
  r text;
  t text;
  f text;
begin
  foreach t in array array['public.clients', 'public.inquiries', 'public.inquiry_emails', 'public.client_notes'] loop
    execute format('revoke all on table %s from public', t);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then
        execute format('revoke all on table %s from %I', t, r);
      end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then
      execute format('grant select, insert, update, delete on table %s to service_role', t);
      execute format('revoke truncate on table %s from service_role', t);
    end if;
  end loop;

  foreach f in array array[
    'public.inquiry_emails_json(uuid)',
    'public.inquiry_json(public.inquiries)',
    'public.inquiry_created_json(public.inquiries, boolean, text)',
    'public.inquiry_create(uuid, text, text, text, text, text, text, int, date, text[], text, text, boolean, text, text, text, text)',
    'public.inquiry_email_claim(uuid, text, boolean, int)',
    'public.inquiry_email_complete(uuid, text, text, text, text)',
    'public.inquiry_admin_list(text, text, int)',
    'public.inquiry_get(uuid)',
    'public.client_add_note(uuid, uuid, text, text)',
    'public.inquiry_set_status(uuid, text, text, text)',
    'public.client_admin_list(text, int)',
    'public.client_get(uuid)',
    'public.client_update(uuid, text, text, text, text)',
    'public.client_erase(uuid, text)'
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
select pg_temp.mrkll_m14_privileges();

commit;

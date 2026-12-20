-- =====================================================================
-- MRKLL — project inquiries, clients and notes (migration 14)
-- Saving, idempotency (submission and content), limits, one client per
-- address, e-mail delivery record (claim / complete / retry), staff
-- statuses and notes with audit, client history, erasure, availability
-- untouched, privileges and RLS.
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
    get stacked diagnostics msg = message_text;
  end;
  if msg is null then raise exception 'FAIL: % (no error raised)', label; end if;
  if position(expected in msg) = 0 then
    raise exception 'FAIL: % (expected "%", got "%")', label, expected, msg;
  end if;
  raise notice 'ok - %', label;
end $$;

create function pg_temp.inq(p_sub uuid, p_email text, p_hash text, p_ip text default 'ip-a', p_desc text default 'A five track EP, recorded and mixed.')
returns jsonb language sql as $$
  select inquiry_create(p_sub, 'Ana Test', p_email, 'Ana Band', '@ana', 'mixing', p_desc, 5, date '2027-03-01',
                        array['https://example.com/demo'], '500_1000', 'Evenings only', true, '2026-12', p_hash, p_ip, '/contact.html');
$$;

create temp table avail_before as
  select day, status, slots from get_availability('starter', (now() at time zone 'Europe/Madrid')::date + 3, (now() at time zone 'Europe/Madrid')::date + 20);

set client_min_messages = notice;

-- ---------------- saving and idempotency ----------------
create temp table r (name text primary key, j jsonb);
insert into r values ('a', pg_temp.inq('00000000-0000-4000-8000-000000000001', 'Ana@Example.com ', 'hash-aaaaaaaaaaaaaaaa'));
select pg_temp.ok((select (j->>'created')::boolean and j->>'reference' ~ '^INQ-[0-9A-F]{8}$' from r where name = 'a'), 'inquiry saved with a reference');
select pg_temp.ok((select count(*) = 1 from clients where email = 'ana@example.com'), 'client created with the lower-case address');
select pg_temp.ok((select status = 'pending' and consent_at is not null and privacy_version = '2026-12' from inquiries), 'pending, consent time and notice version stored');
select pg_temp.ok((select count(*) = 2 and bool_and(status = 'pending' and attempts = 0) from inquiry_emails), 'two e-mails recorded as pending before any send');

insert into r values ('a2', pg_temp.inq('00000000-0000-4000-8000-000000000001', 'ana@example.com', 'hash-other-content-1'));
select pg_temp.ok((select j->>'reference' = (select j->>'reference' from r where name = 'a') and (j->>'duplicate')::boolean
                     and j->>'reason' = 'submission' from r where name = 'a2'), 'same submission id: the same inquiry, nothing new');
insert into r values ('a3', pg_temp.inq('00000000-0000-4000-8000-000000000002', 'ANA@example.com', 'hash-aaaaaaaaaaaaaaaa'));
select pg_temp.ok((select (j->>'duplicate')::boolean and j->>'reason' = 'content' from r where name = 'a3'), 'same text from the same address within 24 hours: duplicate');
select pg_temp.ok((select count(*) = 1 from inquiries), 'still one inquiry');

insert into r values ('b', pg_temp.inq('00000000-0000-4000-8000-000000000003', 'ana@example.com', 'hash-bbbbbbbbbbbbbbbb', 'ip-a', 'A second project: an album.'));
select pg_temp.ok((select count(*) = 2 from inquiries) and (select count(*) = 1 from clients), 'a second inquiry from the same address joins the same client');

-- ---------------- validation and limits ----------------
select pg_temp.fails($$select inquiry_create('00000000-0000-4000-8000-000000000010', 'Bo', 'bo@example.com', null, null, 'mixing',
  'Long enough text here.', null, null, null, null, null, false, '2026-12', 'hash-consent-0000000', null, null)$$, 'INQUIRY_CONSENT_REQUIRED', 'consent is required');
select pg_temp.fails($$select inquiry_create('00000000-0000-4000-8000-000000000011', 'Bo', 'not-an-address', null, null, 'mixing',
  'Long enough text here.', null, null, null, null, null, true, '2026-12', 'hash-bad-email-00000', null, null)$$, 'INQUIRY_INVALID', 'invalid address refused');
select pg_temp.fails($$select inquiry_create('00000000-0000-4000-8000-000000000012', 'Bo', 'bo@example.com', null, null, 'tattoos',
  'Long enough text here.', null, null, null, null, null, true, '2026-12', 'hash-bad-service-000', null, null)$$, 'INQUIRY_INVALID', 'unknown service refused');
select pg_temp.fails($$select inquiry_create('00000000-0000-4000-8000-000000000013', 'Bo', 'bo@example.com', null, null, 'mixing',
  'short', null, null, null, null, null, true, '2026-12', 'hash-short-text-0000', null, null)$$, 'INQUIRY_INVALID', 'too short a description refused');
select pg_temp.fails($$select inquiry_create('00000000-0000-4000-8000-000000000014', 'Bo', 'bo@example.com', null, null, 'mixing',
  'Long enough text here.', 500, null, null, null, null, true, '2026-12', 'hash-tracks-00000000', null, null)$$, 'INQUIRY_INVALID', 'track count out of range refused');
select pg_temp.ok((select count(*) = 1 from clients), 'refused inquiries leave no client behind');

insert into r values ('c', pg_temp.inq('00000000-0000-4000-8000-000000000004', 'ana@example.com', 'hash-cccccccccccccccc', 'ip-b', 'Third project text here.'));
select pg_temp.fails($$select pg_temp.inq('00000000-0000-4000-8000-000000000005', 'ana@example.com', 'hash-dddddddddddddddd', 'ip-c', 'Fourth project text here.')$$,
  'INQUIRY_RATE_LIMITED', 'at most 3 per hour from one address');
select pg_temp.ok((select count(*) = 3 from inquiries), 'the refused one is not saved');
select pg_temp.fails($$select inquiry_create(('00000000-0000-4000-8000-0000000001' || lpad(g::text, 2, '0'))::uuid, 'Bo', 'bo' || g || '@example.com', null, null, 'other',
  'Long enough text here.', null, null, null, null, null, true, '2026-12', 'hash-ip-limit-' || lpad(g::text, 6, '0'), 'ip-z', null) from generate_series(1, 6) g$$,
  'INQUIRY_RATE_LIMITED', 'at most 5 per hour from one IP hash');

-- ---------------- availability untouched ----------------
select pg_temp.ok((select count(*) = 0 from (
    select * from avail_before
    except
    select day, status, slots from get_availability('starter', (now() at time zone 'Europe/Madrid')::date + 3, (now() at time zone 'Europe/Madrid')::date + 20)) x),
  'inquiries never change availability');
select pg_temp.ok((select count(*) = 0 from bookings where customer_email = 'ana@example.com'), 'no booking made by an inquiry');

-- ---------------- e-mail delivery record ----------------
create function pg_temp.iid(p text) returns uuid language sql as $$ select (j->>'id')::uuid from r where name = p; $$;
select pg_temp.ok(inquiry_email_claim(pg_temp.iid('a'), 'client_confirmation'), 'first claim succeeds');
select pg_temp.ok(not inquiry_email_claim(pg_temp.iid('a'), 'client_confirmation'), 'a second claim while sending is refused (no duplicate send)');
select pg_temp.ok(inquiry_email_complete(pg_temp.iid('a'), 'client_confirmation', 'accepted', 'msg-1@brevo', null), 'completed as accepted');
select pg_temp.ok(not inquiry_email_claim(pg_temp.iid('a'), 'client_confirmation'), 'an accepted e-mail is never claimed again');
select pg_temp.ok((select status = 'accepted' and accepted_at is not null and provider_message_id = 'msg-1@brevo' and attempts = 1
                     from inquiry_emails where inquiry_id = pg_temp.iid('a') and kind = 'client_confirmation'), 'provider id and time recorded');
select pg_temp.ok(not inquiry_email_complete(pg_temp.iid('a'), 'client_confirmation', 'failed', null, 'late'), 'completing twice is refused');
select pg_temp.fails($$select inquiry_email_complete(pg_temp.iid('a'), 'client_confirmation', 'sent', null, null)$$, 'INVALID_OUTCOME', 'only accepted / failed / abandoned');

select pg_temp.ok(inquiry_email_claim(pg_temp.iid('a'), 'internal_notification'), 'internal notification claimed');
select pg_temp.ok(inquiry_email_complete(pg_temp.iid('a'), 'internal_notification', 'failed', null, 'brevo_unavailable'), 'failure recorded');
select pg_temp.ok((select (inquiry_admin_list(null, null, 50)->>'emailProblems')::int = 1), 'the failure is visible to staff');
select pg_temp.ok(inquiry_email_claim(pg_temp.iid('a'), 'internal_notification'), 'a failed e-mail can be retried');
select pg_temp.ok(inquiry_email_complete(pg_temp.iid('a'), 'internal_notification', 'abandoned', null, 'brevo_sender_not_valid'), 'permanent error recorded');
select pg_temp.ok(not inquiry_email_claim(pg_temp.iid('a'), 'internal_notification'), 'an abandoned e-mail is not retried automatically');
select pg_temp.ok(inquiry_email_claim(pg_temp.iid('a'), 'internal_notification', true), 'staff can force a retry');
select pg_temp.ok((select attempts = 3 and last_error is null from inquiry_emails where inquiry_id = pg_temp.iid('a') and kind = 'internal_notification'), 'attempts counted');
update inquiry_emails set claimed_at = now() - interval '10 minutes' where inquiry_id = pg_temp.iid('a') and kind = 'internal_notification';
select pg_temp.ok(inquiry_email_claim(pg_temp.iid('a'), 'internal_notification'), 'a stale claim (crashed send) can be taken again');

-- ---------------- staff: statuses, notes, audit ----------------
select pg_temp.fails($$select inquiry_set_status(pg_temp.iid('a'), 'contacted', null, '')$$, 'ADMIN_ACTOR_REQUIRED', 'an actor is required');
select pg_temp.fails($$select inquiry_set_status(pg_temp.iid('a'), 'pending', null, 'Carlo')$$, 'INQUIRY_STATUS_INVALID', 'pending cannot be set by hand');
select pg_temp.ok((select inquiry_set_status(pg_temp.iid('a'), 'contacted', 'Called, wants March.', 'carlo@example.org')->>'status' = 'contacted'), 'marked contacted');
select pg_temp.ok((select contacted_at is not null from inquiries where id = pg_temp.iid('a')), 'contact time stored');
select pg_temp.fails($$select inquiry_set_status(pg_temp.iid('a'), 'contacted', null, 'Carlo')$$, 'INQUIRY_STATUS_UNCHANGED', 'no repeated status');
select pg_temp.ok((select inquiry_set_status(pg_temp.iid('a'), 'approved', null, 'carlo@example.org')->>'decidedBy' = 'carlo@example.org'), 'approved, by whom');
select pg_temp.fails($$select inquiry_set_status(pg_temp.iid('a'), 'rejected', null, 'Carlo')$$, 'INQUIRY_ALREADY_DECIDED', 'a decision is final');
select pg_temp.ok((select inquiry_set_status(pg_temp.iid('b'), 'rejected', null, 'carlo@example.org')->>'status' = 'rejected'), 'pending can be rejected directly');
select pg_temp.ok((select count(*) = 0 from bookings where customer_email = 'ana@example.com'), 'approving books nothing');

select pg_temp.ok((select jsonb_array_length(inquiry_get(pg_temp.iid('a'))->'staffNotes') = 1
                     and (select inquiry_get(pg_temp.iid('a'))->>'notes') is not distinct from (select notes from inquiries where id = pg_temp.iid('a'))),
                  'the note is attached to the inquiry; the client''s own notes are kept apart');
select pg_temp.ok((select (client_add_note((select id from clients where email = 'ana@example.com'), null, 'Prefers e-mail.', 'carlo@example.org')->>'id') is not null), 'client note added');
select pg_temp.fails($$select client_add_note(gen_random_uuid(), null, 'x', 'Carlo')$$, 'CLIENT_NOT_FOUND', 'unknown client');
select pg_temp.fails($$select client_add_note(null, pg_temp.iid('a'), '   ', 'Carlo')$$, 'NOTE_INVALID', 'empty note refused');
select pg_temp.ok((select count(*) = 3 from admin_audit_log where entity = 'inquiry') and (select count(*) = 2 from admin_audit_log where entity = 'client' and action = 'note'),
  'every status change and note is in the audit log');
select pg_temp.ok((select bool_and(not (summary::text ilike '%ana@example.com%') and not (summary::text ilike '%Prefers%')) from admin_audit_log),
  'no e-mail address or note text in the audit log');

-- ---------------- lists, search, client history ----------------
select pg_temp.ok((select (l->'counts'->>'pending')::int = 1 and (l->'counts'->>'approved')::int = 1 and (l->'counts'->>'rejected')::int = 1
                     from inquiry_admin_list(null, null, 50) l), 'counts per status');
select pg_temp.ok((select jsonb_array_length(inquiry_admin_list('pending', null, 50)->'items') = 1), 'filter by status');
select pg_temp.ok((select jsonb_array_length(inquiry_admin_list(null, 'ana band', 50)->'items') = 3
                     and jsonb_array_length(inquiry_admin_list(null, 'nobody-here', 50)->'items') = 0), 'search by artist');
select pg_temp.ok((select jsonb_array_length(client_admin_list('ANA@', 50)) = 1), 'client search by address');

insert into bookings (reference, package_id, starts_at, ends_at, status, source, customer_name, customer_email, confirmed_at)
values ('MRK-TESTCL1', 'starter', now() + interval '30 days', now() + interval '30 days 2 hours', 'confirmed', 'admin', 'Ana Test', 'Ana@Example.com', now());
select pg_temp.ok((select (c->>'bookings')::int = 1 and (c->>'inquiries')::int = 3 and (c->>'notes')::int = 2
                     from jsonb_array_elements(client_admin_list(null, 50)) c), 'list: inquiries, bookings (same address) and notes counted');
select pg_temp.ok((select jsonb_array_length(g->'inquiries') = 3 and jsonb_array_length(g->'bookings') = 1 and jsonb_array_length(g->'notes') = 2
                     and g ? 'projects' from client_get((select id from clients where email = 'ana@example.com')) g), 'client history');
select pg_temp.ok((select client_update((select id from clients where email = 'ana@example.com'), 'Ana T.', 'Ana Band', '@anaband', 'carlo@example.org')->>'instagram' = '@anaband'),
  'staff can correct the profile');

-- ---------------- erasure ----------------
select pg_temp.ok((select (client_erase((select id from clients where email = 'ana@example.com'), 'carlo@example.org')->>'inquiries')::int = 3), 'client erased');
select pg_temp.ok((select count(*) = 0 from clients where email is not null or name is not null), 'no profile data left');
select pg_temp.ok((select bool_and(name is null and email is null and description is null and ip_hash is null and erased_at is not null) from inquiries), 'no inquiry text left');
select pg_temp.ok((select count(*) = 0 from client_notes), 'notes removed');
select pg_temp.ok(not inquiry_email_claim(pg_temp.iid('c'), 'client_confirmation'), 'no e-mail is sent for erased data');
select pg_temp.fails($$select inquiry_set_status(pg_temp.iid('c'), 'contacted', null, 'Carlo')$$, 'INQUIRY_NOT_FOUND', 'an erased inquiry cannot be changed');
select pg_temp.ok((select count(*) = 1 from bookings where reference = 'MRK-TESTCL1'), 'bookings are separate records (kept)');

-- ---------------- privileges ----------------
select pg_temp.ok(not has_function_privilege('anon', 'public.inquiry_create(uuid, text, text, text, text, text, text, int, date, text[], text, text, boolean, text, text, text, text)', 'execute')
              and not has_function_privilege('authenticated', 'public.inquiry_admin_list(text, text, int)', 'execute')
              and not has_function_privilege('anon', 'public.client_get(uuid)', 'execute')
              and not has_function_privilege('anon', 'public.client_erase(uuid, text)', 'execute')
              and not has_function_privilege('authenticated', 'public.inquiry_set_status(uuid, text, text, text)', 'execute'),
                  'no public key can call the inquiry functions');
select pg_temp.ok(has_function_privilege('service_role', 'public.inquiry_create(uuid, text, text, text, text, text, text, int, date, text[], text, text, boolean, text, text, text, text)', 'execute')
              and has_function_privilege('service_role', 'public.inquiry_email_claim(uuid, text, boolean, int)', 'execute')
              and has_function_privilege('service_role', 'public.client_get(uuid)', 'execute'),
                  'server role can call them');
select pg_temp.ok((select bool_and(not has_table_privilege(r, t, 'select') and not has_table_privilege(r, t, 'insert')
                                   and not has_table_privilege(r, t, 'update') and not has_table_privilege(r, t, 'delete'))
                     from unnest(array['anon', 'authenticated']) r,
                          unnest(array['public.clients', 'public.inquiries', 'public.inquiry_emails', 'public.client_notes']) t),
                  'tables not reachable with a public key');
select pg_temp.ok((select bool_and(relrowsecurity) from pg_class
                    where oid in ('public.clients'::regclass, 'public.inquiries'::regclass, 'public.inquiry_emails'::regclass, 'public.client_notes'::regclass)),
                  'RLS enabled on every new table');
select pg_temp.ok((select count(*) = 0 from pg_policies where tablename in ('clients', 'inquiries', 'inquiry_emails', 'client_notes')), 'no policy opens them');

rollback;

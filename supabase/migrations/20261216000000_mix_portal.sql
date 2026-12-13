-- =====================================================================
-- MRKLL Studios — migration 7: Mix & Master order portal + Audio Intelligence
-- Run after migration 6 (20261215000000_mix_orders.sql). Run once.
-- Independent of migrations 4–5 (occupancy, agenda).
--
-- Adds, on top of the orders of migration 6:
--   mix_access_tokens     private upload links: a random value per link
--                         version and the SHA-256 of the token (the token
--                         itself is never stored)
--   mix_file_analysis     technical metadata of each uploaded file (format,
--                         sample rate, bit depth, channels, duration, peak,
--                         clipping, silence…) — from the customer's browser,
--                         from the file header read back from Drive, or
--                         from the studio's analysis worker
--   mix_analysis_jobs     asynchronous analysis queue (retryable)
--   mix_classifications   suggested file categories (Full Stems only), with
--                         confidence, alternatives and the decision
--                         (auto / review / unclassified)
--   mix_review_decisions  append-only audit of every manual correction
--   mix_organized_copies  organised COPIES on Drive (never the originals),
--                         one per file and folder (no duplicates)
-- and on mix_orders: artist_name, the Drive originals folder, the project
-- sub-folders and archived_at; the optional "doubles" file type for Beat +
-- Vocals; the order lifecycle (mix_lifecycle) derived from the payment,
-- upload, analysis and production states.
--
-- Rules enforced here:
--   * the customer changes files, file types and details only while the
--     upload is open (migration 6: paid, link valid, files not yet locked);
--   * staff decisions never happen silently: each one is recorded with the
--     staff name, the value before and the value after;
--   * an organised copy is registered once per file and folder;
--   * an order can be archived only when it is finished (completed,
--     refunded, expired or cancelled);
--   * nothing here deletes data. Audio is never processed or changed here.
--
-- Additive only: six new tables, three new columns + one JSON column on
-- mix_orders, new functions; mix_slots (migration 6) is replaced with the
-- same rows plus 'doubles'; mix_purge_personal_data (migration 6) is
-- replaced with the same rules, now also clearing the new artist_name of
-- never-paid orders. Nothing readable with a public key.
-- =====================================================================
-- Note: no DO blocks (the Supabase SQL Editor rejects them); checks run in
-- session-only pg_temp functions instead, inside the same transaction.

begin;

create or replace function pg_temp.mrkll_m7_guard() returns void language plpgsql as $$
begin
  if to_regclass('public.mix_orders') is null or to_regprocedure('public.mix_assert_open(public.mix_orders)') is null then
    raise exception 'Run migration 20261215000000 (Mixing & Mastering orders) first.';
  end if;
  if to_regclass('public.mix_access_tokens') is not null then
    raise exception 'Migration 7 is already applied (public.mix_access_tokens exists): skip this file.';
  end if;
end $$;
select pg_temp.mrkll_m7_guard();

-- ---------------------------------------------------------------------
-- Orders: new columns, file types
-- ---------------------------------------------------------------------

alter table public.mix_orders
  add column artist_name         text check (artist_name is null or length(artist_name) between 1 and 100),
  add column originals_folder_id text,
  add column drive_subfolders    jsonb not null default '{}'::jsonb,
  add column archived_at         timestamptz;

-- Order references become MRK-O-XXXXXXXX (8 hex characters). References
-- already issued (MIX-XXXXXXXX) stay as they are.
create or replace function public.mix_new_reference() returns text
language sql volatile set search_path = public as $$
  select 'MRK-O-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8));
$$;

-- Same rows as migration 6, plus optional "doubles" for Beat + Vocals.
create or replace function public.mix_slots(p_profile text)
returns table (slot text, required boolean)
language sql immutable set search_path = public as $$
  select s.slot, s.required from (values
    ('beat_vocals', 'beat',             true,  1), ('beat_vocals', 'lead_vocals',  true,  2),
    ('beat_vocals', 'backing_vocals',   false, 3), ('beat_vocals', 'doubles',      false, 4),
    ('beat_vocals', 'adlibs',           false, 5), ('beat_vocals', 'reference_mix', false, 6),
    ('stems',       'instrument_stems', true,  1), ('stems',       'vocal_stems',  true,  2),
    ('stems',       'reference_mix',    false, 3),
    ('stereo',      'stereo_mix',       true,  1), ('stereo',      'reference_track', false, 2)
  ) as s(profile, slot, required, ord)
  where s.profile = p_profile
  order by s.ord;
$$;

-- ---------------------------------------------------------------------
-- Private access tokens
-- ---------------------------------------------------------------------
-- token = base64url(HMAC-SHA256(ORDER_LINK_SECRET, order id, version, nonce))
-- computed by the API. The database holds the random nonce and the SHA-256
-- of the token: a copy of the database alone cannot rebuild a link, and
-- neither can the secret alone. Validity (expiry, revocation) is the
-- order's current link state (migration 6): only the row of the current
-- link_version is accepted.

create table public.mix_access_tokens (
  id           bigint generated always as identity primary key,
  order_id     uuid not null references public.mix_orders(id) on delete cascade,
  version      int  not null check (version >= 1),
  nonce        text not null check (nonce ~ '^[0-9a-f]{64}$'),
  token_hash   text unique check (token_hash is null or token_hash ~ '^[0-9a-f]{64}$'),
  created_at   timestamptz not null default now(),
  last_used_at timestamptz,
  unique (order_id, version)
);

comment on table public.mix_access_tokens is
  'Private upload links: random nonce per link version and SHA-256 of the token. The token itself is never stored.';

-- Nonce of the CURRENT link version (created on first use).
create function public.mix_link_nonce(p_order uuid)
returns jsonb language plpgsql volatile set search_path = public as $$
declare
  v_version int;
  v_nonce   text;
begin
  select link_version into v_version from public.mix_orders where id = p_order;
  if v_version is null then
    raise exception 'ORDER_NOT_FOUND' using errcode = 'P0001';
  end if;
  insert into public.mix_access_tokens (order_id, version, nonce)
  values (p_order, v_version, replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''))
  on conflict (order_id, version) do nothing;
  select nonce into v_nonce from public.mix_access_tokens where order_id = p_order and version = v_version;
  return jsonb_build_object('version', v_version, 'nonce', v_nonce);
end $$;

-- Records the SHA-256 of the token of one link version (idempotent: the
-- token of a version never changes).
create function public.mix_register_token(p_order uuid, p_version int, p_hash text)
returns boolean language plpgsql volatile set search_path = public as $$
declare
  v_current text;
begin
  select token_hash into v_current from public.mix_access_tokens
   where order_id = p_order and version = p_version for update;
  if not found then
    raise exception 'TOKEN_NOT_FOUND' using errcode = 'P0001';
  end if;
  if v_current is not null and v_current <> p_hash then
    raise exception 'TOKEN_MISMATCH' using errcode = 'P0001';
  end if;
  update public.mix_access_tokens set token_hash = p_hash
   where order_id = p_order and version = p_version and token_hash is null;
  return true;
end $$;

-- The order of a token hash, or null. Only the current link version
-- matches; expiry, revocation and payment are checked by the caller (API)
-- and again by mix_assert_open on every change.
create function public.mix_order_by_token(p_hash text)
returns jsonb language plpgsql volatile set search_path = public as $$
declare
  v_order uuid;
begin
  update public.mix_access_tokens t
     set last_used_at = now()
    from public.mix_orders o
   where t.token_hash = p_hash and o.id = t.order_id and t.version = o.link_version
     and (t.last_used_at is null or t.last_used_at < now() - interval '1 minute');
  select t.order_id into v_order
    from public.mix_access_tokens t join public.mix_orders o on o.id = t.order_id
   where t.token_hash = p_hash and t.version = o.link_version;
  if v_order is null then
    return null;
  end if;
  return public.mix_order_json(v_order);
end $$;

-- ---------------------------------------------------------------------
-- Analysis, classification, review, organised copies
-- ---------------------------------------------------------------------

create table public.mix_file_analysis (
  id         bigint generated always as identity primary key,
  file_id    uuid not null references public.mix_order_files(id) on delete cascade,
  source     text not null check (source in ('browser', 'server_header', 'worker')),
  analyzer   text not null check (length(analyzer) between 1 and 60),
  metadata   jsonb not null default '{}'::jsonb,
  warnings   text[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (file_id, source),
  check (pg_column_size(metadata) <= 8192)
);

comment on table public.mix_file_analysis is
  'Technical metadata per file. source browser = computed in the customer''s browser (informative, not trusted); server_header = file header read back from Drive by the API; worker = the studio''s analysis worker.';

create table public.mix_analysis_jobs (
  id           bigint generated always as identity primary key,
  order_id     uuid not null references public.mix_orders(id) on delete cascade,
  kind         text not null check (kind in ('role_validation', 'stem_classification', 'master_validation')),
  status       text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed')),
  attempts     int  not null default 0,
  max_attempts int  not null default 5 check (max_attempts between 1 and 20),
  run_after    timestamptz not null default now(),
  locked_by    text,
  locked_until timestamptz,
  last_error   text check (last_error is null or length(last_error) <= 300),
  result       jsonb,
  requested_by text not null default 'system',
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  finished_at  timestamptz
);

-- at most one active (queued or running) job per order
create unique index mix_analysis_jobs_active_idx on public.mix_analysis_jobs (order_id) where status in ('queued', 'running');
create index mix_analysis_jobs_queue_idx on public.mix_analysis_jobs (status, run_after);

create table public.mix_classifications (
  id             bigint generated always as identity primary key,
  file_id        uuid not null references public.mix_order_files(id) on delete cascade,
  job_id         bigint references public.mix_analysis_jobs(id),
  category       text not null check (category ~ '^[a-z_]{2,40}$'),
  family         text not null check (family in ('drums', 'bass', 'melodic', 'vocals', 'fx', 'other')),
  confidence     numeric(5,4) not null check (confidence between 0 and 1),
  margin         numeric(5,4) not null check (margin between 0 and 1),
  alternatives   jsonb not null default '[]'::jsonb,
  model          text not null check (length(model) between 1 and 60),
  calibrated     boolean not null default false,
  decision       text not null check (decision in ('auto', 'review', 'unclassified')),
  reasons        text[] not null default '{}',
  status         text not null default 'pending' check (status in ('pending', 'approved', 'corrected')),
  final_category text check (final_category is null or final_category ~ '^[a-z_]{2,40}$'),
  final_family   text check (final_family is null or final_family in ('drums', 'bass', 'melodic', 'vocals', 'fx', 'other')),
  decided_by     text,
  decided_at     timestamptz,
  superseded_at  timestamptz,
  created_at     timestamptz not null default now()
);

-- one current suggestion per file
create unique index mix_classifications_current_idx on public.mix_classifications (file_id) where superseded_at is null;

create table public.mix_review_decisions (
  id                bigint generated always as identity primary key,
  order_id          uuid not null references public.mix_orders(id) on delete cascade,
  file_id           uuid references public.mix_order_files(id) on delete cascade,
  classification_id bigint references public.mix_classifications(id),
  actor             text not null check (length(actor) between 1 and 80),
  action            text not null check (action in ('approve', 'correct', 'rename', 'reprocess', 'assign_role', 'archive')),
  before            jsonb not null default '{}'::jsonb,
  after             jsonb not null default '{}'::jsonb,
  at                timestamptz not null default now()
);

create index mix_review_decisions_order_idx on public.mix_review_decisions (order_id, at);

comment on table public.mix_review_decisions is
  'Audit trail of manual decisions (staff and customer role changes): who, when, value before and after. Append-only.';

create table public.mix_organized_copies (
  id            bigint generated always as identity primary key,
  order_id      uuid not null references public.mix_orders(id) on delete cascade,
  file_id       uuid not null references public.mix_order_files(id) on delete cascade,
  folder_key    text not null check (folder_key ~ '^[0-9]{2}_[A-Z_]{2,20}$'),
  dest_name     text not null check (length(dest_name) between 1 and 200),
  drive_file_id text not null unique,
  created_by    text not null default 'system',
  created_at    timestamptz not null default now(),
  renamed_at    timestamptz,
  unique (file_id, folder_key)
);

create index mix_organized_copies_order_idx on public.mix_organized_copies (order_id);

comment on table public.mix_organized_copies is
  'Organised copies on Drive (the original stays untouched in 01_ORIGINALS). One per file and folder.';

-- ---------------------------------------------------------------------
-- Order lifecycle (derived, never stored twice)
-- ---------------------------------------------------------------------
-- pending_payment · payment_review (amount/currency did not match) ·
-- paid_awaiting_files · upload_in_progress · awaiting_analysis ·
-- analysis_in_progress · awaiting_technician_review · files_received ·
-- ready_for_production · in_production · completed · cancelled ·
-- refunded · archived
create function public.mix_lifecycle(p_order uuid)
returns text language sql stable set search_path = public as $$
  select case
    when o.archived_at is not null then 'archived'
    when o.status = 'pending_payment' then 'pending_payment'
    when o.status in ('expired', 'cancelled') then 'cancelled'
    when o.status = 'refunded' then 'refunded'
    when o.status = 'needs_review' then 'payment_review'
    when o.production_status = 'completed' then 'completed'
    when o.production_status = 'in_production' then 'in_production'
    when o.production_status = 'files_received' then 'ready_for_production'
    when o.production_status = 'awaiting_files' then
      case when exists (select 1 from public.mix_order_files f where f.order_id = o.id and f.status = 'uploading')
           then 'upload_in_progress' else 'paid_awaiting_files' end
    -- files_submitted: analysis, then technician review
    else coalesce((
      select case
        when j.status = 'queued' then 'awaiting_analysis'
        when j.status = 'running' then 'analysis_in_progress'
        when j.status = 'failed' then 'awaiting_technician_review'
        when coalesce((j.result->>'needsReview')::boolean, false)
             or exists (select 1 from public.mix_classifications c join public.mix_order_files f on f.id = c.file_id
                         where f.order_id = o.id and f.status in ('received', 'accepted')
                           and c.superseded_at is null and c.status = 'pending' and c.decision <> 'auto')
          then 'awaiting_technician_review'
        else 'files_received'
      end
      from public.mix_analysis_jobs j where j.order_id = o.id order by j.id desc limit 1
    ), 'awaiting_analysis')
  end
  from public.mix_orders o where o.id = p_order;
$$;

-- Everything migration 7 adds to one order (staff view; the API filters
-- what the customer sees).
create function public.mix_order_extras(p_order uuid)
returns jsonb language sql stable set search_path = public as $$
  select jsonb_build_object(
    'lifecycle', public.mix_lifecycle(o.id),
    'artistName', o.artist_name,
    'archivedAt', o.archived_at,
    'originalsFolderId', o.originals_folder_id,
    'driveSubfolders', o.drive_subfolders,
    'analysis', (select coalesce(jsonb_agg(jsonb_build_object(
                    'fileId', a.file_id, 'source', a.source, 'analyzer', a.analyzer, 'metadata', a.metadata,
                    'warnings', to_jsonb(a.warnings), 'updatedAt', a.updated_at) order by a.id), '[]'::jsonb)
                   from public.mix_file_analysis a join public.mix_order_files f on f.id = a.file_id
                  where f.order_id = o.id and f.status <> 'removed'),
    'classifications', (select coalesce(jsonb_agg(jsonb_build_object(
                    'id', c.id, 'fileId', c.file_id, 'category', c.category, 'family', c.family,
                    'confidence', c.confidence, 'margin', c.margin, 'alternatives', c.alternatives,
                    'model', c.model, 'calibrated', c.calibrated, 'decision', c.decision, 'reasons', to_jsonb(c.reasons),
                    'status', c.status, 'finalCategory', c.final_category, 'finalFamily', c.final_family,
                    'decidedBy', c.decided_by, 'decidedAt', c.decided_at) order by c.id), '[]'::jsonb)
                   from public.mix_classifications c join public.mix_order_files f on f.id = c.file_id
                  where f.order_id = o.id and f.status <> 'removed' and c.superseded_at is null),
    'copies', (select coalesce(jsonb_agg(jsonb_build_object(
                    'id', k.id, 'fileId', k.file_id, 'folderKey', k.folder_key, 'destName', k.dest_name,
                    'driveFileId', k.drive_file_id, 'createdAt', k.created_at) order by k.id), '[]'::jsonb)
                 from public.mix_organized_copies k where k.order_id = o.id),
    'jobs', (select coalesce(jsonb_agg(jsonb_build_object(
                    'id', j.id, 'kind', j.kind, 'status', j.status, 'attempts', j.attempts, 'lastError', j.last_error,
                    'result', j.result, 'createdAt', j.created_at, 'finishedAt', j.finished_at) order by j.id desc), '[]'::jsonb)
               from (select * from public.mix_analysis_jobs where order_id = o.id order by id desc limit 10) j),
    'decisions', (select coalesce(jsonb_agg(jsonb_build_object(
                    'at', d.at, 'actor', d.actor, 'action', d.action, 'fileId', d.file_id, 'before', d.before, 'after', d.after)
                    order by d.at, d.id), '[]'::jsonb)
                    from public.mix_review_decisions d where d.order_id = o.id)
  )
  from public.mix_orders o where o.id = p_order;
$$;

-- ---------------------------------------------------------------------
-- Customer side
-- ---------------------------------------------------------------------

-- Artist and track title: at order creation (unpaid) or while uploads are open.
create function public.mix_set_details(p_order uuid, p_artist text, p_track text)
returns jsonb language plpgsql volatile set search_path = public as $$
declare
  v_o public.mix_orders;
begin
  select * into v_o from public.mix_orders where id = p_order for update;
  if not found then
    raise exception 'ORDER_NOT_FOUND' using errcode = 'P0001';
  end if;
  if v_o.status <> 'pending_payment' then
    perform public.mix_assert_open(v_o);
  end if;
  update public.mix_orders
     set artist_name = nullif(btrim(p_artist), ''),
         track_title = coalesce(nullif(btrim(p_track), ''), track_title),
         updated_at = now()
   where id = p_order;
  if v_o.status <> 'pending_payment' then
    perform public.mix_log(p_order, 'customer', 'details_saved');
  end if;
  return public.mix_order_json(p_order);
end $$;

-- File type (role) of one file. Customer: while uploads are open, for a
-- file not yet checked. Staff: any paid order not yet in production.
create function public.mix_set_file_role(p_order uuid, p_file uuid, p_slot text, p_actor text, p_staff boolean)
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
    if v_o.status <> 'paid' then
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

-- Technical metadata of a file (one row per source, replaced on re-analysis).
create function public.mix_save_file_analysis(p_order uuid, p_file uuid, p_source text, p_analyzer text, p_metadata jsonb, p_warnings text[])
returns boolean language plpgsql volatile set search_path = public as $$
begin
  if not exists (select 1 from public.mix_order_files where id = p_file and order_id = p_order) then
    raise exception 'ORDER_FILE_NOT_FOUND' using errcode = 'P0001';
  end if;
  insert into public.mix_file_analysis (file_id, source, analyzer, metadata, warnings)
  values (p_file, p_source, p_analyzer, coalesce(p_metadata, '{}'::jsonb), coalesce(p_warnings, '{}'))
  on conflict (file_id, source) do update
     set analyzer = excluded.analyzer, metadata = excluded.metadata, warnings = excluded.warnings, updated_at = now();
  return true;
end $$;

-- ---------------------------------------------------------------------
-- Drive folders and organised copies
-- ---------------------------------------------------------------------

create function public.mix_set_originals_folder(p_order uuid, p_folder text)
returns text language sql volatile set search_path = public as $$
  update public.mix_orders set originals_folder_id = coalesce(originals_folder_id, p_folder), updated_at = now()
   where id = p_order
  returning originals_folder_id;
$$;

-- First folder id registered for a key wins (concurrent creation is harmless).
create function public.mix_set_subfolder(p_order uuid, p_key text, p_folder text)
returns text language plpgsql volatile set search_path = public as $$
declare
  v_id text;
begin
  if p_key !~ '^([0-9]{2}_[A-Z_]{2,20}|notes_file)$' then
    raise exception 'INVALID_FOLDER' using errcode = 'P0001';
  end if;
  update public.mix_orders
     set drive_subfolders = case when drive_subfolders ? p_key then drive_subfolders
                                 else drive_subfolders || jsonb_build_object(p_key, p_folder) end,
         updated_at = now()
   where id = p_order
  returning drive_subfolders->>p_key into v_id;
  if v_id is null then
    raise exception 'ORDER_NOT_FOUND' using errcode = 'P0001';
  end if;
  return v_id;
end $$;

-- Existing copy of a file in a folder, or null (checked before copying).
create function public.mix_find_copy(p_file uuid, p_folder_key text)
returns jsonb language sql stable set search_path = public as $$
  select jsonb_build_object('id', id, 'destName', dest_name, 'driveFileId', drive_file_id)
    from public.mix_organized_copies where file_id = p_file and folder_key = p_folder_key;
$$;

-- Number of organised copies already in a folder whose name starts with a
-- prefix (for KICK_01, KICK_02, …).
-- Next free number for PREFIX_NN in this order: highest existing exact
-- PREFIX_NN(.ext) + 1 (exact match: KICK never counts KICK_LOOP_01;
-- a renamed copy no longer counts).
create function public.mix_next_copy_index(p_order uuid, p_prefix text)
returns int language plpgsql stable set search_path = public as $$
begin
  if p_prefix is null or p_prefix !~ '^[A-Z0-9_]{1,40}$' then
    raise exception 'INVALID_NAME' using errcode = 'P0001';
  end if;
  return coalesce((
    select max((regexp_match(dest_name, '^' || p_prefix || '_([0-9]{1,4})(\.[A-Za-z0-9]{1,5})?$'))[1]::int)
      from public.mix_organized_copies
     where order_id = p_order and left(dest_name, length(p_prefix) + 1) = p_prefix || '_'
  ), 0) + 1;
end $$;

-- Registers a copy; if this file already has one in that folder, the
-- existing one is returned and 'created' is false (the API then trashes the
-- extra copy it made).
create function public.mix_register_copy(p_order uuid, p_file uuid, p_folder_key text, p_dest_name text, p_drive_file text, p_actor text)
returns jsonb language plpgsql volatile set search_path = public as $$
declare
  v_row public.mix_organized_copies;
begin
  if not exists (select 1 from public.mix_order_files where id = p_file and order_id = p_order and status in ('received', 'accepted')) then
    raise exception 'ORDER_FILE_NOT_FOUND' using errcode = 'P0001';
  end if;
  insert into public.mix_organized_copies (order_id, file_id, folder_key, dest_name, drive_file_id, created_by)
  values (p_order, p_file, p_folder_key, p_dest_name, p_drive_file, left(coalesce(nullif(p_actor, ''), 'system'), 80))
  on conflict (file_id, folder_key) do nothing
  returning * into v_row;
  if v_row.id is not null then
    perform public.mix_log(p_order, left(coalesce(nullif(p_actor, ''), 'system'), 80), 'copy_organized',
                           jsonb_build_object('folder', p_folder_key, 'name', p_dest_name));
    return jsonb_build_object('created', true, 'id', v_row.id, 'destName', v_row.dest_name, 'driveFileId', v_row.drive_file_id);
  end if;
  select * into v_row from public.mix_organized_copies where file_id = p_file and folder_key = p_folder_key;
  return jsonb_build_object('created', false, 'id', v_row.id, 'destName', v_row.dest_name, 'driveFileId', v_row.drive_file_id);
end $$;

create function public.mix_rename_copy(p_copy bigint, p_name text, p_actor text)
returns jsonb language plpgsql volatile set search_path = public as $$
declare
  v_row public.mix_organized_copies;
begin
  if p_name is null or p_name !~ '^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,150}$' then
    raise exception 'INVALID_NAME' using errcode = 'P0001';
  end if;
  select * into v_row from public.mix_organized_copies where id = p_copy for update;
  if not found then
    raise exception 'COPY_NOT_FOUND' using errcode = 'P0001';
  end if;
  update public.mix_organized_copies set dest_name = p_name, renamed_at = now() where id = p_copy;
  insert into public.mix_review_decisions (order_id, file_id, actor, action, before, after)
  values (v_row.order_id, v_row.file_id, left(p_actor, 80), 'rename',
          jsonb_build_object('name', v_row.dest_name), jsonb_build_object('name', p_name));
  return jsonb_build_object('id', v_row.id, 'orderId', v_row.order_id, 'driveFileId', v_row.drive_file_id, 'before', v_row.dest_name, 'destName', p_name);
end $$;

-- After a correction the organised copy follows the new category: it is
-- moved (not deleted) to the new folder and renamed. Audited.
create function public.mix_relocate_copy(p_copy bigint, p_folder_key text, p_name text, p_actor text)
returns jsonb language plpgsql volatile set search_path = public as $$
declare
  v_row public.mix_organized_copies;
begin
  if p_name is null or p_name !~ '^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,150}$' then
    raise exception 'INVALID_NAME' using errcode = 'P0001';
  end if;
  select * into v_row from public.mix_organized_copies where id = p_copy for update;
  if not found then
    raise exception 'COPY_NOT_FOUND' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.mix_organized_copies where file_id = v_row.file_id and folder_key = p_folder_key and id <> p_copy) then
    raise exception 'COPY_EXISTS' using errcode = 'P0001';
  end if;
  update public.mix_organized_copies set folder_key = p_folder_key, dest_name = p_name, renamed_at = now() where id = p_copy;
  insert into public.mix_review_decisions (order_id, file_id, actor, action, before, after)
  values (v_row.order_id, v_row.file_id, left(p_actor, 80), 'rename',
          jsonb_build_object('folder', v_row.folder_key, 'name', v_row.dest_name), jsonb_build_object('folder', p_folder_key, 'name', p_name));
  return jsonb_build_object('id', v_row.id, 'orderId', v_row.order_id, 'driveFileId', v_row.drive_file_id,
                            'beforeFolder', v_row.folder_key, 'folderKey', p_folder_key, 'destName', p_name);
end $$;

-- ---------------------------------------------------------------------
-- Analysis queue
-- ---------------------------------------------------------------------

-- Queues the analysis of an order (one active job per order). The kind
-- comes from the product: Full Stems -> stem_classification, Beat + Vocals
-- -> role_validation, Mastering -> master_validation (also for the Mix +
-- Master packages, which follow their mixing product).
create function public.mix_enqueue_analysis(p_order uuid, p_actor text)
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
  if v_o.status <> 'paid' then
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

-- A worker takes the next due job (or the given one) for p_lease_seconds.
-- An expired lease makes a running job available again.
create function public.mix_claim_job(p_worker text, p_lease_seconds int, p_job bigint default null)
returns jsonb language plpgsql volatile set search_path = public as $$
declare
  v_job public.mix_analysis_jobs;
  v_o   public.mix_orders;
begin
  select * into v_job from public.mix_analysis_jobs
   where (p_job is null or id = p_job)
     and ((status = 'queued' and run_after <= now()) or (status = 'running' and locked_until < now()))
   order by run_after, id
   limit 1
   for update skip locked;
  if not found then
    return null;
  end if;
  update public.mix_analysis_jobs
     set status = 'running', attempts = attempts + 1, locked_by = left(p_worker, 60),
         locked_until = now() + make_interval(secs => least(greatest(coalesce(p_lease_seconds, 300), 30), 3600)),
         updated_at = now()
   where id = v_job.id
  returning * into v_job;
  select * into v_o from public.mix_orders where id = v_job.order_id;
  return jsonb_build_object(
    'id', v_job.id, 'kind', v_job.kind, 'attempts', v_job.attempts, 'orderId', v_job.order_id,
    'reference', v_o.reference, 'fileProfile', v_o.file_profile, 'serviceId', v_o.service_id,
    'files', (select coalesce(jsonb_agg(jsonb_build_object(
                'id', f.id, 'slot', f.slot, 'fileName', f.file_name, 'sizeBytes', f.size_bytes, 'driveFileId', f.drive_file_id,
                'driveMd5', f.drive_md5, 'status', f.status,
                'analysis', (select coalesce(jsonb_object_agg(a.source, jsonb_build_object('metadata', a.metadata, 'warnings', to_jsonb(a.warnings))), '{}'::jsonb)
                               from public.mix_file_analysis a where a.file_id = f.id)) order by f.started_at), '[]'::jsonb)
                from public.mix_order_files f where f.order_id = v_o.id and f.status in ('received', 'accepted')));
end $$;

-- The worker reports. ok: done with result; not ok: retried later with a
-- growing delay, failed after max_attempts. Only the lease holder may report.
create function public.mix_finish_job(p_job bigint, p_worker text, p_ok boolean, p_result jsonb, p_error text)
returns jsonb language plpgsql volatile set search_path = public as $$
declare
  v_job public.mix_analysis_jobs;
begin
  select * into v_job from public.mix_analysis_jobs where id = p_job for update;
  if not found then
    raise exception 'JOB_NOT_FOUND' using errcode = 'P0001';
  end if;
  if v_job.status <> 'running' or v_job.locked_by is distinct from left(p_worker, 60) then
    raise exception 'JOB_NOT_LEASED' using errcode = 'P0001';
  end if;
  if p_ok then
    update public.mix_analysis_jobs
       set status = 'done', result = coalesce(p_result, '{}'::jsonb), last_error = null, locked_by = null, locked_until = null,
           finished_at = now(), updated_at = now()
     where id = p_job returning * into v_job;
    perform public.mix_log(v_job.order_id, 'analysis', 'analysis_done',
      jsonb_build_object('kind', v_job.kind, 'needsReview', coalesce((p_result->>'needsReview')::boolean, false)));
  else
    update public.mix_analysis_jobs
       set status = case when attempts >= max_attempts then 'failed' else 'queued' end,
           run_after = now() + make_interval(secs => least(60 * power(2, attempts)::int, 3600)),
           last_error = left(coalesce(p_error, 'error'), 300), locked_by = null, locked_until = null,
           finished_at = case when attempts >= max_attempts then now() else null end,
           updated_at = now()
     where id = p_job returning * into v_job;
    perform public.mix_log(v_job.order_id, 'analysis', case when v_job.status = 'failed' then 'analysis_failed' else 'analysis_retry' end,
      jsonb_build_object('kind', v_job.kind, 'attempts', v_job.attempts));
  end if;
  return jsonb_build_object('id', v_job.id, 'status', v_job.status, 'attempts', v_job.attempts, 'orderId', v_job.order_id);
end $$;

-- Suggestion for one file (Full Stems). A new suggestion replaces the
-- previous one, but never a technician decision: a decided file keeps it.
create function public.mix_record_classification(
  p_file uuid, p_job bigint, p_category text, p_family text, p_confidence numeric, p_margin numeric,
  p_alternatives jsonb, p_model text, p_calibrated boolean, p_decision text, p_reasons text[]
)
returns jsonb language plpgsql volatile set search_path = public as $$
declare
  v_prev public.mix_classifications;
  v_row  public.mix_classifications;
begin
  if p_decision = 'auto' and not coalesce(p_calibrated, false) then
    raise exception 'AUTO_NEEDS_CALIBRATION' using errcode = 'P0001';
  end if;
  select * into v_prev from public.mix_classifications where file_id = p_file and superseded_at is null for update;
  if found and v_prev.status <> 'pending' then
    return jsonb_build_object('recorded', false, 'id', v_prev.id, 'reason', 'decided_by_technician');
  end if;
  if found then
    update public.mix_classifications set superseded_at = now() where id = v_prev.id;
  end if;
  insert into public.mix_classifications (file_id, job_id, category, family, confidence, margin, alternatives, model,
                                          calibrated, decision, reasons)
  values (p_file, p_job, p_category, p_family, p_confidence, p_margin, coalesce(p_alternatives, '[]'::jsonb), p_model,
          coalesce(p_calibrated, false), p_decision, coalesce(p_reasons, '{}'))
  returning * into v_row;
  return jsonb_build_object('recorded', true, 'id', v_row.id, 'decision', v_row.decision);
end $$;

-- Technician: approve the suggestion, or correct it (any category,
-- including "unclassified": the manual override). Always audited.
create function public.mix_decide_classification(p_id bigint, p_action text, p_category text, p_family text, p_actor text)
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
  if v_o.status <> 'paid' then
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

-- ---------------------------------------------------------------------
-- Staff
-- ---------------------------------------------------------------------

create function public.mix_admin_archive(p_order uuid, p_actor text)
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
  if not (v_o.status in ('refunded', 'expired', 'cancelled') or (v_o.status = 'paid' and v_o.production_status = 'completed')) then
    raise exception 'ORDER_NOT_FINISHED' using errcode = 'P0001';
  end if;
  update public.mix_orders set archived_at = now(), updated_at = now() where id = p_order;
  insert into public.mix_review_decisions (order_id, actor, action, before, after)
  values (p_order, left(p_actor, 80), 'archive', jsonb_build_object('status', v_o.status, 'production', v_o.production_status), '{}'::jsonb);
  perform public.mix_log(p_order, p_actor, 'archived');
  return public.mix_order_json(p_order);
end $$;

-- Staff list with the lifecycle and the review counts.
create function public.mix_admin_list2(p_limit int, p_include_archived boolean)
returns jsonb language sql stable set search_path = public as $$
  select coalesce(jsonb_agg(x order by x->>'createdAt' desc), '[]'::jsonb) from (
    select jsonb_build_object(
      'id', o.id, 'reference', o.reference, 'serviceId', o.service_id, 'serviceName', o.service_name,
      'customerName', o.customer_name, 'customerEmail', o.customer_email, 'artistName', o.artist_name,
      'trackTitle', o.track_title, 'status', o.status, 'productionStatus', o.production_status,
      'lifecycle', public.mix_lifecycle(o.id), 'totalCents', o.total_cents, 'currency', o.currency,
      'paidAt', o.paid_at, 'createdAt', o.created_at, 'archivedAt', o.archived_at,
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

-- ---------------------------------------------------------------------
-- Personal data minimisation (migration 6 rules + artist_name)
-- ---------------------------------------------------------------------

-- Same behaviour as migration 6: never-paid orders only, nothing deleted,
-- paid / refunded / needs_review orders untouched. artist_name is a
-- personal detail too, so it goes with the name and e-mail.
create or replace function public.mix_purge_personal_data(
  p_unpaid_after interval default interval '30 days', p_ip_after interval default interval '2 days'
)
returns jsonb language plpgsql volatile set search_path = public as $$
declare
  v_ip   int;
  v_gone int;
begin
  if p_unpaid_after is null or p_ip_after is null
     or p_unpaid_after < interval '1 day' or p_ip_after < interval '2 hours' then
    raise exception 'INVALID_INTERVAL' using errcode = 'P0001';
  end if;
  update public.mix_orders set ip_hash = null
   where ip_hash is not null and created_at < now() - p_ip_after;
  get diagnostics v_ip = row_count;
  with gone as (
    update public.mix_orders
       set customer_name = null, customer_email = null, customer_phone = null, track_title = null,
           customer_notes = null, artist_name = null, ip_hash = null, anonymised_at = now(), updated_at = now()
     where anonymised_at is null and paid_at is null
       and status in ('pending_payment', 'expired', 'cancelled')
       and created_at < now() - p_unpaid_after
    returning id
  )
  insert into public.mix_order_events (order_id, actor, action)
  select id, 'system', 'personal_data_removed' from gone;
  get diagnostics v_gone = row_count;
  return jsonb_build_object('addressHashesRemoved', v_ip, 'unpaidOrdersAnonymised', v_gone);
end $$;

-- ---------------------------------------------------------------------
-- Security
-- ---------------------------------------------------------------------

alter table public.mix_access_tokens    enable row level security;
alter table public.mix_file_analysis    enable row level security;
alter table public.mix_analysis_jobs    enable row level security;
alter table public.mix_classifications  enable row level security;
alter table public.mix_review_decisions enable row level security;
alter table public.mix_organized_copies enable row level security;

create or replace function pg_temp.mrkll_m7_privileges() returns void language plpgsql as $$
declare
  r text;
  f text;
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select, insert, update on public.mix_access_tokens, public.mix_file_analysis, public.mix_analysis_jobs,
                                    public.mix_classifications, public.mix_organized_copies to service_role;
    revoke delete, truncate on public.mix_access_tokens, public.mix_file_analysis, public.mix_analysis_jobs,
                               public.mix_classifications, public.mix_organized_copies from service_role;
    grant select, insert on public.mix_review_decisions to service_role;
    revoke update, delete, truncate on public.mix_review_decisions from service_role;
  end if;
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on public.mix_access_tokens, public.mix_file_analysis, public.mix_analysis_jobs, '
                     'public.mix_classifications, public.mix_review_decisions, public.mix_organized_copies from %I', r);
      -- Supabase default privileges also give the public keys USAGE on new
      -- sequences: none is needed (identity columns), including the one of
      -- migration 6's mix_order_events.
      execute format('revoke all on sequence public.mix_access_tokens_id_seq, public.mix_file_analysis_id_seq, '
                     'public.mix_analysis_jobs_id_seq, public.mix_classifications_id_seq, public.mix_review_decisions_id_seq, '
                     'public.mix_organized_copies_id_seq, public.mix_order_events_id_seq from %I', r);
    end if;
  end loop;

  foreach f in array array[
    'public.mix_slots(text)',
    'public.mix_link_nonce(uuid)',
    'public.mix_register_token(uuid, int, text)',
    'public.mix_order_by_token(text)',
    'public.mix_lifecycle(uuid)',
    'public.mix_order_extras(uuid)',
    'public.mix_set_details(uuid, text, text)',
    'public.mix_set_file_role(uuid, uuid, text, text, boolean)',
    'public.mix_save_file_analysis(uuid, uuid, text, text, jsonb, text[])',
    'public.mix_set_originals_folder(uuid, text)',
    'public.mix_set_subfolder(uuid, text, text)',
    'public.mix_find_copy(uuid, text)',
    'public.mix_next_copy_index(uuid, text)',
    'public.mix_register_copy(uuid, uuid, text, text, text, text)',
    'public.mix_rename_copy(bigint, text, text)',
    'public.mix_relocate_copy(bigint, text, text, text)',
    'public.mix_enqueue_analysis(uuid, text)',
    'public.mix_claim_job(text, int, bigint)',
    'public.mix_finish_job(bigint, text, boolean, jsonb, text)',
    'public.mix_record_classification(uuid, bigint, text, text, numeric, numeric, jsonb, text, boolean, text, text[])',
    'public.mix_decide_classification(bigint, text, text, text, text)',
    'public.mix_admin_archive(uuid, text)',
    'public.mix_admin_list2(int, boolean)',
    'public.mix_purge_personal_data(interval, interval)'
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
select pg_temp.mrkll_m7_privileges();

commit;

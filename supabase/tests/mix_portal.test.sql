-- =====================================================================
-- MRKLL — Mix & Master portal tests (migration 7)
-- Hashed access tokens, order lifecycle, analysis queue (claim, lease,
-- retry, failure), classification never automatic without calibration,
-- technician decisions audited and never overwritten by a re-analysis,
-- organised copies without duplicates, file types (customer vs staff),
-- archive rules, privileges.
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

create function pg_temp.paid_order(p_service text) returns uuid language plpgsql as $$
declare v uuid;
begin
  v := (public.mix_create_order(p_service, 'Ana Test', 'ana@example.com', null, 'Song', null)->>'id')::uuid;
  perform public.mix_attach_session(v, 'cs_' || replace(v::text, '-', ''));
  perform public.mix_mark_paid(v, 'cs_' || replace(v::text, '-', ''), 'pi_' || replace(v::text, '-', ''),
                               (select total_cents from public.mix_orders where id = v), 'eur', 60);
  return v;
end $$;

create function pg_temp.upload(p_order uuid, p_slot text, p_name text default null) returns uuid language plpgsql as $$
declare v uuid;
begin
  v := public.mix_start_file(p_order, p_slot, coalesce(p_name, p_slot || '.wav'), 1000, 'audio/wav', md5(p_slot), md5(random()::text));
  perform public.mix_complete_file(p_order, v, 'drive_' || replace(v::text, '-', ''), md5(p_slot));
  return v;
end $$;

create temporary table t (k text primary key, id uuid, n bigint);
grant all on t to service_role;

set client_min_messages = notice;

-- ---------- 1. references and file types --------------------------------------------
insert into t (k, id) values ('bv', pg_temp.paid_order('mix-bv'));
select pg_temp.ok((select reference ~ '^MRK-O-[0-9A-F]{8}$' from public.mix_orders where id = (select id from t where k = 'bv')),
                  'new orders get an MRK-O reference');
select pg_temp.ok((select string_agg(slot || ':' || required, ',') from public.mix_slots('beat_vocals'))
                  = 'beat:true,lead_vocals:true,backing_vocals:false,doubles:false,adlibs:false,reference_mix:false',
                  'Beat + Vocals: instrumental and lead vocal required; backing, doubles, adlibs, reference optional');
select pg_temp.ok((select string_agg(slot || ':' || required, ',') from public.mix_slots('stems'))
                  = 'instrument_stems:true,vocal_stems:true,reference_mix:false', 'Full Stems slots unchanged');
select pg_temp.ok((select string_agg(slot || ':' || required, ',') from public.mix_slots('stereo'))
                  = 'stereo_mix:true,reference_track:false', 'Mastering: one final mix, optional reference');

-- ---------- 2. hashed access tokens ------------------------------------------------------
select pg_temp.ok(public.mix_lifecycle((select id from t where k = 'bv')) = 'paid_awaiting_files', 'lifecycle: paid, awaiting files');
insert into t (k, n) values ('v1', (public.mix_link_nonce((select id from t where k = 'bv'))->>'version')::int);
select pg_temp.ok((public.mix_link_nonce((select id from t where k = 'bv'))->>'nonce')
                  = (select nonce from public.mix_access_tokens where order_id = (select id from t where k = 'bv')),
                  'nonce is stable for one link version');
select pg_temp.ok((select nonce ~ '^[0-9a-f]{64}$' and token_hash is null from public.mix_access_tokens
                    where order_id = (select id from t where k = 'bv')), 'nonce is 256 random bits; no token stored');
select pg_temp.ok(public.mix_register_token((select id from t where k = 'bv'), (select n::int from t where k = 'v1'), repeat('a', 64)), 'token hash registered');
select pg_temp.ok(public.mix_register_token((select id from t where k = 'bv'), (select n::int from t where k = 'v1'), repeat('a', 64)), 'same hash again: idempotent');
select pg_temp.fails(format($$select public.mix_register_token(%L, %s, %L)$$, (select id from t where k = 'bv'), (select n from t where k = 'v1'), repeat('b', 64)),
                     'TOKEN_MISMATCH', 'a version keeps its token');
select pg_temp.fails($$select public.mix_register_token(gen_random_uuid(), 1, repeat('c', 64))$$, 'TOKEN_NOT_FOUND', 'unknown order');
select pg_temp.ok((public.mix_order_by_token(repeat('a', 64))->>'id')::uuid = (select id from t where k = 'bv'), 'order found by token hash');
select pg_temp.ok((select last_used_at is not null from public.mix_access_tokens where token_hash = repeat('a', 64)), 'last use recorded');
select pg_temp.ok(public.mix_order_by_token(repeat('d', 64)) is null, 'unknown hash: nothing');
select public.mix_admin_link((select id from t where k = 'bv'), 'renew', 30, 'Tech');
select pg_temp.ok(public.mix_order_by_token(repeat('a', 64)) is null, 'old link stops working after renewal');
select pg_temp.ok((public.mix_link_nonce((select id from t where k = 'bv'))->>'version')::int = (select n::int + 1 from t where k = 'v1')
                  and (public.mix_link_nonce((select id from t where k = 'bv'))->>'nonce')
                      <> (select nonce from public.mix_access_tokens where order_id = (select id from t where k = 'bv') and version = (select n::int from t where k = 'v1')),
                  'new version gets a new nonce');
select public.mix_register_token((select id from t where k = 'bv'), (select n::int + 1 from t where k = 'v1'), repeat('e', 64));
select pg_temp.ok((public.mix_order_by_token(repeat('e', 64))->>'id')::uuid = (select id from t where k = 'bv'), 'new link works');
select pg_temp.fails(format($$insert into public.mix_access_tokens (order_id, version, nonce) values (%L, 99, 'short')$$, (select id from t where k = 'bv')),
                     'violates check constraint', 'nonce format enforced');

-- ---------- 3. details and file types ------------------------------------------------------
select public.mix_set_details((select id from t where k = 'bv'), '  Lil Test ', 'New Title');
select pg_temp.ok((select artist_name = 'Lil Test' and track_title = 'New Title' from public.mix_orders where id = (select id from t where k = 'bv')),
                  'artist name and track title saved (trimmed)');
select public.mix_set_details((select id from t where k = 'bv'), '', '');
select pg_temp.ok((select artist_name is null and track_title = 'New Title' from public.mix_orders where id = (select id from t where k = 'bv')),
                  'empty artist clears it; empty title keeps the previous one');
select pg_temp.fails(format($$select public.mix_set_details(%L, %L, null)$$, (select id from t where k = 'bv'), repeat('x', 101)),
                     'violates check constraint', 'artist name limited to 100 characters');

insert into t (k, id) values ('beat', pg_temp.upload((select id from t where k = 'bv'), 'beat'));
insert into t (k, id) values ('vox', pg_temp.upload((select id from t where k = 'bv'), 'backing_vocals', 'lead.wav'));
select public.mix_set_file_role((select id from t where k = 'bv'), (select id from t where k = 'vox'), 'lead_vocals', 'customer', false);
select pg_temp.ok((select slot = 'lead_vocals' from public.mix_order_files where id = (select id from t where k = 'vox')), 'customer corrects a file type');
select pg_temp.ok((select count(*) = 1 from public.mix_review_decisions where file_id = (select id from t where k = 'vox') and action = 'assign_role'
                    and before->>'slot' = 'backing_vocals' and after->>'slot' = 'lead_vocals' and actor = 'customer'),
                  'file type change audited (before / after)');
select pg_temp.fails(format($$select public.mix_set_file_role(%L, %L, 'instrument_stems', 'customer', false)$$, (select id from t where k = 'bv'), (select id from t where k = 'vox')),
                     'ORDER_INVALID_SLOT', 'Beat + Vocals cannot receive stem types');
select pg_temp.ok(public.mix_lifecycle((select id from t where k = 'bv')) = 'paid_awaiting_files', 'lifecycle: files uploaded, not submitted');
insert into t (k, id) values ('running', public.mix_start_file((select id from t where k = 'bv'), 'adlibs', 'ad.wav', 10, null, null, 'hash-ad'));
select pg_temp.ok(public.mix_lifecycle((select id from t where k = 'bv')) = 'upload_in_progress', 'lifecycle: upload in progress');
select public.mix_remove_file((select id from t where k = 'bv'), (select id from t where k = 'running'));

-- ---------- 4. analysis queue ---------------------------------------------------------------
select pg_temp.fails(format($$select public.mix_enqueue_analysis(%L, 'system')$$, (select id from t where k = 'bv')),
                     'ORDER_FILES_NOT_SUBMITTED', 'no analysis before submission');
select public.mix_submit_files((select id from t where k = 'bv'));
select pg_temp.ok(public.mix_lifecycle((select id from t where k = 'bv')) = 'awaiting_analysis', 'lifecycle: submitted, awaiting analysis');
insert into t (k, n) values ('job', (public.mix_enqueue_analysis((select id from t where k = 'bv'), 'customer')->>'id')::bigint);
select pg_temp.ok((select kind = 'role_validation' and status = 'queued' from public.mix_analysis_jobs where id = (select n from t where k = 'job')),
                  'Beat + Vocals queues role validation (no instrument classification)');
select pg_temp.ok((public.mix_enqueue_analysis((select id from t where k = 'bv'), 'customer')->>'created')::boolean = false,
                  'one active job per order');
select pg_temp.ok(not exists (select 1 from public.mix_review_decisions where order_id = (select id from t where k = 'bv') and action = 'reprocess'),
                  'customer submission is not a technician reprocess');

insert into t (k, n) values ('claim', (public.mix_claim_job('w1', 300)->>'id')::bigint);
select pg_temp.ok((select n from t where k = 'claim') = (select n from t where k = 'job'), 'worker claims the job');
select pg_temp.ok(public.mix_claim_job('w2', 300) is null, 'a leased job is not handed out twice');
select pg_temp.ok(public.mix_lifecycle((select id from t where k = 'bv')) = 'analysis_in_progress', 'lifecycle: analysis in progress');
select pg_temp.fails(format($$select public.mix_finish_job(%s, 'w2', true, '{}'::jsonb, null)$$, (select n from t where k = 'job')),
                     'JOB_NOT_LEASED', 'only the lease holder reports');
select public.mix_finish_job((select n from t where k = 'job'), 'w1', false, null, 'Drive timeout');
select pg_temp.ok((select status = 'queued' and attempts = 1 and run_after > now() + interval '100 seconds' and last_error = 'Drive timeout'
                     from public.mix_analysis_jobs where id = (select n from t where k = 'job')), 'failure: retried later with a delay');
select pg_temp.ok(public.mix_claim_job('w1', 300) is null, 'not due yet');
update public.mix_analysis_jobs set run_after = now() - interval '1 second' where id = (select n from t where k = 'job');
select pg_temp.ok((public.mix_claim_job('w1', 300)->>'attempts')::int = 2, 'retry claimed');
-- an expired lease makes the job available again
update public.mix_analysis_jobs set locked_until = now() - interval '1 second' where id = (select n from t where k = 'job');
select pg_temp.ok((select (j->>'id')::bigint = (select n from t where k = 'job') and jsonb_array_length(j->'files') = 2
                     from (select public.mix_claim_job('w3', 300) j) x), 'expired lease: another worker takes over, with the received files');
select pg_temp.fails(format($$select public.mix_finish_job(%s, 'w1', true, '{}'::jsonb, null)$$, (select n from t where k = 'job')),
                     'JOB_NOT_LEASED', 'the old worker can no longer report');
select public.mix_finish_job((select n from t where k = 'job'), 'w3', true, '{"needsReview": false}'::jsonb, null);
select pg_temp.ok(public.mix_lifecycle((select id from t where k = 'bv')) = 'files_received', 'lifecycle: analysed, nothing to review');

-- technician accepts the files -> ready for production -> in production -> completed
select public.mix_admin_check_file((select id from t where k = 'beat'), true, null, 'Tech');
select public.mix_admin_check_file((select id from t where k = 'vox'), true, null, 'Tech');
select pg_temp.fails(format($$select public.mix_admin_set_status(%L, 'in_production', null, 'Tech')$$, (select id from t where k = 'bv')),
                     'ORDER_BAD_TRANSITION', 'no production before files are confirmed');
select public.mix_admin_set_status((select id from t where k = 'bv'), 'files_received', null, 'Tech');
select pg_temp.ok(public.mix_lifecycle((select id from t where k = 'bv')) = 'ready_for_production', 'lifecycle: ready for production');
select pg_temp.fails(format($$select public.mix_admin_archive(%L, 'Tech')$$, (select id from t where k = 'bv')),
                     'ORDER_NOT_FINISHED', 'an unfinished paid order cannot be archived');
select public.mix_admin_set_status((select id from t where k = 'bv'), 'in_production', null, 'Tech');
select pg_temp.ok(public.mix_lifecycle((select id from t where k = 'bv')) = 'in_production', 'lifecycle: in production');
select pg_temp.fails(format($$select public.mix_set_file_role(%L, %L, 'beat', 'Tech', true)$$, (select id from t where k = 'bv'), (select id from t where k = 'vox')),
                     'ORDER_FILES_LOCKED', 'file types locked in production');
select public.mix_admin_set_status((select id from t where k = 'bv'), 'completed', 'https://drive.google.com/x', 'Tech');
select pg_temp.ok(public.mix_lifecycle((select id from t where k = 'bv')) = 'completed', 'lifecycle: completed');
select public.mix_admin_archive((select id from t where k = 'bv'), 'Tech');
select pg_temp.ok(public.mix_lifecycle((select id from t where k = 'bv')) = 'archived', 'lifecycle: archived');
select pg_temp.ok((select count(*) = 2 from public.mix_order_files where order_id = (select id from t where k = 'bv') and status = 'accepted'),
                  'archiving deletes nothing');
select pg_temp.ok(jsonb_path_exists(public.mix_admin_list2(100, true), '$[*] ? (@.id == $id)', jsonb_build_object('id', (select id from t where k = 'bv')))
                  and not jsonb_path_exists(public.mix_admin_list2(100, false), '$[*] ? (@.id == $id)', jsonb_build_object('id', (select id from t where k = 'bv'))),
                  'archived orders hidden from the default staff list');

-- ---------- 5. Full Stems: classification and review ----------------------------------------
insert into t (k, id) values ('st', pg_temp.paid_order('mix-stems'));
insert into t (k, id) values ('kick', pg_temp.upload((select id from t where k = 'st'), 'instrument_stems', 'Kick final.wav'));
insert into t (k, id) values ('gtr', pg_temp.upload((select id from t where k = 'st'), 'instrument_stems', 'lead 2.wav'));
insert into t (k, id) values ('lv', pg_temp.upload((select id from t where k = 'st'), 'vocal_stems', 'vox.wav'));
select public.mix_submit_files((select id from t where k = 'st'));
insert into t (k, n) values ('sjob', (public.mix_enqueue_analysis((select id from t where k = 'st'), 'system')->>'id')::bigint);
select pg_temp.ok((select kind = 'stem_classification' from public.mix_analysis_jobs where id = (select n from t where k = 'sjob')),
                  'Full Stems queues stem classification');
select public.mix_claim_job('inline', 120, (select n from t where k = 'sjob'));
select pg_temp.fails(format($$select public.mix_record_classification(%L, %s, 'kick', 'drums', 0.99, 0.9, '[]', 'baseline', false, 'auto', '{}')$$,
                            (select id from t where k = 'kick'), (select n from t where k = 'sjob')),
                     'AUTO_NEEDS_CALIBRATION', 'no automatic decision from an uncalibrated model');
select public.mix_record_classification((select id from t where k = 'kick'), (select n from t where k = 'sjob'), 'kick', 'drums', 0.9, 0.9, '[]', 'baseline', false, 'review', '{not_calibrated}');
select public.mix_record_classification((select id from t where k = 'gtr'), (select n from t where k = 'sjob'), 'electric_guitar', 'melodic', 0.23, 0,
                                        '[{"category":"synth_lead","score":0.23}]', 'baseline', false, 'unclassified', '{not_calibrated,ambiguous}');
select public.mix_record_classification((select id from t where k = 'lv'), (select n from t where k = 'sjob'), 'lead_vocal', 'vocals', 0.97, 0.5, '[]', 'calibrated-x', true, 'auto', '{}');
select public.mix_finish_job((select n from t where k = 'sjob'), 'inline', true, '{"needsReview": true}'::jsonb, null);
select pg_temp.ok(public.mix_lifecycle((select id from t where k = 'st')) = 'awaiting_technician_review', 'lifecycle: awaiting technician review');
select pg_temp.ok((select (x->>'toReview')::int = 2 from jsonb_array_elements(public.mix_admin_list2(100, false)) x where x->>'id' = (select id::text from t where k = 'st')),
                  'staff list counts suggestions to review (auto excluded)');

-- technician: approve the kick, correct the ambiguous file, override the auto one
select public.mix_decide_classification((select id from public.mix_classifications where file_id = (select id from t where k = 'kick') and superseded_at is null), 'approve', null, null, 'Tech');
select public.mix_decide_classification((select id from public.mix_classifications where file_id = (select id from t where k = 'gtr') and superseded_at is null), 'correct', 'synth_lead', 'melodic', 'Tech');
select pg_temp.fails(format($$select public.mix_decide_classification(%s, 'correct', 'BAD', 'drums', 'Tech')$$,
                            (select id from public.mix_classifications where file_id = (select id from t where k = 'lv') and superseded_at is null)),
                     'INVALID_CATEGORY', 'category format checked');
select public.mix_decide_classification((select id from public.mix_classifications where file_id = (select id from t where k = 'lv') and superseded_at is null), 'correct', 'backing_vocal', 'vocals', 'Tech');
select pg_temp.ok((select final_category = 'synth_lead' and status = 'corrected' and decided_by = 'Tech' from public.mix_classifications
                    where file_id = (select id from t where k = 'gtr') and superseded_at is null), 'correction stored');
select pg_temp.ok((select count(*) = 3 from public.mix_review_decisions where order_id = (select id from t where k = 'st') and action in ('approve', 'correct')),
                  'every manual decision audited');
select pg_temp.ok((select before->>'suggested' = 'electric_guitar' and after->>'category' = 'synth_lead' from public.mix_review_decisions
                    where file_id = (select id from t where k = 'gtr') and action = 'correct'), 'audit keeps suggestion and correction');
select pg_temp.ok(public.mix_lifecycle((select id from t where k = 'st')) = 'awaiting_technician_review', 'job said needsReview: still for the technician');

-- reprocess: a new job; new suggestions never overwrite technician decisions
insert into t (k, n) values ('rjob', (public.mix_enqueue_analysis((select id from t where k = 'st'), 'Tech')->>'id')::bigint);
select pg_temp.ok(exists (select 1 from public.mix_review_decisions where order_id = (select id from t where k = 'st') and action = 'reprocess' and actor = 'Tech'),
                  'technician reprocess audited');
select public.mix_claim_job('inline', 120, (select n from t where k = 'rjob'));
select pg_temp.ok((public.mix_record_classification((select id from t where k = 'gtr'), (select n from t where k = 'rjob'), 'electric_guitar', 'melodic', 0.5, 0.1,
                   '[]', 'baseline', false, 'unclassified', '{}')->>'recorded')::boolean = false, 'technician decision kept on reprocess');
select pg_temp.ok((select count(*) = 1 from public.mix_classifications where file_id = (select id from t where k = 'gtr')), 'no new suggestion row for a decided file');
select public.mix_finish_job((select n from t where k = 'rjob'), 'inline', true, '{"needsReview": false}'::jsonb, null);
select pg_temp.ok(public.mix_lifecycle((select id from t where k = 'st')) = 'files_received', 'all decided: files received');

-- a pending suggestion is replaced (history kept)
insert into t (k, id) values ('pad', pg_temp.upload((select id from t where k = 'st'), 'instrument_stems', 'pad.wav'));
select public.mix_record_classification((select id from t where k = 'pad'), null, 'synth_pad', 'melodic', 0.4, 0.1, '[]', 'baseline', false, 'unclassified', '{}');
select public.mix_record_classification((select id from t where k = 'pad'), null, 'strings', 'melodic', 0.45, 0.1, '[]', 'baseline', false, 'unclassified', '{}');
select pg_temp.ok((select count(*) = 2 and count(*) filter (where superseded_at is null) = 1 from public.mix_classifications where file_id = (select id from t where k = 'pad')),
                  'pending suggestion replaced, previous one kept as history');
select pg_temp.ok(public.mix_lifecycle((select id from t where k = 'st')) = 'awaiting_technician_review', 'a pending suggestion needs the technician');

-- ---------- 6. organised copies -----------------------------------------------------------------
select pg_temp.ok(public.mix_next_copy_index((select id from t where k = 'st'), 'KICK') = 1, 'first KICK copy is _01');
select pg_temp.ok((public.mix_register_copy((select id from t where k = 'st'), (select id from t where k = 'kick'), '02_DRUMS', 'KICK_01.wav', 'copy-1', 'Tech')->>'created')::boolean,
                  'copy registered');
select pg_temp.ok((select (r->>'created')::boolean = false and r->>'driveFileId' = 'copy-1' from
                    (select public.mix_register_copy((select id from t where k = 'st'), (select id from t where k = 'kick'), '02_DRUMS', 'KICK_02.wav', 'copy-2', 'Tech') r) x),
                  'no duplicate copy of the same file in the same folder');
select pg_temp.ok(public.mix_next_copy_index((select id from t where k = 'st'), 'KICK') = 2, 'next KICK copy is _02');
select pg_temp.ok(public.mix_next_copy_index((select id from t where k = 'st'), 'KIC') = 1, 'prefix match is exact (KIC is not KICK)');
select pg_temp.ok(public.mix_next_copy_index((select id from t where k = 'st'), 'KICK_LOOP') = 1, 'KICK_01 does not count for KICK_LOOP');
select pg_temp.ok(public.mix_next_copy_index((select id from t where k = 'st'), 'K_CK') = 1, 'underscore is not a wildcard');
select pg_temp.fails($$select public.mix_next_copy_index(gen_random_uuid(), 'KICK.*')$$, 'INVALID_NAME', 'copy prefix: letters, digits, _ only');
select pg_temp.ok(public.mix_find_copy((select id from t where k = 'kick'), '02_DRUMS')->>'destName' = 'KICK_01.wav', 'existing copy found');
select pg_temp.ok((select drive_file_id like 'drive_%' from public.mix_order_files where id = (select id from t where k = 'kick')),
                  'original file record untouched');
select pg_temp.fails(format($$select public.mix_register_copy(%L, %L, '2_drums', 'x.wav', 'copy-3', 'Tech')$$, (select id from t where k = 'st'), (select id from t where k = 'gtr')),
                     'violates check constraint', 'folder key format enforced');
select pg_temp.ok((public.mix_rename_copy((select id from public.mix_organized_copies where drive_file_id = 'copy-1'), 'KICK_MAIN.wav', 'Tech')->>'before') = 'KICK_01.wav',
                  'technician renames a copy');
select pg_temp.fails(format($$select public.mix_rename_copy(%s, '../x', 'Tech')$$, (select id from public.mix_organized_copies where drive_file_id = 'copy-1')),
                     'INVALID_NAME', 'unsafe names refused');
select pg_temp.ok(exists (select 1 from public.mix_review_decisions where action = 'rename' and before->>'name' = 'KICK_01.wav' and after->>'name' = 'KICK_MAIN.wav'),
                  'rename audited');
select public.mix_register_copy((select id from t where k = 'st'), (select id from t where k = 'gtr'), '04_MELODIC', 'GUITAR_ELECTRIC_01.wav', 'copy-g', 'Tech');
select pg_temp.ok((public.mix_relocate_copy((select id from public.mix_organized_copies where drive_file_id = 'copy-g'), '04_MELODIC', 'SYNTH_LEAD_01.wav', 'Tech')->>'destName') = 'SYNTH_LEAD_01.wav',
                  'corrected copy renamed in place');
select public.mix_register_copy((select id from t where k = 'st'), (select id from t where k = 'gtr'), '10_REVIEW', 'OTHER_01.wav', 'copy-r', 'Tech');
select pg_temp.fails(format($$select public.mix_relocate_copy(%s, '10_REVIEW', 'X.wav', 'Tech')$$, (select id from public.mix_organized_copies where drive_file_id = 'copy-g')),
                     'COPY_EXISTS', 'a file keeps one copy per folder when moved');
select pg_temp.ok(exists (select 1 from public.mix_review_decisions where action = 'rename' and before->>'name' = 'GUITAR_ELECTRIC_01.wav' and after->>'folder' = '04_MELODIC'),
                  'move / rename audited with folder');
select pg_temp.ok(public.mix_set_subfolder((select id from t where k = 'st'), '02_DRUMS', 'folder-a') = 'folder-a'
              and public.mix_set_subfolder((select id from t where k = 'st'), '02_DRUMS', 'folder-b') = 'folder-a', 'first folder id wins');
select pg_temp.fails(format($$select public.mix_set_subfolder(%L, 'x', 'f')$$, (select id from t where k = 'st')), 'INVALID_FOLDER', 'folder keys checked');
select pg_temp.ok(public.mix_set_originals_folder((select id from t where k = 'st'), 'orig-1') = 'orig-1'
              and public.mix_set_originals_folder((select id from t where k = 'st'), 'orig-2') = 'orig-1', 'originals folder set once');

-- ---------- 7. staff file types, analysis metadata, extras ----------------------------------------
select public.mix_set_file_role((select id from t where k = 'st'), (select id from t where k = 'lv'), 'instrument_stems', 'Tech', true);
select pg_temp.ok((select production_status = 'awaiting_files' from public.mix_orders where id = (select id from t where k = 'st')),
                  'a required type left empty reopens the submission');
select pg_temp.fails(format($$select public.mix_set_file_role(%L, %L, 'vocal_stems', 'customer', false)$$, (select id from t where k = 'st'), gen_random_uuid()),
                     'ORDER_FILE_NOT_FOUND', 'unknown file refused');
select public.mix_save_file_analysis((select id from t where k = 'st'), (select id from t where k = 'kick'), 'browser', 'mrkll-audio-1', '{"header":{"sampleRate":44100}}', '{clipping}');
select public.mix_save_file_analysis((select id from t where k = 'st'), (select id from t where k = 'kick'), 'browser', 'mrkll-audio-1', '{"header":{"sampleRate":48000}}', '{}');
select pg_temp.ok((select count(*) = 1 and bool_and(metadata->'header'->>'sampleRate' = '48000') from public.mix_file_analysis where file_id = (select id from t where k = 'kick')),
                  'one analysis row per source, replaced on re-analysis');
select pg_temp.fails(format($$select public.mix_save_file_analysis(%L, %L, 'browser', 'a', '{}', '{}')$$, (select id from t where k = 'bv'), (select id from t where k = 'kick')),
                     'ORDER_FILE_NOT_FOUND', 'analysis only for a file of that order');
select pg_temp.fails(format($$select public.mix_save_file_analysis(%L, %L, 'browser', 'a', %L::jsonb, '{}')$$, (select id from t where k = 'st'), (select id from t where k = 'kick'),
                            jsonb_build_object('x', repeat('y', 20000))), 'violates check constraint', 'analysis metadata size limited');
select pg_temp.ok((select e ? 'lifecycle' and e ? 'classifications' and e ? 'copies' and e ? 'jobs' and e ? 'decisions'
                          and jsonb_array_length(e->'copies') = 3 and jsonb_array_length(e->'analysis') = 1
                     from (select public.mix_order_extras((select id from t where k = 'st')) e) x), 'staff extras');

-- ---------- 8. Mastering and packages ------------------------------------------------------------
insert into t (k, id) values ('ma', pg_temp.paid_order('master'));
insert into t (k, id) values ('mm', pg_temp.paid_order('mixmaster-stems'));
insert into t (k, id) values ('mmbv', pg_temp.paid_order('mixmaster-bv'));
select pg_temp.upload((select id from t where k = 'ma'), 'stereo_mix');
select pg_temp.fails(format($$select public.mix_submit_files(%L)$$, (select id from t where k = 'mm')), 'ORDER_FILES_MISSING', 'package keeps its mixing requirements');
select pg_temp.upload((select id from t where k = 'mm'), 'instrument_stems');
select pg_temp.upload((select id from t where k = 'mm'), 'vocal_stems');
select pg_temp.upload((select id from t where k = 'mmbv'), 'beat');
select pg_temp.upload((select id from t where k = 'mmbv'), 'lead_vocals');
select public.mix_submit_files(id) from t where k in ('ma', 'mm', 'mmbv');
select pg_temp.ok((select string_agg(public.mix_enqueue_analysis(id, 'system')->>'kind', ',' order by k) from t where k in ('ma', 'mm', 'mmbv'))
                  = 'master_validation,stem_classification,role_validation',
                  'Mastering validates; packages follow their mixing product');
select pg_temp.fails(format($$select public.mix_start_file(%L, 'instrument_stems', 'x.wav', 10, null, null, 'h')$$, (select id from t where k = 'ma')),
                     'ORDER_INVALID_SLOT', 'Mastering accepts no stems');

-- ---------- 9. payment states ----------------------------------------------------------------------
insert into t (k, id) values ('unpaid', (public.mix_create_order('master', 'Bo', 'bo@example.com', null, null, null)->>'id')::uuid);
select pg_temp.ok(public.mix_lifecycle((select id from t where k = 'unpaid')) = 'pending_payment', 'lifecycle: pending payment');
select pg_temp.fails(format($$select public.mix_link_nonce(%L)$$, gen_random_uuid()), 'ORDER_NOT_FOUND', 'no link for an unknown order');
select public.mix_set_details((select id from t where k = 'unpaid'), 'Bo Artist', null);
select pg_temp.ok((select artist_name = 'Bo Artist' from public.mix_orders where id = (select id from t where k = 'unpaid')), 'details at order creation (unpaid)');
select public.mix_attach_session((select id from t where k = 'unpaid'), 'cs_unpaid');
select public.mix_release('cs_unpaid', 'expired');
select pg_temp.ok(public.mix_lifecycle((select id from t where k = 'unpaid')) = 'cancelled', 'lifecycle: expired checkout is cancelled');
select pg_temp.fails(format($$select public.mix_set_details(%L, 'x', null)$$, (select id from t where k = 'unpaid')), 'ORDER_NOT_PAID', 'no changes after expiry');
select public.mix_admin_archive((select id from t where k = 'unpaid'), 'Tech');
select pg_temp.ok(public.mix_lifecycle((select id from t where k = 'unpaid')) = 'archived', 'expired orders can be archived');
select public.mix_record_refund((select stripe_payment_intent_id from public.mix_orders where id = (select id from t where k = 'ma')), true);
select pg_temp.ok(public.mix_lifecycle((select id from t where k = 'ma')) = 'refunded', 'lifecycle: refunded');
select pg_temp.fails(format($$select public.mix_enqueue_analysis(%L, 'Tech')$$, (select id from t where k = 'ma')), 'ORDER_NOT_PAID', 'no analysis for a refunded order');
update public.mix_orders set status = 'needs_review' where id = (select id from t where k = 'mmbv');
select pg_temp.ok(public.mix_lifecycle((select id from t where k = 'mmbv')) = 'payment_review', 'lifecycle: payment under review');

-- ---------- 10. privileges ------------------------------------------------------------------------------
reset role;
select pg_temp.ok(not has_function_privilege('anon', 'public.mix_order_by_token(text)', 'execute')
              and not has_function_privilege('authenticated', 'public.mix_link_nonce(uuid)', 'execute')
              and not has_function_privilege('anon', 'public.mix_claim_job(text, int, bigint)', 'execute')
              and not has_function_privilege('anon', 'public.mix_decide_classification(bigint, text, text, text, text)', 'execute')
              and not has_function_privilege('authenticated', 'public.mix_order_extras(uuid)', 'execute')
              and has_function_privilege('service_role', 'public.mix_order_by_token(text)', 'execute')
              and has_function_privilege('service_role', 'public.mix_new_reference()', 'execute'),
                  'portal functions only for the server key');
select pg_temp.ok(not has_table_privilege('anon', 'public.mix_access_tokens', 'select')
              and not has_table_privilege('authenticated', 'public.mix_classifications', 'select')
              and not has_table_privilege('anon', 'public.mix_file_analysis', 'select'), 'portal tables not readable with a public key');
select pg_temp.ok(has_table_privilege('service_role', 'public.mix_review_decisions', 'insert')
              and not has_table_privilege('service_role', 'public.mix_review_decisions', 'update')
              and not has_table_privilege('service_role', 'public.mix_review_decisions', 'delete')
              and not has_table_privilege('service_role', 'public.mix_organized_copies', 'delete')
              and not has_table_privilege('service_role', 'public.mix_classifications', 'delete'),
                  'audit append-only; nothing deletable by the API');
select pg_temp.ok((select bool_and(relrowsecurity) from pg_class where oid in ('public.mix_access_tokens'::regclass, 'public.mix_file_analysis'::regclass,
                   'public.mix_analysis_jobs'::regclass, 'public.mix_classifications'::regclass, 'public.mix_review_decisions'::regclass,
                   'public.mix_organized_copies'::regclass)), 'RLS enabled on all portal tables');

-- Personal data minimisation: artist_name goes with the other details of a
-- never-paid order; a paid order keeps it.
insert into t (k, id) values ('purge_unpaid', (public.mix_create_order('master', 'Cy', 'cy@example.com', null, null, null)->>'id')::uuid);
select public.mix_set_details((select id from t where k = 'purge_unpaid'), 'Cy Artist', null);
update public.mix_orders set created_at = now() - interval '40 days', status = 'expired' where id = (select id from t where k = 'purge_unpaid');
update public.mix_orders set artist_name = 'Paid Artist' where id = (select id from t where k = 'bv');
select public.mix_purge_personal_data();
select pg_temp.ok((select artist_name is null and customer_email is null and anonymised_at is not null from public.mix_orders
                    where id = (select id from t where k = 'purge_unpaid')), 'purge: never-paid order loses artist name too');
select pg_temp.ok((select artist_name = 'Paid Artist' from public.mix_orders where id = (select id from t where k = 'bv')),
                  'purge: paid order untouched');
select pg_temp.ok(not has_function_privilege('anon', 'public.mix_purge_personal_data(interval, interval)', 'execute'),
                  'purge still service_role only');
select pg_temp.ok(not exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
                              where n.nspname = 'public' and c.relkind = 'S' and c.relname like 'mix\_%'
                                and (has_sequence_privilege('anon', c.oid, 'usage') or has_sequence_privilege('authenticated', c.oid, 'usage')
                                     or has_sequence_privilege('anon', c.oid, 'update') or has_sequence_privilege('authenticated', c.oid, 'update'))),
                  'no mix sequence usable with a public key');
select pg_temp.ok(exists (select 1 from pg_indexes where indexname = 'mix_organized_copies_order_idx'), 'copies indexed by order');

rollback;

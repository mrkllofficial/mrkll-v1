-- =====================================================================
-- Final staging inspection (READ-ONLY) after migrations 1-13 and 15.
--
-- Run only through the protected workflow: supabase/inspect/ files run in
-- a read-only session and apply nothing. The repository and its Actions
-- logs are public, so NO personal or payment data is returned: only
-- schema fingerprints, configuration, catalogue prices and row COUNTS.
--
-- 1. schema: one line per object of schema public (table, column,
--    constraint, index, function, trigger, RLS flag) with an md5 of its
--    definition. The same query on a local database built from the same
--    reviewed files gives the same lines: any difference is a change not
--    made by the migrations.
-- 1b. recognised Supabase object: public.rls_auto_enable() and its event
--    trigger ensure_rls (Supabase dashboard option "Automatically enable
--    RLS on new tables"; investigated read-only on 2026-12-15 and kept
--    unchanged by decision). It is not created by the migrations, so it
--    is left out of the section-1 fingerprint and of the section-2 list
--    (by exact signature, nothing else), and checked here property by
--    property against the state found: code, return type, language,
--    owner, SECURITY DEFINER, search_path, volatility, privileges, event,
--    tags, enabled flag. Any change reads CHANGED, absence MISSING.
-- 2. access: any privilege of anon / authenticated on public tables or
--    functions (expected: none), and the policies.
-- 3. code: every database function the API calls must exist.
-- 4. catalogue: Recording + Mix & Master prices against the approved
--    catalogue (launch prices, migration 16; the net part, kept for
--    bookkeeping only, derived from the total).
-- 5. configuration: settings, opening hours, packages, start times,
--    holidays and closures.
-- 6. data: row counts only.
-- =====================================================================
begin;

-- 1. schema fingerprint
with objs as (
  select 'table' as kind, c.relname as name, md5(c.relkind::text || c.relrowsecurity::text || c.relforcerowsecurity::text) as fp
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relkind in ('r', 'p')
  union all
  select 'column', c.relname || '.' || a.attname,
         md5(format_type(a.atttypid, a.atttypmod) || a.attnotnull::text || coalesce(pg_get_expr(d.adbin, d.adrelid), '') || a.attgenerated::text)
    from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
    left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
   where n.nspname = 'public' and c.relkind in ('r', 'p') and a.attnum > 0 and not a.attisdropped
  union all
  select 'constraint', c.relname || '.' || k.conname, md5(pg_get_constraintdef(k.oid))
    from pg_constraint k join pg_class c on c.oid = k.conrelid join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public'
  union all
  select 'index', i.indexname, md5(i.indexdef) from pg_indexes i where i.schemaname = 'public'
  union all
  select 'function', p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
         md5(p.prosrc || p.prorettype::regtype::text || p.provolatile::text || p.prosecdef::text || coalesce(array_to_string(p.proconfig, ','), ''))
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
     and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
     -- the one recognised Supabase object, checked in full in section 1b
     and p.oid is distinct from to_regprocedure('public.rls_auto_enable()')
  union all
  select 'trigger', c.relname || '.' || t.tgname, md5(pg_get_triggerdef(t.oid))
    from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and not t.tgisinternal
)
select kind, count(*) as objects, md5(string_agg(name || ':' || fp, '|' order by name)) as fingerprint
  from objs group by kind
union all
select 'ALL', count(*), md5(string_agg(kind || ':' || name || ':' || fp, '|' order by kind, name)) from objs
order by 1;

with objs as (
  select 'table' as kind, c.relname as name, md5(c.relkind::text || c.relrowsecurity::text || c.relforcerowsecurity::text) as fp
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relkind in ('r', 'p')
  union all
  select 'column', c.relname || '.' || a.attname,
         md5(format_type(a.atttypid, a.atttypmod) || a.attnotnull::text || coalesce(pg_get_expr(d.adbin, d.adrelid), '') || a.attgenerated::text)
    from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
    left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
   where n.nspname = 'public' and c.relkind in ('r', 'p') and a.attnum > 0 and not a.attisdropped
  union all
  select 'constraint', c.relname || '.' || k.conname, md5(pg_get_constraintdef(k.oid))
    from pg_constraint k join pg_class c on c.oid = k.conrelid join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public'
  union all
  select 'index', i.indexname, md5(i.indexdef) from pg_indexes i where i.schemaname = 'public'
  union all
  select 'function', p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
         md5(p.prosrc || p.prorettype::regtype::text || p.provolatile::text || p.prosecdef::text || coalesce(array_to_string(p.proconfig, ','), ''))
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
     and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
     -- the one recognised Supabase object, checked in full in section 1b
     and p.oid is distinct from to_regprocedure('public.rls_auto_enable()')
  union all
  select 'trigger', c.relname || '.' || t.tgname, md5(pg_get_triggerdef(t.oid))
    from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and not t.tgisinternal
)
select kind, name, left(fp, 12) as fp from objs order by kind, name;

-- 1b. recognised Supabase object: public.rls_auto_enable() + ensure_rls.
--     Expected values = the state found on staging on 2026-12-15 (code
--     identical to the Supabase dashboard template). OK = unchanged,
--     CHANGED = any difference, MISSING = not there.
with fn as (
  select p.oid, p.prosrc, p.prorettype, p.prolang, p.proowner, p.prosecdef,
         p.proconfig, p.provolatile, p.proacl
    from pg_proc p
   where p.oid = to_regprocedure('public.rls_auto_enable()')
), et as (
  select e.* from pg_event_trigger e where e.evtname = 'ensure_rls'
), checks(sort, object, property, expected, actual) as (
  select 1, 'function public.rls_auto_enable()', 'exists', 'yes',
         case when exists (select 1 from fn) then 'yes' end
  union all
  select 2, 'function public.rls_auto_enable()', 'code (md5 of body)', 'c44fb229ea8a6b0afd04a0a33261c16c',
         (select md5(prosrc) from fn)
  union all
  select 3, 'function public.rls_auto_enable()', 'returns', 'event_trigger',
         (select format_type(prorettype, null) from fn)
  union all
  select 4, 'function public.rls_auto_enable()', 'language', 'plpgsql',
         (select l.lanname::text from fn join pg_language l on l.oid = fn.prolang)
  union all
  select 5, 'function public.rls_auto_enable()', 'owner', 'postgres',
         (select pg_get_userbyid(proowner)::text from fn)
  union all
  select 6, 'function public.rls_auto_enable()', 'security definer', 'true',
         (select prosecdef::text from fn)
  union all
  select 7, 'function public.rls_auto_enable()', 'settings', 'search_path=pg_catalog',
         (select coalesce(array_to_string(proconfig, ', '), '') from fn)
  union all
  select 8, 'function public.rls_auto_enable()', 'volatility', 'v',
         (select provolatile::text from fn)
  union all
  select 9, 'function public.rls_auto_enable()', 'privileges (ACL)', '(default: PUBLIC can execute)',
         (select coalesce(proacl::text, '(default: PUBLIC can execute)') from fn)
  union all
  select 10, 'function public.rls_auto_enable()', 'event triggers calling it', '1',
         case when exists (select 1 from fn) then
           (select count(*)::text from pg_event_trigger e join fn on fn.oid = e.evtfoid) end
  union all
  select 11, 'event trigger ensure_rls', 'exists', 'yes',
         case when exists (select 1 from et) then 'yes' end
  union all
  select 12, 'event trigger ensure_rls', 'function', 'public.rls_auto_enable()',
         (select case when evtfoid = to_regprocedure('public.rls_auto_enable()')
                      then 'public.rls_auto_enable()' else evtfoid::regprocedure::text end from et)
  union all
  select 13, 'event trigger ensure_rls', 'event', 'ddl_command_end',
         (select evtevent::text from et)
  union all
  select 14, 'event trigger ensure_rls', 'tags', 'CREATE TABLE, CREATE TABLE AS, SELECT INTO',
         (select array_to_string(evttags, ', ') from et)
  union all
  select 15, 'event trigger ensure_rls', 'enabled (O = on)', 'O',
         (select evtenabled::text from et)
  union all
  select 16, 'event trigger ensure_rls', 'owner', 'postgres',
         (select pg_get_userbyid(evtowner)::text from et)
)
select object, property, expected, coalesce(actual, '(none)') as actual,
       case when actual is null then 'MISSING'
            when actual = expected then 'OK'
            else 'CHANGED' end as result
  from checks
 order by sort;

-- 2. access: anon / authenticated privileges (expected: none) and policies
select 'table' as object_kind, c.relname as object, r.role,
       has_table_privilege(r.role, c.oid, 'select') as can_select,
       has_table_privilege(r.role, c.oid, 'insert') as can_insert,
       has_table_privilege(r.role, c.oid, 'update') as can_update,
       has_table_privilege(r.role, c.oid, 'delete') as can_delete
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  cross join (values ('anon'), ('authenticated')) r(role)
 where n.nspname = 'public' and c.relkind in ('r', 'p', 'v')
   and exists (select 1 from pg_roles where rolname = r.role)
   and (has_table_privilege(r.role, c.oid, 'select') or has_table_privilege(r.role, c.oid, 'insert')
        or has_table_privilege(r.role, c.oid, 'update') or has_table_privilege(r.role, c.oid, 'delete'))
union all
select 'function', p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')', r.role, null, null, null, null
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  cross join (values ('anon'), ('authenticated')) r(role)
 where n.nspname = 'public' and exists (select 1 from pg_roles where rolname = r.role)
   and p.oid is distinct from to_regprocedure('public.rls_auto_enable()')  -- section 1b
   and has_function_privilege(r.role, p.oid, 'execute');

select count(*) filter (where c.relrowsecurity) as public_tables_with_rls,
       count(*) as public_tables,
       (select count(*) from pg_policies where schemaname = 'public') as policies,
       (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
         where n.nspname = 'public' and exists (select 1 from pg_roles where rolname = 'service_role')
           and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
           and not has_function_privilege('service_role', p.oid, 'execute')) as functions_service_role_cannot_run
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'public' and c.relkind in ('r', 'p');

-- 3. code <-> database: every function the API calls (api/_lib/db.js,
--    api/_lib/order-rpc.js) exists
select f as missing_function_called_by_the_api
  from unnest(array[
    'admin_cancel_entry', 'admin_list_agenda', 'admin_recent_audit', 'admin_save_entry', 
    'attach_checkout_session', 'begin_stripe_event', 'claim_notification', 'complete_notification', 
    'confirm_booking', 'create_booking_hold', 'finish_stripe_event', 'get_availability', 
    'get_booking_details', 'get_occupancy', 'mix_admin_archive', 'mix_admin_cancel_manual', 
    'mix_admin_check_file', 'mix_admin_events', 'mix_admin_link', 'mix_admin_list', 'mix_admin_list2', 
    'mix_admin_set_status', 'mix_attach_session', 'mix_claim_job', 'mix_complete_file', 
    'mix_confirm_request', 'mix_create_order', 'mix_decide_classification', 'mix_enqueue_analysis', 
    'mix_file_by_session', 'mix_find_by_session', 'mix_find_copy', 'mix_finish_job', 'mix_get_order', 
    'mix_lifecycle', 'mix_link_nonce', 'mix_mark_paid', 'mix_next_copy_index', 'mix_order_by_token', 
    'mix_order_extras', 'mix_record_classification', 'mix_record_refund', 'mix_register_copy', 
    'mix_register_token', 'mix_release', 'mix_relocate_copy', 'mix_remove_file', 'mix_rename_copy', 
    'mix_save_file_analysis', 'mix_save_notes', 'mix_set_details', 'mix_set_file_role', 
    'mix_set_folder', 'mix_set_originals_folder', 'mix_set_subfolder', 'mix_start_file', 
    'mix_submit_files', 'record_refund', 'release_hold', 'request_admin_list', 
    'request_confirm_booking', 'request_create', 'request_get', 'request_set_status'
  ]) f
 where not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                    where n.nspname = 'public' and p.proname = f);

-- 4. catalogue (final cents; bookkeeping net part = round(total / 1.21))
select 'recording' as line, v.id, p.price_cents as stored_total, v.total as approved_total,
       round(p.price_cents * 10000.0 / 12100)::int as net, p.price_cents - round(p.price_cents * 10000.0 / 12100)::int as vat,
       p.active, case when p.price_cents = v.total then 'OK' else 'MISMATCH' end as result
  from (values ('starter', 6900), ('pro', 12900), ('legend', 17900)) v(id, total)
  left join public.packages p on p.id = v.id
union all
select 'mix', v.id, s.gross_cents, v.total, s.net_cents, s.gross_cents - s.net_cents, s.active,
       case when s.gross_cents = v.total and s.vat_bps = 2100
                 and s.net_cents = round(v.total * 10000.0 / 12100)::int then 'OK' else 'MISMATCH' end
  from (values ('mix-bv', 8900), ('mix-stems', 14900), ('master', 4900), ('mixmaster-bv', 11900), ('mixmaster-stems', 17900)) v(id, total)
  left join public.mix_services s on s.id = v.id
order by 1, 2;

-- 5. configuration
select timezone, buffer_minutes, min_notice_hours, max_advance_days, checkout_expiry_minutes, hold_minutes, max_active_holds_per_ip
  from public.studio_settings;
select weekday, opens_at, closes_at from public.opening_hours order by weekday;
select id, name, duration_minutes, price_cents, currency, active, sort_order from public.packages order by sort_order, id;
select package_id, string_agg(to_char(start_time, 'HH24:MI'), ' ' order by start_time) as start_times
  from public.package_start_times group by package_id order by package_id;
select kind, count(*) as periods,
       to_char(min(lower(period)) at time zone 'Europe/Madrid', 'YYYY-MM-DD') as first_day,
       to_char(max(lower(period)) at time zone 'Europe/Madrid', 'YYYY-MM-DD') as last_day
  from public.blackout_periods group by kind order by kind;
select kind, to_char(lower(period) at time zone 'Europe/Madrid', 'YYYY-MM-DD') as day,
       round(extract(epoch from upper(period) - lower(period)) / 3600) as hours, reason
  from public.blackout_periods order by lower(period);

-- 6. data: counts only
select (select count(*) from public.bookings)            as bookings,
       (select count(*) from public.booking_requests)    as booking_requests,
       (select count(*) from public.mix_orders)          as mix_orders,
       (select count(*) from public.mix_orders where status = 'paid') as mix_orders_paid,
       (select count(*) from public.mix_orders where payment_method = 'manual' and (status = 'paid' or paid_at is not null or amount_paid_cents is not null)) as manual_orders_with_payment,
       (select count(*) from public.mix_order_files)     as mix_files,
       (select count(*) from public.mix_access_tokens)   as upload_links,
       (select count(*) from public.admin_audit_log)     as staff_audit_rows,
       (select count(*) from public.stripe_events)       as stripe_events,
       (select count(*) from public.email_notifications) as email_notifications,
       (select count(*) from public.payment_refunds)     as refunds;

commit;

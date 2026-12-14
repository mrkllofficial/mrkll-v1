-- =====================================================================
-- Read-only investigation of public.rls_auto_enable() on staging.
--
-- The final inspection found this function in schema public: it is not
-- created by any migration of this repository. This file only READS the
-- catalogue (pg_proc, pg_event_trigger, pg_depend, ...) to document where
-- it comes from, what it does, who can run it and what refers to it. It
-- does not call the function and changes nothing (the workflow runs
-- supabase/inspect/ files in a read-only session).
--
-- No personal or payment data: only object definitions, role names and
-- privilege flags.
-- =====================================================================
begin;

-- 1. The function itself: signature, language, return type, owner,
--    SECURITY DEFINER, search_path, volatility, privileges, comment.
select p.oid::regprocedure::text                       as function,
       l.lanname                                       as language,
       format_type(p.prorettype, null)                 as returns,
       pg_get_userbyid(p.proowner)                     as owner,
       p.prosecdef                                     as security_definer,
       coalesce(array_to_string(p.proconfig, ', '), '') as settings,
       p.provolatile                                   as volatility,
       coalesce(p.proacl::text, '(default: PUBLIC can execute)') as acl,
       coalesce(obj_description(p.oid, 'pg_proc'), '') as comment
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  join pg_language l on l.oid = p.prolang
 where n.nspname = 'public' and p.proname = 'rls_auto_enable';

-- 2. Full source code.
select pg_get_functiondef(p.oid) as definition
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public' and p.proname = 'rls_auto_enable';

-- 3. Who can execute it (effective privilege, including through PUBLIC).
select r.role,
       has_function_privilege(r.role, p.oid, 'execute') as can_execute
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  cross join (values ('anon'), ('authenticated'), ('service_role'),
                     ('authenticator'), ('postgres')) as r(role)
 where n.nspname = 'public' and p.proname = 'rls_auto_enable'
   and exists (select 1 from pg_roles where rolname = r.role);

-- 4. Event triggers in the database (which one fires this function, on
--    which events and tags, enabled or not, owner).
select e.evtname                         as event_trigger,
       e.evtevent                        as event,
       e.evtfoid::regprocedure::text     as function,
       e.evtenabled                      as enabled,  -- O = on, D = disabled, R = replica, A = always
       coalesce(array_to_string(e.evttags, ', '), '(all)') as tags,
       pg_get_userbyid(e.evtowner)       as owner
  from pg_event_trigger e
 order by e.evtname;

-- 5. Origin: dependencies recorded by PostgreSQL. deptype 'e' = member of
--    an extension; 'n'/'a' = normal/automatic dependency.
select 'function depends on' as direction,
       d.deptype,
       pg_describe_object(d.refclassid, d.refobjid, d.refobjsubid) as other_object
  from pg_depend d
  join pg_proc p on p.oid = d.objid and d.classid = 'pg_proc'::regclass
  join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public' and p.proname = 'rls_auto_enable'
union all
select 'depends on the function',
       d.deptype,
       pg_describe_object(d.classid, d.objid, d.objsubid)
  from pg_depend d
  join pg_proc p on p.oid = d.refobjid and d.refclassid = 'pg_proc'::regclass
  join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public' and p.proname = 'rls_auto_enable'
 order by 1, 3;

-- 6. Installed extensions (to rule out an extension as the origin).
select extname, extversion, extnamespace::regnamespace::text as schema
  from pg_extension order by extname;

-- 7. References elsewhere: other functions whose body mentions it, table
--    triggers that call it, views, policies.
select 'function body' as kind, p.oid::regprocedure::text as object
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
 where p.proname <> 'rls_auto_enable'
   and n.nspname not in ('pg_catalog', 'information_schema')
   and p.prosrc ilike '%rls_auto_enable%'
union all
select 'table trigger', t.tgname || ' on ' || t.tgrelid::regclass::text
  from pg_trigger t join pg_proc p on p.oid = t.tgfoid
 where p.proname = 'rls_auto_enable'
union all
select 'view', c.oid::regclass::text
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where c.relkind in ('v', 'm') and n.nspname not in ('pg_catalog', 'information_schema')
   and pg_get_viewdef(c.oid) ilike '%rls_auto_enable%'
union all
select 'policy', pol.polname || ' on ' || pol.polrelid::regclass::text
  from pg_policy pol
 where coalesce(pg_get_expr(pol.polqual, pol.polrelid), '') ilike '%rls_auto_enable%'
    or coalesce(pg_get_expr(pol.polwithcheck, pol.polrelid), '') ilike '%rls_auto_enable%';

-- 8. Why anon / authenticated have EXECUTE: default privileges for new
--    functions in schema public (Supabase grants them by default).
select pg_get_userbyid(d.defaclrole)            as created_by_role,
       coalesce(d.defaclnamespace::regnamespace::text, '(all schemas)') as schema,
       d.defaclobjtype                           as object_type,  -- f = functions
       d.defaclacl::text                         as default_acl
  from pg_default_acl d
 where d.defaclobjtype = 'f'
 order by 1, 2;

-- 9. Is it reachable through the API? PostgREST exposes functions of the
--    schemas listed in the authenticator role setting pgrst.db_schemas
--    (if set) and cannot call a function returning event_trigger.
select r.rolname, coalesce(array_to_string(s.setconfig, ', '), '') as settings
  from pg_roles r
  left join pg_db_role_setting s on s.setrole = r.oid
 where r.rolname = 'authenticator';

-- 10. RLS state of public tables (the function's purpose), for context.
select count(*) as public_tables,
       count(*) filter (where c.relrowsecurity) as with_rls
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'public' and c.relkind in ('r', 'p');

commit;

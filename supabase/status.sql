-- =====================================================================
-- MRKLL Studios — Setup status (READ-ONLY: changes nothing)
-- Shows which setup steps are applied and whether security is intact.
-- Run it any time AFTER migration 1 (it reads the booking tables).
-- =====================================================================

with
m1_tables(t) as (
  values ('studio_settings'), ('opening_hours'), ('packages'), ('package_start_times'),
         ('blackout_periods'), ('bookings'), ('stripe_events')
),
m1_functions(f) as (
  values ('public.touch_updated_at()'), ('public.new_booking_reference()'), ('public.bookings_fill_defaults()'),
         ('public.slot_is_free(timestamptz, timestamptz, timestamptz)'), ('public.package_slots(text, date, date)'),
         ('public.get_availability(text, date, date)'), ('public.create_booking_hold(text, date, time, text, text)'),
         ('public.attach_checkout_session(uuid, text)'), ('public.confirm_booking(uuid, text, text, int, text, text, text, text)'),
         ('public.release_hold(uuid, text, text, text)'), ('public.mark_booking_refunded(text)'),
         ('public.mark_booking_email_sent(uuid, text)'), ('public.expire_stale_holds()'), ('public.purge_stale_hold_data(interval)')
),
rows(n, step, status, detail) as (
  select 1, 'migration 1: tables (7)',
         case (select count(*) from m1_tables where to_regclass('public.' || t) is not null)
              when 7 then 'APPLIED' when 0 then 'NOT APPLIED' else 'INCOMPLETE' end,
         (select count(*)::text || '/7' from m1_tables where to_regclass('public.' || t) is not null)
  union all
  select 2, 'migration 1: functions (14)',
         case (select count(*) from m1_functions where to_regprocedure(f) is not null)
              when 14 then 'APPLIED' when 0 then 'NOT APPLIED' else 'INCOMPLETE' end,
         (select count(*)::text || '/14' from m1_functions where to_regprocedure(f) is not null)
  union all
  select 3, 'migration 1: overlap rule (bookings_no_overlap)',
         case when exists (select 1 from pg_constraint where conname = 'bookings_no_overlap' and contype = 'x')
              then 'APPLIED' else 'MISSING' end, null
  union all
  select 4, 'security: RLS on migration-1 tables',
         case when (select count(*) from m1_tables e join pg_class c on c.oid = to_regclass('public.' || e.t) where c.relrowsecurity) = 7
              then 'OK' else 'CHECK' end,
         (select count(*)::text || '/7 with RLS' from m1_tables e join pg_class c on c.oid = to_regclass('public.' || e.t) where c.relrowsecurity)
  union all
  select 5, 'security: anon/authenticated have no table access',
         case when exists (
           select 1 from m1_tables cross join (values ('anon'), ('authenticated')) r(role)
           cross join (values ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE')) p(priv)
           where to_regclass('public.' || t) is not null and has_table_privilege(r.role, 'public.' || t, p.priv))
         then 'EXPOSED' else 'OK' end, null
  union all
  select 6, 'security: anon/authenticated cannot run functions',
         case when exists (
           select 1 from m1_functions cross join (values ('anon'), ('authenticated')) r(role)
           where to_regprocedure(f) is not null and has_function_privilege(r.role, f, 'EXECUTE'))
         then 'EXPOSED' else 'OK' end, null
  union all
  select 7, 'security: service_role can use tables and functions',
         case when exists (
                select 1 from m1_tables where to_regclass('public.' || t) is not null
                and not has_table_privilege('service_role', 'public.' || t, 'SELECT'))
              or exists (
                select 1 from m1_functions where to_regprocedure(f) is not null
                and f not in ('public.touch_updated_at()', 'public.bookings_fill_defaults()', 'public.new_booking_reference()')
                and not has_function_privilege('service_role', f, 'EXECUTE'))
         then 'MISSING' else 'OK' end, null
  union all
  select 8, 'migration 2: closed days in availability',
         case when to_regprocedure('public.get_availability(text, date, date)') is null then 'NOT APPLIED'
              when position('in_closure' in pg_get_functiondef(to_regprocedure('public.get_availability(text, date, date)'))) > 0
              then 'APPLIED' else 'NOT APPLIED' end, null
  union all
  select 9, 'migration 3: webhook tables',
         case when to_regclass('public.payment_refunds') is not null and to_regclass('public.email_notifications') is not null
              then 'APPLIED' else 'NOT APPLIED' end, null
  union all
  select 10, 'seed: settings / packages / start times',
         case when (select count(*) from public.studio_settings) = 1
               and (select count(*) from public.packages where id in ('starter', 'pro', 'legend')) = 3
               and (select count(*) from public.package_start_times) = 12 then 'APPLIED' else 'NOT APPLIED' end,
         null
  union all
  select 11, 'holidays (17)',
         case when (select count(*) from public.blackout_periods where reason like 'Festiu %') = 17 then 'APPLIED'
              else 'NOT APPLIED' end,
         null
  union all
  select 12, 'pg_cron extension',
         case when exists (select 1 from pg_extension where extname = 'pg_cron') then 'ENABLED' else 'NOT ENABLED' end, null
  union all
  select 13, 'bookings stored',
         (select count(*) from public.bookings)::text,
         null
  union all
  select 14, 'migration 4: occupancy (get_occupancy)',
         case when to_regprocedure('public.get_occupancy(text, date, date)') is not null then 'APPLIED' else 'NOT APPLIED' end,
         null
  union all
  select 15, 'migration 5: technician agenda',
         case when to_regclass('public.admin_audit_log') is not null then 'APPLIED' else 'NOT APPLIED' end,
         null
  union all
  select 16, 'migration 6: mixing & mastering orders',
         case when to_regclass('public.mix_orders') is not null then 'APPLIED' else 'NOT APPLIED' end,
         null
  union all
  select 17, 'migration 7: mix & master portal (links, analysis, review)',
         case when to_regclass('public.mix_access_tokens') is not null then 'APPLIED' else 'NOT APPLIED' end,
         null
  -- Migrations 8-16 and the data they touch. Queries on tables that may not
  -- exist yet run through query_to_xml (parsed only when executed), so this
  -- file works at every stage. Counts only: no personal data.
  union all
  select 18, 'Recording prices (final cents; catalogue 6900/12900/17900, migration 16)',
         case (select string_agg(id || '=' || price_cents, ',' order by id) from public.packages where id in ('starter', 'pro', 'legend'))
              when 'legend=17900,pro=12900,starter=6900' then 'CATALOGUE'
              when 'legend=16989,pro=11989,starter=6489' then 'MIGRATION 13 (apply 20261230000000_launch_prices.sql)'
              when 'legend=18989,pro=12989,starter=6489' then 'MIGRATION 12'
              when 'legend=18990,pro=12990,starter=6990' then 'MIGRATION 8'
              when 'legend=18989,pro=12989,starter=6989' then 'MIGRATION 11'
              when 'legend=28000,pro=20000,starter=12000' then 'SEED (OLD)'
              else 'UNEXPECTED' end,
         (select string_agg(id || '=' || price_cents, ' ' order by sort_order) from public.packages where id in ('starter', 'pro', 'legend'))
  union all
  select 19, 'migration 9: booking requests (booking_requests, request_create)',
         case when to_regclass('public.booking_requests') is not null
               and exists (select 1 from pg_proc where proname = 'request_create' and pronamespace = 'public'::regnamespace)
              then 'APPLIED' else 'NOT APPLIED' end,
         null
  union all
  select 20, 'migration 10: manual Mix & Master confirmation',
         case when to_regprocedure('public.mix_confirm_request(uuid, text, integer, text, text, text, text, text, integer, text)') is not null
              then 'APPLIED' else 'NOT APPLIED' end,
         null
  union all
  select 21, 'migration 11: final Mix prices (gross_cents + check)',
         case when exists (select 1 from information_schema.columns
                            where table_schema = 'public' and table_name = 'mix_services' and column_name = 'gross_cents')
               and exists (select 1 from pg_constraint where conname = 'mix_services_net_from_gross')
              then 'APPLIED' else 'NOT APPLIED' end,
         null
  union all
  select 22, 'Mix & Master prices (final cents; catalogue of migration 16)',
         case when not exists (select 1 from information_schema.columns
                                where table_schema = 'public' and table_name = 'mix_services' and column_name = 'gross_cents') then 'n/a'
              when (xpath('/row/v/text()', query_to_xml($q$select string_agg(id || '=' || gross_cents || '/' || net_cents, ',' order by id) as v from public.mix_services$q$, false, true, '')))[1]::text
                   = 'master=4900/4050,mix-bv=8900/7355,mix-stems=14900/12314,mixmaster-bv=11900/9835,mixmaster-stems=17900/14793'
              then 'CATALOGUE'
              when (xpath('/row/v/text()', query_to_xml($q$select string_agg(id || '=' || gross_cents || '/' || net_cents, ',' order by id) as v from public.mix_services$q$, false, true, '')))[1]::text
                   = 'master=4989/4123,mix-bv=8989/7429,mix-stems=14389/11892,mixmaster-bv=12989/10735,mixmaster-stems=17989/14867'
              then 'MIGRATION 15 (apply 20261230000000_launch_prices.sql)'
              when (xpath('/row/v/text()', query_to_xml($q$select string_agg(id || '=' || gross_cents, ',' order by id) as v from public.mix_services$q$, false, true, '')))[1]::text
                   = 'master=4989,mix-bv=8989,mix-stems=14389,mixmaster-bv=15889,mixmaster-stems=19889'
              then 'MIGRATION 12 (apply 20261224000000_mix_bundle_prices.sql)'
              when (xpath('/row/v/text()', query_to_xml($q$select string_agg(id || '=' || gross_cents, ',' order by id) as v from public.mix_services$q$, false, true, '')))[1]::text
                   = 'master=5989,mix-bv=10789,mix-stems=14389,mixmaster-bv=16689,mixmaster-stems=20389'
              then 'MIGRATION 11'
              else 'UNEXPECTED' end,
         case when exists (select 1 from information_schema.columns
                            where table_schema = 'public' and table_name = 'mix_services' and column_name = 'gross_cents')
              then (xpath('/row/v/text()', query_to_xml($q$select string_agg(id || '=' || gross_cents, ' ' order by sort) as v from public.mix_services$q$, false, true, '')))[1]::text end
  union all
  select 23, 'mix orders stored',
         case when to_regclass('public.mix_orders') is null then 'n/a'
              else (xpath('/row/v/text()', query_to_xml($q$select count(*) as v from public.mix_orders$q$, false, true, '')))[1]::text end,
         null
  union all
  select 24, 'booking requests stored',
         case when to_regclass('public.booking_requests') is null then 'n/a'
              else (xpath('/row/v/text()', query_to_xml($q$select count(*) as v from public.booking_requests$q$, false, true, '')))[1]::text end,
         null
  union all
  select 25, 'orders marked paid without an online payment',
         case when to_regclass('public.mix_orders') is null then 'n/a'
              else (xpath('/row/v/text()', query_to_xml($q$select count(*) as v from public.mix_orders where (status = 'paid' and stripe_payment_intent_id is null) or (status <> 'paid' and amount_paid_cents is not null and status not in ('refunded', 'needs_review'))$q$, false, true, '')))[1]::text end,
         null
  union all
  select 26, 'migration 14: inquiries and clients (4 tables, RLS on, inquiry_create)',
         case when to_regclass('public.inquiries') is not null and to_regclass('public.clients') is not null
               and to_regclass('public.inquiry_emails') is not null and to_regclass('public.client_notes') is not null
               and exists (select 1 from pg_proc where proname = 'inquiry_create' and pronamespace = 'public'::regnamespace)
               and (select count(*) from pg_class where relnamespace = 'public'::regnamespace and relrowsecurity
                     and relname in ('inquiries', 'clients', 'inquiry_emails', 'client_notes')) = 4
              then 'APPLIED'
              when to_regclass('public.inquiries') is null and to_regclass('public.clients') is null then 'NOT APPLIED'
              else 'PARTIAL' end,
         null
  union all
  select 27, 'inquiries stored',
         case when to_regclass('public.inquiries') is null then 'n/a'
              else (xpath('/row/v/text()', query_to_xml($q$select count(*) as v from public.inquiries$q$, false, true, '')))[1]::text end,
         null
)
select n as "#", step, status, detail from rows order by n;

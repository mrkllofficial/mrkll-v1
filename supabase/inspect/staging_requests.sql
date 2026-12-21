-- =====================================================================
-- Staging inspection (READ-ONLY): metadata of the rows in
-- public.booking_requests, to tell test requests from real ones.
--
-- Run only through the protected workflow (supabase/inspect/ files run in
-- a read-only session; nothing can be written). The repository is public
-- and so are its Actions logs: NO personal data is returned. booking_requests
-- holds no name, e-mail or phone by design; the IP hash, the staff note and
-- the public reference (MRK-R-…) are not printed either. Rows are identified
-- by a short hash of their internal id ("key").
--
-- Origin hints:
--   ref_format   the idempotency key sent with the request:
--                  website      "W" + 16-character tab key + "-" + 8 (js/whatsapp.js)
--                  test-script  "Wtest…", "Wmatrix…", "Wadmin…" (repository tests)
--                  other        anything else (a hand-made call to the API)
--   tab_session  requests sent from the same browser tab share a number
--                (derived from the random tab key, not from the person)
--   lead_hours   hours between the request and the session it asks for
-- =====================================================================
begin;

select
  row_number() over (order by r.created_at)                          as n,
  left(md5(r.id::text), 10)                                          as key,
  to_char(r.created_at at time zone 'Europe/Madrid', 'YYYY-MM-DD HH24:MI:SS') as created_madrid,
  to_char(r.updated_at at time zone 'Europe/Madrid', 'YYYY-MM-DD HH24:MI') as updated_madrid,
  r.kind,
  r.service_id,
  r.service_label,
  r.duration_minutes,
  to_char(r.starts_at at time zone 'Europe/Madrid', 'YYYY-MM-DD HH24:MI') as starts_madrid,
  r.preferred_date::text                                             as preferred_date,
  r.gross_cents,
  r.status,
  to_char(r.contacted_at at time zone 'Europe/Madrid', 'YYYY-MM-DD HH24:MI') as contacted_madrid,
  to_char(r.decided_at   at time zone 'Europe/Madrid', 'YYYY-MM-DD HH24:MI') as decided_madrid,
  case when r.decided_by is null then null when r.decided_by = 'admin' then 'admin' else 'other' end as decided_by,
  (r.staff_note is not null and r.staff_note <> '')                  as has_staff_note,
  r.short_notice,
  (r.booking_id is not null)                                         as has_booking,
  ((to_jsonb(r) ->> 'mix_order_id') is not null)                     as has_mix_order,
  (r.ip_hash is not null)                                            as has_ip_hash,
  case when r.client_ref ~ '^W[0-9A-Z]{16}-[0-9A-Z]{8}$' then 'website'
       when r.client_ref ~ '^W(test|matrix|admin)' then 'test-script'
       else 'other' end                                              as ref_format,
  case when r.client_ref ~ '^W[0-9A-Z]{16}-[0-9A-Z]{8}$'
       then dense_rank() over (order by case when r.client_ref ~ '^W[0-9A-Z]{16}-' then substr(r.client_ref, 2, 16) end)
       end                                                           as tab_session,
  case when r.starts_at is null then null
       else round(extract(epoch from r.starts_at - r.created_at) / 3600.0, 1) end as lead_hours,
  (r.starts_at is not null and r.starts_at < now())                  as session_in_past
from public.booking_requests r
order by r.created_at;

-- One summary row.
select count(*)                                                      as requests,
       count(*) filter (where status in ('prepared', 'contacted'))   as open,
       count(*) filter (where status = 'confirmed')                  as confirmed,
       count(*) filter (where status in ('declined', 'cancelled', 'expired')) as closed,
       count(distinct kind)                                          as kinds,
       count(*) filter (where client_ref ~ '^W[0-9A-Z]{16}-[0-9A-Z]{8}$') as from_website_format,
       count(distinct substr(client_ref, 2, 16)) filter (where client_ref ~ '^W[0-9A-Z]{16}-[0-9A-Z]{8}$') as website_tab_sessions,
       to_char(min(created_at) at time zone 'Europe/Madrid', 'YYYY-MM-DD HH24:MI') as first_created_madrid,
       to_char(max(created_at) at time zone 'Europe/Madrid', 'YYYY-MM-DD HH24:MI') as last_created_madrid
from public.booking_requests;

-- Linked rows elsewhere (counts only).
select (select count(*) from public.bookings)                        as bookings,
       (select count(*) from public.mix_orders)                      as mix_orders,
       (select count(*) from public.admin_audit_log where entity = 'request') as request_audit_rows;

commit;

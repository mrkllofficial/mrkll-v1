-- =====================================================================
-- Staging inspection (READ-ONLY): metadata of the rows in public.bookings,
-- their linked rows, and their effect on availability.
--
-- Run only through the protected workflow (supabase/inspect/ files run in
-- a read-only session; nothing can be written). The repository is public
-- and so are its Actions logs: NO personal or payment data is returned.
-- No names, e-mail addresses, phone numbers, notes, IP hashes, booking
-- references or Stripe identifiers: rows are identified by a short hash
-- of their internal id ("key"), and personal fields only by presence.
-- =====================================================================
begin;

select
  row_number() over (order by b.created_at)                         as n,
  left(md5(b.id::text), 10)                                         as key,
  b.status::text                                                    as status,
  b.source,
  b.package_id                                                      as service,
  to_char(b.created_at  at time zone 'Europe/Madrid', 'YYYY-MM-DD HH24:MI') as created_madrid,
  to_char(b.starts_at   at time zone 'Europe/Madrid', 'YYYY-MM-DD HH24:MI') as starts_madrid,
  to_char(b.ends_at     at time zone 'Europe/Madrid', 'HH24:MI')    as ends,
  to_char(b.blocked_until at time zone 'Europe/Madrid', 'HH24:MI')  as blocked_until,
  b.price_cents,
  b.amount_paid_cents,
  case when b.stripe_checkout_session_id like 'cs\_test\_%' then 'test'
       when b.stripe_checkout_session_id like 'cs\_live\_%' then 'LIVE'
       when b.stripe_checkout_session_id is null then 'none'
       else 'other' end                                             as stripe_mode,
  (b.stripe_payment_intent_id is not null)                          as has_payment_intent,
  (select count(*) from public.stripe_events e where e.booking_id = b.id) as stripe_events,
  (select string_agg(distinct e.type, ',') from public.stripe_events e where e.booking_id = b.id) as stripe_event_types,
  case when b.hold_expires_at is null then null
       else to_char(b.hold_expires_at at time zone 'Europe/Madrid', 'YYYY-MM-DD HH24:MI') end as hold_expires_madrid,
  to_char(b.confirmed_at at time zone 'Europe/Madrid', 'YYYY-MM-DD HH24:MI') as confirmed_madrid,
  to_char(b.released_at  at time zone 'Europe/Madrid', 'YYYY-MM-DD HH24:MI') as released_madrid,
  (b.customer_name  is not null and b.customer_name  <> '')         as has_name,
  (b.customer_email is not null and b.customer_email <> '')         as has_email,
  (b.customer_phone is not null and b.customer_phone <> '')         as has_phone,
  coalesce(b.customer_email ~* '@(example\.(com|org|net)|test\.|mailinator\.)', false) as email_is_test_domain,
  (b.admin_notes is not null and b.admin_notes <> '')               as has_admin_notes,
  (b.customer_email_sent_at is not null)                            as customer_email_sent,
  (b.studio_email_sent_at   is not null)                            as studio_email_sent,
  -- availability impact
  (b.status in ('pending_payment','confirmed','needs_review'))      as status_blocks_slot,
  (b.status = 'pending_payment' and b.hold_expires_at < now())      as hold_already_expired,
  (b.starts_at > now())                                             as in_future,
  (select count(*) from public.bookings o
     where o.id <> b.id
       and o.status in ('pending_payment','confirmed','needs_review')
       and o.during && b.during)                                    as overlaps_other_active
from public.bookings b
order by b.created_at;

-- One summary row: totals by status and the time span of the rows.
select count(*)                                                     as bookings,
       count(*) filter (where status in ('pending_payment','confirmed','needs_review')) as status_blocks_slot,
       count(*) filter (where status in ('pending_payment','confirmed','needs_review') and starts_at > now()
                          and not (status = 'pending_payment' and hold_expires_at < now())) as blocking_future_slots_now,
       to_char(min(created_at) at time zone 'Europe/Madrid', 'YYYY-MM-DD HH24:MI') as first_created_madrid,
       to_char(max(created_at) at time zone 'Europe/Madrid', 'YYYY-MM-DD HH24:MI') as last_created_madrid,
       (select count(*) from public.stripe_events)                  as stripe_events_total,
       (select count(*) from public.stripe_events where booking_id is not null) as stripe_events_linked,
       (select count(*) from public.email_notifications)            as email_notifications_total,
       (select count(*) from public.email_notifications where booking_id is not null) as email_notifications_linked,
       (select count(*) from public.payment_refunds)                as payment_refunds_total
from public.bookings;

-- Linked e-mail notifications by kind and status (no addresses, no errors).
select left(md5(n.booking_id::text), 10) as booking_key, n.kind, n.status, n.attempts,
       to_char(n.created_at at time zone 'Europe/Madrid', 'YYYY-MM-DD HH24:MI') as created_madrid
from public.email_notifications n
where n.booking_id is not null
order by n.created_at;

commit;

-- =====================================================================
-- STAGING ONLY — remove the six Stripe TEST checkout holds left by the
-- Preview tests of 10–13 December 2026 (before online payments were turned
-- off on the public site). Authorised by the owner on 2026-12-14.
--
-- Found by supabase/inspect/staging_bookings.sql (run 49403068687): six
-- website holds, Stripe mode test, no payment intent, no amount paid, no
-- customer name / e-mail / phone, no Stripe event, no e-mail notification,
-- no refund. Two cancelled, four pending_payment with expired holds. They
-- reserve nothing for customers, but the expired holds still fall under
-- the overlap rule and would get in the way of availability and request
-- confirmation tests on 18, 24 and 31 December.
--
-- Safety: the rows are named by a short hash of their id (the repository
-- and its Actions logs are public). Nothing is deleted unless the table
-- holds EXACTLY these six rows and EVERY one of them still matches the
-- inspected state; otherwise the transaction stops and nothing changes.
-- Linked rows (Stripe events, e-mail notifications) are removed too: there
-- are none today, and the guard refuses if one appeared.
-- Run only through the protected workflow (environment supabase-staging).
-- =====================================================================
begin;

create function pg_temp.mrkll_cleanup_keys() returns text[] language sql immutable as $$
  select array['bcdf551696', '967979c182', 'ca2e564d07', '5b72e2f8c4', '829507bbf6', 'ec1ac851ab']
$$;

create function pg_temp.mrkll_cleanup_guard() returns void language plpgsql as $$
declare
  v_total int;
  v_match int;
  v_safe int;
  v_linked int;
begin
  select count(*) into v_total from public.bookings;
  select count(*) into v_match from public.bookings
   where left(md5(id::text), 10) = any (pg_temp.mrkll_cleanup_keys());
  select count(*) into v_safe from public.bookings
   where left(md5(id::text), 10) = any (pg_temp.mrkll_cleanup_keys())
     and source = 'website'
     and status in ('pending_payment', 'cancelled', 'expired')
     and stripe_checkout_session_id like 'cs\_test\_%'
     and stripe_payment_intent_id is null
     and amount_paid_cents is null
     and confirmed_at is null and refunded_at is null
     and coalesce(customer_name, '') = '' and coalesce(customer_email, '') = '' and coalesce(customer_phone, '') = ''
     and coalesce(admin_notes, '') = ''
     and customer_email_sent_at is null and studio_email_sent_at is null
     and created_at >= timestamptz '2026-12-10 00:00+01' and created_at < timestamptz '2026-12-14 00:00+01';
  select (select count(*) from public.stripe_events e join public.bookings b on b.id = e.booking_id
           where left(md5(b.id::text), 10) = any (pg_temp.mrkll_cleanup_keys()))
       + (select count(*) from public.email_notifications n join public.bookings b on b.id = n.booking_id
           where left(md5(b.id::text), 10) = any (pg_temp.mrkll_cleanup_keys()))
    into v_linked;
  if v_total <> 6 or v_match <> 6 or v_safe <> 6 or v_linked <> 0 then
    raise exception 'Staging cleanup refused: expected exactly the 6 inspected test holds (bookings=%, matching=%, still test-only=%, linked rows=%). Nothing was changed.',
      v_total, v_match, v_safe, v_linked using errcode = 'P0001';
  end if;
end $$;

select pg_temp.mrkll_cleanup_guard();

delete from public.stripe_events e using public.bookings b
 where b.id = e.booking_id and left(md5(b.id::text), 10) = any (pg_temp.mrkll_cleanup_keys());
delete from public.email_notifications n using public.bookings b
 where b.id = n.booking_id and left(md5(b.id::text), 10) = any (pg_temp.mrkll_cleanup_keys());

create function pg_temp.mrkll_cleanup_delete() returns void language plpgsql as $$
declare
  v_deleted int;
  v_left int;
begin
  delete from public.bookings where left(md5(id::text), 10) = any (pg_temp.mrkll_cleanup_keys());
  get diagnostics v_deleted = row_count;
  select count(*) into v_left from public.bookings;
  if v_deleted <> 6 or v_left <> 0 then
    raise exception 'Staging cleanup stopped: deleted %, left % (expected 6 and 0). Rolled back, nothing was changed.', v_deleted, v_left
      using errcode = 'P0001';
  end if;
  raise notice 'Staging cleanup: % test holds deleted, % bookings left.', v_deleted, v_left;
end $$;

select pg_temp.mrkll_cleanup_delete();

commit;

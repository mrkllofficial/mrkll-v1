"use strict";

// Data access for the booking system. All queries go through the Supabase
// Data API with the SECRET key (server-side only). Tables have RLS enabled
// with no policies, so nothing is reachable with a public key.

const { createClient } = require("@supabase/supabase-js");
const { getSupabaseConfig } = require("./config");
const { DbError } = require("./errors");
const { orderMethods } = require("./order-rpc");

// Keeps the HTTP status (diagnostics: 401 key refused, 5xx database down).
// On network failures supabase-js gives code "" and puts the cause in
// `details` ("Caused by: … (ENOTFOUND)"): only that code is kept, never the
// text (it contains the host name).
function toDbError(error, status) {
  let code = error && error.code;
  if (!code && error && typeof error.details === "string") {
    const m = /\((E[A-Z0-9_]+|UND_ERR_[A-Z_]+)\)/.exec(error.details);
    if (m) code = m[1];
  }
  const e = new DbError(error && error.message ? error.message : "Database error", code);
  if (status) e.status = status;
  // RAISE … USING DETAIL (agenda conflicts: what is in the way, staff only)
  if (code === "P0001" && error && typeof error.details === "string") e.detail = error.details;
  return e;
}

// Repository over a Supabase client. The same interface is implemented in
// tests with a direct PostgreSQL connection (tests/helpers/pg-repository.js).
function createSupabaseRepository(client) {
  // Mixing & Mastering orders (migration 6): one RPC per method.
  const orders = orderMethods(async (fn, params, values) => {
    const args = {};
    params.forEach(([name], i) => { args[name] = values[i]; });
    const { data, error, status } = await client.rpc(fn, args);
    if (error) throw toDbError(error, status);
    return data === undefined ? null : data;
  });
  return {
    ...orders,
    async getSettings() {
      const { data, error, status } = await client
        .from("studio_settings")
        .select("timezone, max_advance_days, min_notice_hours, buffer_minutes")
        .single();
      if (error) throw toDbError(error, status);
      return data;
    },

    async getPackage(packageId) {
      const { data, error, status } = await client
        .from("packages")
        .select("id, name, duration_minutes, price_cents, currency")
        .eq("id", packageId)
        .eq("active", true)
        .maybeSingle();
      if (error) throw toDbError(error, status);
      return data || null;
    },

    async getAvailability(packageId, fromDate, toDate) {
      const { data, error, status } = await client.rpc("get_availability", {
        p_package_id: packageId,
        p_from: fromDate,
        p_to: toDate,
      });
      if (error) throw toDbError(error, status);
      return data || [];
    },

    // Aggregated daily occupancy (minutes + free start times), no personal data.
    async getOccupancy(packageId, fromDate, toDate) {
      const { data, error, status } = await client.rpc("get_occupancy", {
        p_package_id: packageId,
        p_from: fromDate,
        p_to: toDate,
      });
      if (error) throw toDbError(error, status);
      return data || [];
    },

    // ---- technician agenda (staff session checked by the API) ----
    async adminListAgenda(fromDate, toDate) {
      const { data, error, status } = await client.rpc("admin_list_agenda", { p_from: fromDate, p_to: toDate });
      if (error) throw toDbError(error, status);
      return data || [];
    },

    async adminRecentAudit(limit) {
      const { data, error, status } = await client.rpc("admin_recent_audit", { p_limit: limit });
      if (error) throw toDbError(error, status);
      return data || [];
    },

    async adminSaveEntry(e) {
      const { data, error, status } = await client.rpc("admin_save_entry", {
        p_id: e.id, p_kind: e.kind,
        p_start_date: e.startDate, p_start_time: e.startTime, p_end_date: e.endDate, p_end_time: e.endTime,
        p_title: e.title, p_note: e.note, p_customer_email: e.email, p_customer_phone: e.phone,
        p_price_cents: e.priceCents, p_actor: e.actor,
      });
      if (error) throw toDbError(error, status);
      return (data || [])[0];
    },

    async adminCancelEntry(entryType, id, actor) {
      const { data, error, status } = await client.rpc("admin_cancel_entry", { p_entry_type: entryType, p_id: id, p_actor: actor });
      if (error) throw toDbError(error, status);
      return (data || [])[0];
    },

    // Temporarily holds a slot. Returns the new booking row (see SQL
    // create_booking_hold) or throws a DbError with a business code.
    async createHold({ packageId, date, startTime, ipHash, releaseTokenHash }) {
      const { data, error, status } = await client.rpc("create_booking_hold", {
        p_package_id: packageId,
        p_date: date,
        p_start_time: startTime,
        p_ip_hash: ipHash,
        p_release_token_hash: releaseTokenHash,
      });
      if (error) throw toDbError(error, status);
      const row = Array.isArray(data) ? data[0] : data;
      if (!row) throw new DbError("create_booking_hold returned no row");
      return row;
    },

    async attachCheckoutSession(bookingId, sessionId) {
      const { data, error, status } = await client.rpc("attach_checkout_session", {
        p_booking_id: bookingId,
        p_session_id: sessionId,
      });
      if (error) throw toDbError(error, status);
      return data === true;
    },

    // reason: "cancelled" | "expired". Proof: Stripe session id and/or token hash.
    async releaseHold(bookingId, reason, { sessionId = null, releaseTokenHash = null } = {}) {
      const { data, error, status } = await client.rpc("release_hold", {
        p_booking_id: bookingId,
        p_reason: reason,
        p_session_id: sessionId,
        p_release_token_hash: releaseTokenHash,
      });
      if (error) throw toDbError(error, status);
      return data === true;
    },

    // Only returns the hold when the release token matches.
    async findHoldForRelease(bookingId, releaseTokenHash) {
      const { data, error, status } = await client
        .from("bookings")
        .select("id, status, stripe_checkout_session_id")
        .eq("id", bookingId)
        .eq("release_token_hash", releaseTokenHash)
        .maybeSingle();
      if (error) throw toDbError(error, status);
      return data || null;
    },

    // ---- Stripe webhook ----------------------------------------------

    // "new" | "retry" | "processed"
    async beginStripeEvent(eventId, type, bookingId) {
      const { data, error, status } = await client.rpc("begin_stripe_event", {
        p_id: eventId, p_type: type, p_booking_id: bookingId,
      });
      if (error) throw toDbError(error, status);
      return data;
    },

    async finishStripeEvent(eventId) {
      const { error, status } = await client.rpc("finish_stripe_event", { p_id: eventId });
      if (error) throw toDbError(error, status);
    },

    // "confirmed" | "already_confirmed" | "needs_review" | "conflict" |
    // "refunded" | "not_found" | "session_mismatch" | "ignored"
    async confirmBooking({ bookingId, sessionId, paymentIntent, amountCents, currency, name, email, phone }) {
      const { data, error, status } = await client.rpc("confirm_booking", {
        p_booking_id: bookingId,
        p_session_id: sessionId,
        p_payment_intent: paymentIntent,
        p_amount_cents: amountCents,
        p_currency: currency,
        p_customer_name: name,
        p_customer_email: email,
        p_customer_phone: phone,
      });
      if (error) throw toDbError(error, status);
      return data;
    },

    // Returns { booking_id, status, conflict } or null when no booking matches yet.
    async recordRefund({ paymentIntent, chargeId, amountCents, amountRefundedCents }) {
      const { data, error, status } = await client.rpc("record_refund", {
        p_payment_intent: paymentIntent,
        p_charge_id: chargeId,
        p_amount_cents: amountCents,
        p_amount_refunded_cents: amountRefundedCents,
      });
      if (error) throw toDbError(error, status);
      return (Array.isArray(data) ? data[0] : data) || null;
    },

    async getBookingDetails(bookingId) {
      const { data, error, status } = await client.rpc("get_booking_details", { p_booking_id: bookingId });
      if (error) throw toDbError(error, status);
      return (Array.isArray(data) ? data[0] : data) || null;
    },

    // Booking linked to a Stripe Checkout Session (success page), or null.
    async findBookingBySession(sessionId) {
      const { data, error, status } = await client
        .from("bookings")
        .select("id")
        .eq("stripe_checkout_session_id", sessionId)
        .maybeSingle();
      if (error) throw toDbError(error, status);
      if (!data) return null;
      return this.getBookingDetails(data.id);
    },

    async claimNotification(key, bookingId, kind) {
      const { data, error, status } = await client.rpc("claim_notification", {
        p_key: key, p_booking_id: bookingId, p_kind: kind,
      });
      if (error) throw toDbError(error, status);
      return data === true;
    },

    // Status of one e-mail ("sending" | "sent" | "failed" | "abandoned") or null.
    async notificationStatus(key) {
      const { data, error, status } = await client
        .from("email_notifications")
        .select("status")
        .eq("key", key)
        .maybeSingle();
      if (error) throw toDbError(error, status);
      return data ? data.status : null;
    },

    async completeNotification(key, outcome, providerMessageId, errorMessage) {
      const { data, error, status } = await client.rpc("complete_notification", {
        p_key: key, p_outcome: outcome, p_provider_message_id: providerMessageId, p_error: errorMessage,
      });
      if (error) throw toDbError(error, status);
      return data === true;
    },
  };
}

// New Supabase keys (sb_secret_…) are not JWTs: Supabase documents that they
// must be sent in the `apikey` header only. supabase-js also copies the key
// into `Authorization: Bearer …`, which the gateway may try to parse as a JWT
// ("Invalid JWT"). This fetch wrapper removes that copy for new-style keys;
// legacy JWT keys (service_role) are left untouched.
function apikeyOnlyFetch(secretKey, baseFetch = fetch) {
  if (!String(secretKey).startsWith("sb_")) return baseFetch;
  return (input, init = {}) => {
    const headers = new Headers(init.headers || {});
    if (headers.get("authorization") === `Bearer ${secretKey}`) {
      headers.delete("authorization");
    }
    headers.set("apikey", secretKey);
    return baseFetch(input, { ...init, headers });
  };
}

function createSupabaseClient(url, secretKey, { fetchImpl } = {}) {
  return createClient(url, secretKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: {
      headers: { "X-Client-Info": "mrkll-api" },
      fetch: apikeyOnlyFetch(secretKey, fetchImpl || fetch),
    },
  });
}

let cachedRepository = null;

// Lazily created and reused across invocations of a warm function.
function getRepository() {
  if (!cachedRepository) {
    const { url, secretKey } = getSupabaseConfig();
    cachedRepository = createSupabaseRepository(createSupabaseClient(url, secretKey));
  }
  return cachedRepository;
}

module.exports = { createSupabaseRepository, createSupabaseClient, apikeyOnlyFetch, getRepository, toDbError };

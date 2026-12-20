"use strict";

// GET /api/availability?package=pro&month=2026-12
//
// Real availability for one package and one month, in studio-local time
// (Europe/Madrid). `month` is optional and defaults to the current month.
//
// 200 {
//   timezone, today, month, minMonth, maxMonth,
//   package: { id, name, durationMinutes, priceCents, currency },
//   days: [{ date: "2026-12-03",
//            status: "available" | "unavailable" | "closed" | "past" | "out_of_range",
//            slots: [{ start: "10:00", end: "12:00", available: true }],
//            occupancy: 0 | 1 | 2 | 3 | 4 | "full" | "closed" | null }]
// }
//
// `occupancy` is a coarse level of how busy the (single) studio room is that
// day: the union of confirmed bookings, staff entries and closures inside
// the opening hours (temporary payment holds are not counted). 0 = free,
// 1 ≤ 25 %, 2 ≤ 50 %, 3 ≤ 75 %, 4 > 75 %, "full" = no start time of this
// package left (can happen below 100 %), "closed" = studio closed, null =
// past, beyond the booking horizon, or occupancy not available. Only the
// level leaves the server: no minutes, names, reasons or notes.
// 400 INVALID_INPUT | MONTH_OUT_OF_RANGE   404 PACKAGE_NOT_FOUND
// 405 METHOD_NOT_ALLOWED                   500 CONFIG_ERROR   503 SERVICE_UNAVAILABLE
//
// Prices: `package.priceCents` is the final price INCLUDING VAT from the
// price catalogue (api/_lib/catalog.js), with the VAT it contains
// (netCents + taxCents = priceCents, taxBps). If the price stored in the
// booking database differs from the catalogue, `package.bookableOnline` is
// false and POST /api/create-checkout-session refuses (PRICE_CONFIG_MISMATCH).
// `package.requestable` says whether the Recording page may use the calendar
// for a WhatsApp request: yes for a price-only difference while online
// payments are off (a request carries the catalogue price, and confirming it
// books that price); no when the stored length differs (the availability
// would be wrong) or when online payments are on.
// Outside Production `priceCheck` names the difference (never a secret).
//
// Outside Production, CONFIG_ERROR carries `detail` (which variable is
// missing or invalid, never its value) and SERVICE_UNAVAILABLE carries
// `reason` (see _lib/diagnostics.js), so a Preview can be diagnosed from the
// browser's Network tab. The same information is always in the function log.

const { sendJson, sendError, allowMethods, getQuery, log } = require("./_lib/http");
const { parsePackageId, parseMonth } = require("./_lib/validate");
const { todayIn, addDays, monthOf, monthBounds, isValidTimeZone } = require("./_lib/time");
const { mapDbError } = require("./_lib/errors");
const { ConfigError } = require("./_lib/config");
const { isProduction, classifyDataError, presentAliases } = require("./_lib/diagnostics");
const db = require("./_lib/db");
const catalog = require("./_lib/catalog");
const { onlinePaymentsEnabled } = require("./_lib/payments-gate");

const DAY_STATUSES = new Set(["available", "unavailable", "closed", "past", "out_of_range"]);

function toIsoDate(value) {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

// Coarse occupancy level of one day (see the header). `occ` is a row of
// get_occupancy or undefined when occupancy could not be read.
function occupancyLevel(status, occ) {
  if (status === "past" || status === "out_of_range") return null;
  if (status === "closed") return "closed";
  if (!occ) return null;
  const open = Number(occ.open_minutes);
  const used = Number(occ.occupied_minutes);
  const free = Number(occ.free_slots);
  if (!Number.isFinite(open) || !Number.isFinite(used) || !Number.isFinite(free)) return null;
  if (open <= 0) return "closed";
  if (free <= 0) return "full";
  if (used <= 0) return 0;
  const pct = (used / open) * 100;
  if (pct <= 25) return 1;
  if (pct <= 50) return 2;
  if (pct <= 75) return 3;
  return 4;
}

function mapDay(row, occByDate) {
  const status = DAY_STATUSES.has(row.status) ? row.status : "unavailable";
  const slots = Array.isArray(row.slots) ? row.slots : [];
  const date = toIsoDate(row.day);
  return {
    date,
    status,
    slots: slots.map((slot) => ({
      start: String(slot.start),
      end: String(slot.end),
      available: slot.available === true,
    })),
    occupancy: occupancyLevel(status, occByDate && occByDate.get(date)),
  };
}

// Occupancy is an enhancement: if it cannot be read (e.g. migration 4 not
// applied yet) the calendar still works, without the levels.
async function readOccupancy(repository, packageId, first, last) {
  if (typeof repository.getOccupancy !== "function") return null;
  try {
    const rows = await repository.getOccupancy(packageId, first, last);
    return new Map((rows || []).map((r) => [toIsoDate(r.day), r]));
  } catch (error) {
    log("warn", "occupancy_unavailable", { message: error && error.message, code: error && error.code });
    return null;
  }
}

// What went wrong while creating the Supabase client, without any value.
function initErrorDetail(error) {
  if (error instanceof ConfigError) return error.message;
  if (/supabase ?url|supabase ?key/i.test(String(error && error.message))) {
    return "The Supabase client rejected SUPABASE_URL or SUPABASE_SECRET_KEY";
  }
  return `Unable to initialise data access (${(error && error.name) || "Error"})`;
}

function createAvailabilityHandler({
  getRepository = db.getRepository,
  now = () => new Date(),
  env = process.env,
} = {}) {
  return async function availabilityHandler(req, res) {
    if (!allowMethods(req, res, ["GET"])) return;

    const query = getQuery(req);
    const packageId = parsePackageId(query.package);
    if (!packageId) {
      return sendError(res, 400, "INVALID_INPUT", "A valid package is required.");
    }
    const requestedMonth = query.month === undefined ? undefined : parseMonth(query.month);
    if (requestedMonth === null) {
      return sendError(res, 400, "INVALID_INPUT", "Month must use the YYYY-MM format.");
    }

    let repository;
    try {
      repository = getRepository();
    } catch (error) {
      const detail = initErrorDetail(error);
      const aliases = presentAliases(env);
      log("error", "availability_config_error", { message: detail, otherSupabaseVariables: aliases });
      return sendError(res, 500, "CONFIG_ERROR", "Online booking is not configured.",
        isProduction(env) ? {} : { detail, ...(aliases.length ? { otherSupabaseVariables: aliases } : {}) });
    }

    try {
      const [settings, pkg] = await Promise.all([
        repository.getSettings(),
        repository.getPackage(packageId),
      ]);

      if (!pkg) {
        return sendError(res, 404, "PACKAGE_NOT_FOUND", "This session package does not exist.");
      }
      const mismatch = catalog.recordingMismatch(pkg);
      // A stored PRICE that differs from the catalogue only matters for an
      // online payment (which charges the stored amount): requests always
      // carry the catalogue price, and confirming one books that price. So
      // while online payments are off the calendar stays open. A different
      // LENGTH (or a missing package) changes the availability itself and
      // always closes the calendar.
      const priceOnly = mismatch === "price_differs_from_catalogue";
      const requestable = !mismatch || (priceOnly && !onlinePaymentsEnabled(env));
      if (mismatch) log("error", "availability_price_mismatch", { packageId, reason: mismatch, requestable });
      const price = catalog.recordingPrice(pkg.id);
      if (!settings || !isValidTimeZone(settings.timezone)) {
        throw new Error("Studio settings missing or invalid");
      }

      const timezone = settings.timezone;
      const today = todayIn(timezone, now());
      const minMonth = monthOf(today);
      const maxMonth = monthOf(addDays(today, Number(settings.max_advance_days)));
      const month = requestedMonth || minMonth;

      if (month < minMonth || month > maxMonth) {
        return sendError(res, 400, "MONTH_OUT_OF_RANGE", "This month cannot be booked.", { minMonth, maxMonth });
      }

      const { first, last } = monthBounds(month);
      const [rows, occByDate] = await Promise.all([
        repository.getAvailability(packageId, first, last),
        readOccupancy(repository, packageId, first, last),
      ]);

      return sendJson(res, 200, {
        timezone,
        today,
        month,
        minMonth,
        maxMonth,
        package: {
          id: pkg.id,
          name: pkg.name,
          durationMinutes: Number(pkg.duration_minutes),
          // Final price, VAT included, and the VAT it contains (catalogue).
          priceCents: price ? price.grossCents : Number(pkg.price_cents),
          netCents: price ? price.netCents : null,
          taxCents: price ? price.taxCents : null,
          taxBps: price ? price.taxBps : null,
          currency: String(pkg.currency).toUpperCase(),
          // online payment possible with this stored price
          bookableOnline: !mismatch,
          // the calendar and a WhatsApp request can be used
          requestable,
        },
        ...(mismatch && !isProduction(env)
          ? { priceCheck: { reason: "price_config_mismatch", requestable,
            detail: priceOnly ? catalog.recordingDriftDetail(packageId, pkg.price_cents)
              : `Package ${packageId}: ${mismatch.replace(/_/g, " ")} (check supabase/status.sql)` } }
          : {}),
        days: rows.map((row) => mapDay(row, occByDate)),
      });
    } catch (error) {
      const known = mapDbError(error);
      if (known) {
        return sendError(res, known.status, known.code, known.message);
      }
      const reason = classifyDataError(error);
      log("error", "availability_failed", {
        reason,
        message: error && error.message,
        code: error && error.code,
        packageId,
      });
      return sendError(res, 503, "SERVICE_UNAVAILABLE", "Availability is temporarily unavailable. Please try again.",
        isProduction(env) ? {} : { reason });
    }
  };
}

module.exports = createAvailabilityHandler();
module.exports.createAvailabilityHandler = createAvailabilityHandler;
module.exports.initErrorDetail = initErrorDetail;
module.exports.occupancyLevel = occupancyLevel;

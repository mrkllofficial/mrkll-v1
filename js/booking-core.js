/* =====================================================================
   MRKLL — booking logic shared by the checkout page and the tests.
   Pure functions only: no DOM, no network. Prices, durations and rules
   always come from the server (/api/availability); nothing here can
   change them.
   ===================================================================== */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.MRKLLBookingCore = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var PACKAGES = ["starter", "pro", "legend"];
  var DEFAULT_PACKAGE = "pro";

  function parsePackage(value) {
    var v = String(value || "").trim().toLowerCase();
    return PACKAGES.indexOf(v) >= 0 ? v : DEFAULT_PACKAGE;
  }

  function isoToUtcDate(iso) {
    var p = String(iso).split("-").map(Number);
    return new Date(Date.UTC(p[0], p[1] - 1, p[2] || 1));
  }

  // "2026-12" -> "December 2026"
  function monthLabel(month) {
    return new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }).format(isoToUtcDate(month));
  }

  // "2026-12-03" -> "3 December 2026"
  function dateLabel(iso) {
    var parts = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })
      .formatToParts(isoToUtcDate(iso));
    var get = function (t) { return parts.filter(function (x) { return x.type === t; })[0].value; };
    return get("day") + " " + get("month") + " " + get("year");
  }

  // amount in cents -> "€<amount>" (decimals only when needed)
  function formatPrice(cents, currency) {
    var whole = Number(cents) % 100 === 0;
    return new Intl.NumberFormat("en-GB", {
      style: "currency",
      currency: String(currency || "EUR").toUpperCase(),
      minimumFractionDigits: whole ? 0 : 2,
      maximumFractionDigits: 2,
    }).format(Number(cents) / 100);
  }

  // "VAT included: €107.35 net + €22.54 VAT 21 %" for a package price (final,
  // VAT included; the breakdown from the server); just "VAT included" when
  // the server sent none.
  function vatNote(pkg) {
    var tax = pkg && Number(pkg.taxCents);
    var bps = pkg && Number(pkg.taxBps);
    var gross = pkg && Number(pkg.priceCents);
    if (!(tax >= 0) || !(bps > 0) || !isFinite(tax) || !(gross > tax)) return "VAT included";
    var rate = String(bps / 100).replace(/\.0+$/, "");
    var fmt = function (c) {
      return new Intl.NumberFormat("en-GB", { style: "currency", currency: String(pkg.currency || "EUR").toUpperCase(),
        minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(c / 100);
    };
    return "VAT included: " + fmt(gross - tax) + " net + " + fmt(tax) + " VAT " + rate + " %";
  }

  // 240 -> "4 Hours"
  function formatDuration(minutes) {
    var h = Number(minutes) / 60;
    return h + (h === 1 ? " Hour" : " Hours");
  }

  function sessionLabel(slot) {
    return slot.start + " — " + slot.end;
  }

  function addMonths(month, count) {
    var d = isoToUtcDate(month);
    d.setUTCMonth(d.getUTCMonth() + count);
    return d.toISOString().slice(0, 7);
  }

  // Number of empty cells before day 1 (weeks start on Monday).
  function leadingBlanks(firstIsoDate) {
    return (isoToUtcDate(firstIsoDate).getUTCDay() + 6) % 7;
  }

  var DAY_VIEWS = {
    available: { classes: [], selectable: true, label: "available" },
    unavailable: { classes: ["disabled", "booked-day"], selectable: false, label: "unavailable" },
    closed: { classes: ["disabled", "closed-day"], selectable: false, label: "studio closed" },
    past: { classes: ["past-day"], selectable: false, label: "not available" },
    out_of_range: { classes: ["future-day"], selectable: false, label: "not yet bookable" },
  };

  // Coarse occupancy level sent by the API (0–4, "full"). Holds are never
  // counted; the level says how busy the room is, never by whom or why.
  var OCCUPANCY = {
    0: { cls: "occ-0", label: "free" },
    1: { cls: "occ-1", label: "low occupancy" },
    2: { cls: "occ-2", label: "moderate occupancy" },
    3: { cls: "occ-3", label: "high occupancy" },
    4: { cls: "occ-4", label: "nearly full" },
    full: { cls: "occ-full", label: "no times left" },
  };

  // For days inside the booking window: open days get their level, closed
  // days an empty dashed track. Past days and days beyond the booking
  // window have no occupancy data, so no bar (nothing is invented).
  function occupancyView(day) {
    if (day && day.status === "closed" && day.occupancy === "closed") return { cls: "occ-closed", label: null };
    if (!day || (day.status !== "available" && day.status !== "unavailable")) return null;
    var v = Object.prototype.hasOwnProperty.call(OCCUPANCY, day.occupancy) ? OCCUPANCY[day.occupancy] : null;
    if (!v) return null;
    // An unavailable day that is not full (e.g. inside the 24-hour notice)
    // keeps its plain "unavailable" wording.
    var spoken = day.status === "available" || day.occupancy === "full";
    return { cls: v.cls, label: spoken ? v.label : null };
  }

  function dayView(day) {
    var view = DAY_VIEWS[day.status] || DAY_VIEWS.unavailable;
    var occ = occupancyView(day);
    var classes = view.classes.slice();
    if (occ) classes.push("has-occ", occ.cls);
    return {
      classes: classes,
      selectable: view.selectable,
      occupancy: occ ? occ.cls : null,
      ariaLabel: dateLabel(day.date) + ", " + view.label + (occ && occ.label ? ", " + occ.label : ""),
    };
  }

  function slotView(slot) {
    return {
      classes: slot.available ? [] : ["unavailable"],
      selectable: slot.available === true,
      ariaLabel: sessionLabel(slot) + (slot.available ? ", available" : ", not available"),
    };
  }

  // What to tell the customer for an API error, and what to do next.
  //   refresh: reload the calendar (the slot situation changed)
  function errorFor(status, code) {
    switch (code) {
      case "SLOT_UNAVAILABLE":
        return { message: "This time has just been booked by someone else. Please choose another time.", refresh: true };
      case "SLOT_NOT_BOOKABLE":
        return { message: "This time can no longer be booked. Please choose another time.", refresh: true };
      case "TOO_MANY_HOLDS":
        return { message: "You already have a booking in progress. Complete it or try again in a few minutes.", refresh: false };
      case "PACKAGE_NOT_FOUND":
        return { message: "This session is not available at the moment.", refresh: false };
      case "PRICE_CONFIG_MISMATCH":
        return { message: "Online payment for this session is paused while we update our prices. Nothing has been charged. Please send us a request instead.", refresh: false };
      case "MONTH_OUT_OF_RANGE":
        return { message: "This month cannot be booked yet.", refresh: true };
      case "INVALID_INPUT":
        return { message: "Please choose a date and a time.", refresh: true };
      default:
        break;
    }
    if (status === 0) {
      return { message: "Connection problem. Please check your connection and try again.", refresh: false };
    }
    if (status === 429) {
      return { message: "Too many attempts. Please wait a moment and try again.", refresh: false };
    }
    return { message: "Booking is temporarily unavailable. Please try again in a moment.", refresh: false };
  }

  // What the calendar shows when the availability cannot be loaded.
  //   kind "config":  the booking service is not set up (no retry helps)
  //   kind "network": the request never got an answer (offline, timeout)
  //   kind "temporary": the service answered with a temporary failure
  function availabilityError(status, code) {
    if (code === "CONFIG_ERROR") {
      return { kind: "config", retry: false,
        message: "Online booking is not available right now. Please contact us to book your session." };
    }
    if (code === "PACKAGE_NOT_FOUND") {
      return { kind: "config", retry: false,
        message: "This session cannot be booked online at the moment. Please contact us to book it." };
    }
    if (code === "PRICE_CONFIG_MISMATCH") {
      return { kind: "config", retry: false, request: true,
        message: "Online booking for this session is paused while we update our prices. Please send us a request and we will confirm your session personally." };
    }
    if (status === 0) {
      return { kind: "network", retry: true,
        message: "We couldn't reach the booking system. Please check your connection and try again." };
    }
    if (status === 429) {
      return { kind: "temporary", retry: true, message: "Too many attempts. Please wait a moment and try again." };
    }
    return { kind: "temporary", retry: true,
      message: "Availability is temporarily unavailable. Please try again in a moment." };
  }

  // Preview / local only: the API adds `detail` (configuration) or `reason`
  // (database) to its errors; Production never sends them. Value-free text.
  var REASONS = {
    supabase_host_not_found: "SUPABASE_URL points to a host that does not exist.",
    network_error: "No answer from Supabase (network error or timeout).",
    database_unreachable: "Supabase answered but its database did not (project paused or restarting).",
    database_auth_failed: "Supabase refused SUPABASE_SECRET_KEY (wrong key, or a key from another project).",
    database_schema_missing: "The booking tables or functions are missing in this Supabase project (migrations not applied).",
    database_permission_denied: "This key cannot read the booking tables (a publishable key instead of the secret key?).",
    database_not_seeded: "Studio settings are missing in the database (seed not applied).",
    database_error: "Unexpected database error: see the function logs on Vercel.",
    price_config_mismatch: "The package price in the booking database differs from the price catalogue (api/_lib/catalog.js): apply migrations 20261220000000_vat_inclusive_89.sql, then 20261221000000_final_catalogue.sql and 20261222000000_recording_progressive_prices.sql (after migration 20261217000000_final_prices.sql).",
  };

  function diagnosticText(error) {
    if (!error || typeof error !== "object") return "";
    var parts = [];
    if (typeof error.detail === "string" && error.detail) parts.push(error.detail + ".");
    if (typeof error.reason === "string" && error.reason) parts.push(REASONS[error.reason] || error.reason);
    if (Array.isArray(error.otherSupabaseVariables) && error.otherSupabaseVariables.length) {
      parts.push("Also set, but not read by this site: " + error.otherSupabaseVariables.join(", ") + ".");
    }
    return parts.length ? "Diagnostic (not shown in production): " + parts.join(" ").replace(/\.\./g, ".") : "";
  }

  function hasAvailableDay(days) {
    return Array.isArray(days) && days.some(function (d) { return d.status === "available"; });
  }

  return {
    PACKAGES: PACKAGES,
    DEFAULT_PACKAGE: DEFAULT_PACKAGE,
    parsePackage: parsePackage,
    monthLabel: monthLabel,
    dateLabel: dateLabel,
    formatPrice: formatPrice,
    vatNote: vatNote,
    formatDuration: formatDuration,
    sessionLabel: sessionLabel,
    addMonths: addMonths,
    leadingBlanks: leadingBlanks,
    dayView: dayView,
    occupancyView: occupancyView,
    slotView: slotView,
    errorFor: errorFor,
    availabilityError: availabilityError,
    hasAvailableDay: hasAvailableDay,
    diagnosticText: diagnosticText,
  };
});

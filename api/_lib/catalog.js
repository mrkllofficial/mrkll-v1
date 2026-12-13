"use strict";

// MRKLL price catalogue: the ONE server-side source of every price.
//
//   * Recording Sessions (paid online): final prices INCLUDING VAT. The
//     booking database holds the same amounts (supabase/seed.sql, table
//     packages); the checkout charges the database amount and refuses to
//     start a payment when it differs from this catalogue (no price drift).
//   * Studio Rental (request, nothing charged online): final prices
//     INCLUDING VAT, shown on the page and repeated in the request.
//   * Mixing & Mastering (paid online): the approved net prices of
//     migration 6 (table mix_services) + 21 % VAT, charged as two Stripe
//     lines (net + VAT). Shown publicly as the final total including VAT.
//
// The site generator (scripts/site/build.js) renders every page price from
// this module; tests compare it with seed.sql, migration 6 and the browser
// display copy (js/order-config.js). The browser never decides an amount.
//
// Tax: every service here is supplied from the studio in Barcelona to
// consumers, so Spanish IVA at the general rate (21 %) is applied to each
// item through its own `tax` entry. A different treatment (for example a
// business customer in another EU country, reverse charge) is NOT
// implemented: such a customer must be invoiced manually. The rate is
// declared per item, never assumed globally, so one item can change
// without touching the others. To be confirmed by the studio's tax adviser.

const TAX = {
  ES_IVA_GENERAL: { code: "ES_IVA_GENERAL", label: "IVA", bps: 2100 },
};

// VAT-inclusive prices (gross).
const RECORDING = {
  starter: { name: "Recording Starter", minutes: 120, grossCents: 6990, tax: TAX.ES_IVA_GENERAL },
  pro: { name: "Recording Pro", minutes: 240, grossCents: 12990, tax: TAX.ES_IVA_GENERAL },
  legend: { name: "Recording Legend", minutes: 360, grossCents: 18990, tax: TAX.ES_IVA_GENERAL },
};

const RENTAL = {
  "2": { label: "2 hours", minutes: 120, grossCents: 3990, tax: TAX.ES_IVA_GENERAL },
  "4": { label: "4 hours", minutes: 240, grossCents: 7490, tax: TAX.ES_IVA_GENERAL },
  "6": { label: "6 hours", minutes: 360, grossCents: 10990, tax: TAX.ES_IVA_GENERAL },
  day: { label: "Full day — 8 hours", minutes: 480, grossCents: 14990, tax: TAX.ES_IVA_GENERAL },
};

// VAT-exclusive approved prices (net), as in migration 6.
const MIX = {
  "mix-bv": { name: "Mix — Beat + Vocals", netCents: 8900, tax: TAX.ES_IVA_GENERAL },
  "mix-stems": { name: "Mix — Full Stems", netCents: 11900, tax: TAX.ES_IVA_GENERAL },
  master: { name: "Mastering", netCents: 4900, tax: TAX.ES_IVA_GENERAL },
  "mixmaster-bv": { name: "Mix + Master — Beat + Vocals", netCents: 13800, tax: TAX.ES_IVA_GENERAL },
  "mixmaster-stems": { name: "Mix + Master — Full Stems", netCents: 16800, tax: TAX.ES_IVA_GENERAL },
};

// VAT contained in a VAT-inclusive amount: integer cents, gross = net + tax.
function splitGross(grossCents, bps) {
  if (!Number.isSafeInteger(grossCents) || grossCents < 0 || !Number.isInteger(bps) || bps < 0) throw new Error("Invalid amount");
  const netCents = Math.round((grossCents * 10000) / (10000 + bps));
  return { grossCents, netCents, taxCents: grossCents - netCents, taxBps: bps };
}

// VAT added to a VAT-exclusive amount (same rounding as migration 6).
function fromNet(netCents, bps) {
  if (!Number.isSafeInteger(netCents) || netCents < 0 || !Number.isInteger(bps) || bps < 0) throw new Error("Invalid amount");
  const taxCents = Math.round((netCents * bps) / 10000);
  return { grossCents: netCents + taxCents, netCents, taxCents, taxBps: bps };
}

function recordingPrice(packageId) {
  const p = Object.prototype.hasOwnProperty.call(RECORDING, packageId) ? RECORDING[packageId] : null;
  return p ? { ...splitGross(p.grossCents, p.tax.bps), taxCode: p.tax.code, currency: "eur" } : null;
}

function rentalPrice(duration) {
  const r = Object.prototype.hasOwnProperty.call(RENTAL, duration) ? RENTAL[duration] : null;
  return r ? { ...splitGross(r.grossCents, r.tax.bps), taxCode: r.tax.code, currency: "eur" } : null;
}

function mixPrice(serviceId) {
  const m = Object.prototype.hasOwnProperty.call(MIX, serviceId) ? MIX[serviceId] : null;
  return m ? { ...fromNet(m.netCents, m.tax.bps), taxCode: m.tax.code, currency: "eur" } : null;
}

// Does a booking-database package row (table packages) match this catalogue?
// Returns null when it does, otherwise a value-free reason. The booking API
// refuses to sell a package whose stored price or length differs from the
// catalogue, so a customer is never charged an amount the site does not show.
function recordingMismatch(row) {
  if (!row) return "package_missing";
  const p = Object.prototype.hasOwnProperty.call(RECORDING, row.id) ? RECORDING[row.id] : null;
  if (!p) return "package_not_in_catalogue";
  if (Number(row.price_cents) !== p.grossCents) return "price_differs_from_catalogue";
  if (row.duration_minutes !== undefined && Number(row.duration_minutes) !== p.minutes) return "duration_differs_from_catalogue";
  if (row.currency !== undefined && String(row.currency).toLowerCase() !== "eur") return "currency_differs_from_catalogue";
  return null;
}

// "€69.90" (always two decimals).
function euros(cents) {
  return `€${(cents / 100).toFixed(2)}`;
}

module.exports = { TAX, RECORDING, RENTAL, MIX, splitGross, fromNet, recordingPrice, recordingMismatch, rentalPrice, mixPrice, euros };

"use strict";

// MRKLL price catalogue: the ONE server-side source of every price.
//
// Pricing rule (approved December 2026): every customer price is the FINAL
// price INCLUDING 21 % VAT and ends in ,89 (€64.89, €89.89 …). The
// customer pays exactly that amount; VAT is never added on top. The net
// amount and the VAT are worked out backwards from it (splitGross) and
// only shown as a breakdown.
//
//   * Recording Sessions: the booking database holds the same amounts
//     (table packages, migrations 11 and 12 / supabase/seed.sql); the checkout
//     refuses to start a payment when they differ from this catalogue.
//   * Studio Rental: shown on the page and repeated in the request.
//   * Mixing & Mastering: the database holds the same totals (table
//     mix_services.gross_cents, migrations 11 and 12), with net and VAT derived
//     the same way.
//
// The site generator (scripts/site/build.js) renders every page price from
// this module; tests compare it with seed.sql, migration 12 and the
// browser display copy (js/order-config.js). The browser never decides an
// amount.
//
// Tax: every service here is supplied from the studio in Barcelona to
// consumers, so Spanish IVA at the general rate (21 %) is applied to each
// item through its own `tax` entry. A different treatment (for example a
// business customer in another EU country, reverse charge) is NOT
// implemented: such a customer must be invoiced manually. The rate is
// declared per item, never assumed globally, so one item can change
// without touching the others. To be confirmed by the studio's tax adviser.

// Studio capacity (approved December 2026): at most 4 people in the studio
// at the same time (whether a recording engineer counts towards it is to be
// confirmed by MRKLL; the forms ask for the people coming). Enforced by the
// request endpoint (request-create.js) and mirrored by the request forms.
const STUDIO_MAX_PEOPLE = 4;

const TAX = {
  ES_IVA_GENERAL: { code: "ES_IVA_GENERAL", label: "IVA", bps: 2100 },
};

// Final prices, VAT INCLUDED (gross), in cents. Each ends in ,89.
const RECORDING = {
  starter: { name: "Recording Starter", minutes: 120, grossCents: 6489, tax: TAX.ES_IVA_GENERAL },
  pro: { name: "Recording Pro", minutes: 240, grossCents: 11989, tax: TAX.ES_IVA_GENERAL },
  legend: { name: "Recording Legend", minutes: 360, grossCents: 16989, tax: TAX.ES_IVA_GENERAL },
};

const RENTAL = {
  "2": { label: "2 hours", minutes: 120, grossCents: 3989, tax: TAX.ES_IVA_GENERAL },
  "4": { label: "4 hours", minutes: 240, grossCents: 7489, tax: TAX.ES_IVA_GENERAL },
  "6": { label: "6 hours", minutes: 360, grossCents: 10989, tax: TAX.ES_IVA_GENERAL },
  day: { label: "Full day — 8 hours", minutes: 480, grossCents: 14989, tax: TAX.ES_IVA_GENERAL },
};

const MIX = {
  "mix-bv": { name: "Mix — Beat + Vocals", grossCents: 8989, tax: TAX.ES_IVA_GENERAL },
  "mix-stems": { name: "Mix — Full Stems", grossCents: 14389, tax: TAX.ES_IVA_GENERAL },
  master: { name: "Mastering", grossCents: 4989, tax: TAX.ES_IVA_GENERAL },
  "mixmaster-bv": { name: "Mix + Master — Beat + Vocals", grossCents: 15889, tax: TAX.ES_IVA_GENERAL },
  "mixmaster-stems": { name: "Mix + Master — Full Stems", grossCents: 19889, tax: TAX.ES_IVA_GENERAL },
};

// Every catalogue price, for checks: each ends in ,89 and is VAT-inclusive.
function allPrices() {
  return [
    ...Object.entries(RECORDING).map(([id, p]) => ({ group: "recording", id, grossCents: p.grossCents })),
    ...Object.entries(RENTAL).map(([id, p]) => ({ group: "rental", id, grossCents: p.grossCents })),
    ...Object.entries(MIX).map(([id, p]) => ({ group: "mix", id, grossCents: p.grossCents })),
  ];
}

// VAT contained in a VAT-inclusive amount: integer cents, gross = net + tax.
function splitGross(grossCents, bps) {
  if (!Number.isSafeInteger(grossCents) || grossCents < 0 || !Number.isInteger(bps) || bps < 0) throw new Error("Invalid amount");
  const netCents = Math.round((grossCents * 10000) / (10000 + bps));
  return { grossCents, netCents, taxCents: grossCents - netCents, taxBps: bps };
}

// VAT added to a VAT-exclusive amount. No longer used for any catalogue
// price (every price is VAT-inclusive); kept for amounts typed as net.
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
  return m ? { ...splitGross(m.grossCents, m.tax.bps), taxCode: m.tax.code, currency: "eur" } : null;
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

// "€64.89" (always two decimals).
function euros(cents) {
  return `€${(cents / 100).toFixed(2)}`;
}

module.exports = { STUDIO_MAX_PEOPLE, TAX, RECORDING, RENTAL, MIX, allPrices, splitGross, fromNet, recordingPrice, recordingMismatch, rentalPrice, mixPrice, euros };

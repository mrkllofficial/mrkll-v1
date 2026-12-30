"use strict";

// MRKLL price catalogue: the ONE server-side source of every price.
//
// Pricing rule (approved December 2026, launch prices): every customer
// price is the FINAL price, in whole euros (€69, €129 …). The customer pays
// exactly that amount and nothing is ever added on top. The website, the
// WhatsApp messages, the e-mails and the staff area show that one amount
// and nothing else: no tax wording, no breakdown (MRKLL's decision,
// December 2026).
//
//   * Recording Sessions: the booking database holds the same amounts
//     (table packages, migration 16 / supabase/seed.sql); the checkout
//     refuses to start a payment when they differ from this catalogue.
//   * Studio Rental: shown on the page and repeated in the request.
//   * Mixing & Mastering: the database holds the same totals (table
//     mix_services.gross_cents, migration 16).
//
// The site generator (scripts/site/build.js) renders every page price from
// this module; tests compare it with seed.sql, migration 16 and the
// browser display copy (js/order-config.js). The browser never decides an
// amount.
//
// Bookkeeping only (never shown to anyone): the booking database keeps, for
// each amount, the part that is tax at the rate declared below, worked out
// backwards from the final price (splitGross). This keeps the stored
// orders, the Stripe records and the database checks of migrations 11–16
// consistent. The rate is declared per item, never assumed globally. To be
// confirmed by the studio's tax adviser.

// Studio capacity (approved December 2026): at most 4 people in the studio
// at the same time (whether a recording engineer counts towards it is to be
// confirmed by MRKLL; the forms ask for the people coming). Enforced by the
// request endpoint (request-create.js) and mirrored by the request forms.
const STUDIO_MAX_PEOPLE = 4;

const TAX = {
  ES_IVA_GENERAL: { code: "ES_IVA_GENERAL", bps: 2100 }, // bookkeeping only, never shown
};

// Final prices (launch prices, December 2026), in cents, whole euros.
const RECORDING = {
  starter: { name: "Recording Starter", minutes: 120, grossCents: 6900, tax: TAX.ES_IVA_GENERAL },
  pro: { name: "Recording Pro", minutes: 240, grossCents: 12900, tax: TAX.ES_IVA_GENERAL },
  legend: { name: "Recording Legend", minutes: 360, grossCents: 17900, tax: TAX.ES_IVA_GENERAL },
};

const RENTAL = {
  "2": { label: "2 hours", minutes: 120, grossCents: 3900, tax: TAX.ES_IVA_GENERAL },
  "4": { label: "4 hours", minutes: 240, grossCents: 7500, tax: TAX.ES_IVA_GENERAL },
  "6": { label: "6 hours", minutes: 360, grossCents: 10900, tax: TAX.ES_IVA_GENERAL },
  day: { label: "Full day — 8 hours", minutes: 480, grossCents: 13900, tax: TAX.ES_IVA_GENERAL },
};

const MIX = {
  "mix-bv": { name: "Mix — Beat + Vocals", grossCents: 8900, tax: TAX.ES_IVA_GENERAL },
  "mix-stems": { name: "Mix — Full Stems", grossCents: 14900, tax: TAX.ES_IVA_GENERAL },
  master: { name: "Mastering", grossCents: 4900, tax: TAX.ES_IVA_GENERAL },
  "mixmaster-bv": { name: "Mix + Master — Beat + Vocals", grossCents: 11900, tax: TAX.ES_IVA_GENERAL },
  "mixmaster-stems": { name: "Mix + Master — Full Stems", grossCents: 17900, tax: TAX.ES_IVA_GENERAL },
};

// Every catalogue price, for checks: each is a whole number of euros.
function allPrices() {
  return [
    ...Object.entries(RECORDING).map(([id, p]) => ({ group: "recording", id, grossCents: p.grossCents })),
    ...Object.entries(RENTAL).map(([id, p]) => ({ group: "rental", id, grossCents: p.grossCents })),
    ...Object.entries(MIX).map(([id, p]) => ({ group: "mix", id, grossCents: p.grossCents })),
  ];
}

// Bookkeeping split of a final amount: integer cents, gross = net + tax.
function splitGross(grossCents, bps) {
  if (!Number.isSafeInteger(grossCents) || grossCents < 0 || !Number.isInteger(bps) || bps < 0) throw new Error("Invalid amount");
  const netCents = Math.round((grossCents * 10000) / (10000 + bps));
  return { grossCents, netCents, taxCents: grossCents - netCents, taxBps: bps };
}

// Tax added to an amount typed as net. No longer used for any catalogue
// price (every price is final); kept for amounts typed as net.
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

// Recording prices as each booking-database migration left them, in order
// (cents, final prices). Used only to say WHICH migrations a database with
// an older stored price is still missing; never to sell anything.
const RECORDING_PRICE_HISTORY = [
  { step: "the original seed (before migration 8)", file: null, prices: { starter: 12000, pro: 20000, legend: 28000 } },
  { step: "migration 8", file: "20261217000000_final_prices.sql", prices: { starter: 6990, pro: 12990, legend: 18990 } },
  { step: "migration 11", file: "20261220000000_vat_inclusive_89.sql", prices: { starter: 6989, pro: 12989, legend: 18989 } },
  { step: "migration 12", file: "20261221000000_final_catalogue.sql", prices: { starter: 6489, pro: 12989, legend: 18989 } },
  { step: "migration 13", file: "20261222000000_recording_progressive_prices.sql", prices: { starter: 6489, pro: 11989, legend: 16989 } },
  { step: "migration 16", file: "20261230000000_launch_prices.sql", prices: { starter: 6900, pro: 12900, legend: 17900 } },
];

// Value-free explanation of a stored Recording price that differs from the
// catalogue: which migration left it, which migrations are certainly still
// missing, and which may be (when two steps leave the same price).
function recordingDriftDetail(packageId, storedCents) {
  const stored = Number(storedCents);
  const hits = RECORDING_PRICE_HISTORY.map((h, i) => (h.prices[packageId] === stored ? i : -1)).filter((i) => i >= 0);
  const p = Object.prototype.hasOwnProperty.call(RECORDING, packageId) ? RECORDING[packageId] : null;
  const head = `Package ${packageId}: stored ${euros(stored)}, catalogue ${p ? euros(p.grossCents) : "none"}.`;
  if (!hits.length) return `${head} This stored price was never set by a migration (changed by hand?): check supabase/status.sql.`;
  const last = hits[hits.length - 1];
  const name = (h) => `${h.file} (${h.step})`;
  const missing = RECORDING_PRICE_HISTORY.slice(last + 1).filter((h) => h.file).map(name);
  const maybe = RECORDING_PRICE_HISTORY.slice(hits[0] + 1, last + 1).filter((h) => h.file).map(name);
  return `${head} Left by ${hits.map((i) => RECORDING_PRICE_HISTORY[i].step).join(" or ")}. Still to apply: ${missing.join(", ") || "none"}`
    + (maybe.length ? `; also ${maybe.join(", ")} if supabase/status.sql does not show it applied.` : ".");
}

// "€69" for whole euros, "€69.50" otherwise.
function euros(cents) {
  const n = Number(cents);
  return n % 100 === 0 ? `€${n / 100}` : `€${(n / 100).toFixed(2)}`;
}

module.exports = { STUDIO_MAX_PEOPLE, TAX, RECORDING, RENTAL, MIX, allPrices, splitGross, fromNet, recordingPrice, recordingMismatch, recordingDriftDetail, RECORDING_PRICE_HISTORY, rentalPrice, mixPrice, euros };

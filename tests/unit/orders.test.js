"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const orders = require("../../api/_lib/orders");
const { validateOrder, buildOrderSessionParams } = require("../../api/_lib/mix-order-create");

const SQL = fs.readFileSync(path.join(__dirname, "../../supabase/migrations/20261215000000_mix_orders.sql"), "utf8");
// Migration 11 sets the final prices, VAT included (mix_services.gross_cents).
const SQL12 = fs.readFileSync(path.join(__dirname, "../../supabase/migrations/20261221000000_final_catalogue.sql"), "utf8");
const SQL15 = fs.readFileSync(path.join(__dirname, "../../supabase/migrations/20261224000000_mix_bundle_prices.sql"), "utf8");
// Migration 7 replaces mix_slots (adds "doubles"); its list is the current one.
const SQL7 = fs.readFileSync(path.join(__dirname, "../../supabase/migrations/20261216000000_mix_portal.sql"), "utf8");
const SECRET = "x".repeat(40);
const ID = "3f2b9c1e-8d4a-4b6f-9a1c-2e5d7f8a9b0c";

test("catalogue: JS mirror = migrations 6, 12 and 15 (final prices, VAT, file profiles)", () => {
  const rows = [...SQL.matchAll(/\('([a-z-]+)',\s*'[^']+',\s*(\d+),\s*(\d+),\s*'(\w+)',\s*(true|false),\s*\d\)/g)];
  assert.equal(rows.length, 5);
  const finals = SQL12.slice(SQL12.indexOf("set gross_cents = v.gross_cents"));
  const bundles = SQL15.slice(SQL15.indexOf("set gross_cents = v.gross_cents"));
  for (const [, id, , vat, profile, mastering] of rows) {
    const s = orders.SERVICES[id];
    assert.ok(s, id);
    const gross = new RegExp(`\\('${id}', (\\d+)\\)`).exec(bundles) || new RegExp(`\\('${id}', (\\d+)\\)`).exec(finals);
    assert.ok(gross, `migration 12 or 15 sets ${id}`);
    assert.equal(s.grossCents, Number(gross[1]), `${id}: final price = migration 12 (15 for Mix + Master)`);
    assert.equal(s.grossCents % 100, 89, `${id} ends in ,89`);
    assert.equal(orders.VAT_BPS, Number(vat));
    assert.equal(s.profile, profile, id);
    assert.equal(s.mastering, mastering === "true", id);
  }
  const slots = [...SQL7.matchAll(/\('(beat_vocals|stems|stereo)',\s*'(\w+)',\s*(true|false),\s*(\d)\)/g)];
  assert.equal(slots.length, 11);
  for (const profile of Object.keys(orders.SLOTS)) {
    const fromSql = slots.filter((m) => m[1] === profile).sort((a, b) => a[4] - b[4]).map((m) => [m[2], m[3] === "true"]);
    assert.deepEqual(orders.SLOTS[profile], fromSql, profile);
    for (const [slot] of fromSql) assert.ok(orders.SLOT_LABELS[slot], `label for ${slot}`);
  }
});

test("prices: final prices VAT included, net and VAT worked out backwards (never added on top)", () => {
  const t = Object.fromEntries(Object.keys(orders.SERVICES).map((id) => [id, orders.priceOf(id)]));
  assert.deepEqual(Object.fromEntries(Object.entries(t).map(([k, v]) => [k, [v.netCents, v.vatCents, v.totalCents]])), {
    "mix-bv": [7429, 1560, 8989], "mix-stems": [11892, 2497, 14389], master: [4123, 866, 4989],
    "mixmaster-bv": [10735, 2254, 12989], "mixmaster-stems": [14867, 3122, 17989],
  });
  for (const v of Object.values(t)) {
    assert.equal(v.netCents + v.vatCents, v.totalCents);
    assert.equal(v.totalCents % 100, 89);
  }
  assert.equal(orders.vatIncluded(8989), 1560);
  assert.equal(orders.priceOf("nope"), null);
});

test("upload link: secret + random nonce, only the SHA-256 is stored, lookup by hash", async () => {
  const NONCE = "ab".repeat(32);
  const token = orders.deriveUploadToken(SECRET, ID, 3, NONCE);
  assert.match(token, orders.TOKEN_RE);
  assert.equal(orders.deriveUploadToken(SECRET, ID, 3, NONCE), token, "same version, same link (e-mails can be re-sent)");
  assert.notEqual(orders.deriveUploadToken("y".repeat(40), ID, 3, NONCE), token, "the nonce alone is not enough");
  assert.notEqual(orders.deriveUploadToken(SECRET, ID, 3, "cd".repeat(32)), token, "the secret alone is not enough");
  assert.notEqual(orders.deriveUploadToken(SECRET, ID, 4, NONCE), token);
  assert.throws(() => orders.deriveUploadToken(SECRET, ID, 3, "short"));
  assert.match(orders.hashToken(token), /^[0-9a-f]{64}$/);
  assert.notEqual(orders.hashToken(token), token);
  // issue: nonce from the database, hash registered, token never stored
  const stored = [];
  const repo = {
    async mixLinkNonce() { return { version: 3, nonce: NONCE }; },
    async mixRegisterToken(id, v, hash) { stored.push([id, v, hash]); return true; },
    async mixOrderByToken(hash) { return stored.some((r) => r[2] === hash) ? { id: ID } : null; },
  };
  assert.equal(await orders.issueUploadToken(repo, ID, SECRET), token);
  assert.deepEqual(stored, [[ID, 3, orders.hashToken(token)]]);
  assert.doesNotMatch(JSON.stringify(stored), new RegExp(token));
  assert.deepEqual(await orders.orderByToken(repo, token), { id: ID });
  assert.equal(await orders.orderByToken(repo, token.slice(0, -1) + (token.endsWith("A") ? "B" : "A")), null);
  assert.equal(await orders.orderByToken(repo, token + "A"), null, "wrong length: no database lookup");
  assert.equal(await orders.orderByToken(repo, null), null);
  assert.equal(orders.uploadUrl("https://mrkll.com", token), `https://mrkll.com/upload.html#t=${token}`);
  assert.equal(await orders.issueUploadUrl(repo, "https://mrkll.com", ID, SECRET), `https://mrkll.com/upload.html#t=${token}`);
  assert.throws(() => orders.getLinkSecret({ ORDER_LINK_SECRET: "short" }), /at least 32/);
  assert.throws(() => orders.getLinkSecret({}), /ORDER_LINK_SECRET/);
});

test("link rules: version, revocation, payment, expiry", () => {
  const now = Date.parse("2027-01-10T10:00:00Z");
  const paid = { status: "paid", linkVersion: 2, linkRevokedAt: null, linkExpiresAt: "2027-02-01T00:00:00Z" };
  assert.equal(orders.linkProblem(paid, 2, now), null);
  assert.equal(orders.linkProblem(paid, 1, now), "LINK_INVALID");
  assert.equal(orders.linkProblem(null, 1, now), "LINK_INVALID");
  assert.equal(orders.linkProblem({ ...paid, linkRevokedAt: "2027-01-01" }, 2, now), "LINK_REVOKED");
  assert.equal(orders.linkProblem({ ...paid, status: "refunded", linkRevokedAt: "2027-01-01" }, 2, now), "ORDER_REFUNDED");
  assert.equal(orders.linkProblem({ ...paid, status: "pending_payment" }, 2, now), "ORDER_NOT_PAID");
  assert.equal(orders.linkProblem({ ...paid, status: "needs_review" }, 2, now), "ORDER_UNDER_REVIEW");
  assert.equal(orders.linkProblem({ ...paid, linkExpiresAt: "2027-01-10T09:59:59Z" }, 2, now), "LINK_EXPIRED");
});

test("portal view: no e-mail, phone, payment or Drive ids; delivery link only when completed", () => {
  const o = {
    reference: "MIX-1", serviceId: "master", serviceName: "Mastering", customerName: "Ana", customerEmail: "a@b.co", customerPhone: "+34",
    fileProfile: "stereo", netCents: 4123, vatCents: 866, totalCents: 4989, currency: "eur", productionStatus: "in_production",
    driveFolderId: "FOLDER", checkoutSessionId: "cs_test_x", deliveryUrl: "https://x", slots: [{ slot: "stereo_mix", required: true, received: true }],
    files: [{ id: "f", slot: "stereo_mix", fileName: "a.wav", sizeBytes: "10", status: "rejected", checkNote: "Clipping", driveFileId: "D", clientMd5: "m" }],
  };
  const p = orders.publicOrder(o);
  assert.doesNotMatch(JSON.stringify(p), /a@b\.co|\+34|FOLDER|cs_test|"D"/);
  assert.equal(p.deliveryUrl, null);
  assert.equal(p.files[0].checkNote, "Clipping");
  assert.equal(p.slots[0].label, "Final stereo mix");
  assert.equal(orders.publicOrder({ ...o, productionStatus: "completed" }).deliveryUrl, "https://x");
  // with the portal extras: lifecycle, artist, warnings and format, never analysis internals
  const extras = {
    lifecycle: "awaiting_technician_review", artistName: "Lil Test", originalsFolderId: "ORIG", driveSubfolders: { "02_DRUMS": "SUB" },
    analysis: [
      { fileId: "f", source: "browser", warnings: ["clipping"], metadata: { header: { sampleRate: 48000, bitDepth: 24, channels: 2, durationSec: 10 } } },
      { fileId: "f", source: "server_header", warnings: ["clipping", "mono_content"], metadata: { header: { sampleRate: 44100, bitDepth: 24, channels: 2, durationSec: 10 } } },
    ],
    classifications: [{ fileId: "f", category: "kick", confidence: 0.9 }],
    copies: [{ driveFileId: "COPY" }],
    jobs: [{ status: "done", result: { files: [{ fileId: "f", warnings: ["looks_like_vocal", "x y"] }] } }],
  };
  const q = orders.publicOrder(o, extras);
  assert.equal(q.customerStatus, "awaiting_technical_review");
  assert.equal(q.artistName, "Lil Test");
  assert.deepEqual(q.files[0].warnings, ["clipping", "mono_content", "looks_like_vocal"]);
  assert.deepEqual(q.files[0].format, { sampleRate: 44100, bitDepth: 24, channels: 2, durationSec: 10 }, "server header wins over the browser");
  assert.doesNotMatch(JSON.stringify(q), /ORIG|SUB|COPY|kick|0\.9/);
  for (const l of ["pending_payment", "paid_awaiting_files", "upload_in_progress", "awaiting_analysis", "analysis_in_progress",
    "awaiting_technician_review", "files_received", "ready_for_production", "in_production", "completed", "cancelled", "refunded", "archived", "payment_review"]) {
    assert.ok(orders.CUSTOMER_STATUS[l], l);
  }
});

test("order form validation", () => {
  const ok = validateOrder({ serviceId: "mix-bv", name: "  Ana   García ", email: "ANA@EXAMPLE.COM", phone: "", trackTitle: "Night", terms: true });
  assert.deepEqual(ok.data, { serviceId: "mix-bv", name: "Ana García", email: "ana@example.com", phone: "", trackTitle: "Night", artistName: "" });
  assert.equal(validateOrder({ serviceId: "mix-bv", name: "Ana", email: "a@b.co", artistName: "  Lil   Test ", terms: true }).data.artistName, "Lil Test");
  assert.deepEqual(validateOrder({ serviceId: "x", name: "A", email: "a@", phone: "abc", trackTitle: "t".repeat(121), artistName: "<b>", terms: "yes" }).fields.sort(),
    ["artistName", "email", "name", "phone", "serviceId", "terms", "trackTitle"]);
});

test("Stripe session: amounts from the order, tagged as an order, card only", () => {
  const p = buildOrderSessionParams({
    order: { id: ID, reference: "MIX-AB", serviceId: "master", serviceName: "Mastering", trackTitle: "", netCents: 4123, vatCents: 866, vatBps: 2100,
      totalCents: 4989, currency: "eur", customerEmail: "a@b.co" },
    siteUrl: "https://mrkll.com", nowMs: 0,
  });
  assert.deepEqual(p.line_items.map((l) => l.price_data.unit_amount), [4989], "one line: the final price, VAT included — no VAT added on top");
  assert.match(p.line_items[0].price_data.product_data.description, /VAT included \(IVA 21 %: 8\.66 EUR\)/);
  assert.equal(p.metadata.kind, "mix_order");
  assert.equal(p.payment_intent_data.metadata.order_id, ID);
  assert.equal(p.expires_at, 3600);
  assert.equal(p.cancel_url, "https://mrkll.com/order.html?service=master&cancelled=1");
});

test("display catalogue (js/order-config.js) and page prices = server catalogue", () => {
  global.window = {};
  delete require.cache[require.resolve("../../js/order-config.js")];
  require("../../js/order-config.js");
  const shown = global.window.MrkllOrders || globalThis.MrkllOrders;
  delete global.window;
  const { PRICE_CENTS, VAT_BPS } = require("../../scripts/site/build.js");
  assert.equal(shown.VAT_BPS, orders.VAT_BPS);
  assert.equal(VAT_BPS, orders.VAT_BPS);
  assert.deepEqual(Object.keys(shown.SERVICES).sort(), Object.keys(orders.SERVICES).sort());
  for (const [id, s] of Object.entries(orders.SERVICES)) {
    assert.equal(shown.SERVICES[id].grossCents, s.grossCents, id);
    assert.equal(shown.SERVICES[id].name, s.name, id);
    assert.equal(shown.SERVICES[id].profile, s.profile, id);
    assert.equal(shown.SERVICES[id].page, s.page, id);
    assert.equal(PRICE_CENTS[id], s.grossCents, `site price ${id}`);
    assert.equal(shown.vatIncluded(s.grossCents), orders.vatIncluded(s.grossCents), id);
    assert.match(shown.SERVICES[id].time, /^Usually \d+–\d+ working days/, `${id}: an estimate, worded as one`);
  }
  for (const slot of Object.keys(orders.SLOT_LABELS)) assert.ok(shown.SLOT_HINTS[slot], `hint for ${slot}`);
  assert.equal(shown.euros(8989), "€89.89");
});

test("ordering fails closed when migration 7 is missing: no order row, no Stripe session", async () => {
  const { createMixOrderHandler } = require("../../api/_lib/mix-order-create");
  const { postJson, SITE } = require("../helpers/http");
  const calls = [];
  const repo = {
    async mixLifecycle() { calls.push("probe"); const e = new Error("function public.mix_lifecycle(uuid) does not exist"); e.code = "42883"; throw e; },
    async mixCreateOrder() { calls.push("create"); return { id: "x" }; },
  };
  const stripe = { checkout: { sessions: { async create() { calls.push("stripe"); return { id: "cs_test_x", url: "https://x" }; } } } };
  const handler = createMixOrderHandler({
    getRepository: () => repo, getStripe: () => stripe, getSite: () => ({ siteUrl: SITE, allowedOrigins: new Set([SITE]) }),
    getSalt: () => "s".repeat(40), env: { VERCEL_ENV: "preview" },
  });
  const r = await postJson(handler, { serviceId: "master", name: "Ana", email: "ana@example.com", phone: "", trackTitle: "x",
    terms: true, website: "", elapsedMs: 5000 });
  assert.equal(r.status, 503);
  assert.deepEqual(calls, ["probe"], "nothing created, nothing charged");
  assert.equal(r.json.error.code, "SERVICE_UNAVAILABLE");
  assert.match(JSON.stringify(r.json), /orders_not_installed/);
});

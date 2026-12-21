"use strict";

// js/whatsapp.js (the WhatsApp booking request) and the server-side switch
// that keeps online payments off (api/_lib/payments-gate.js).

const test = require("node:test");
const assert = require("node:assert/strict");
const wa = require("../../js/whatsapp.js");
const { onlinePaymentsEnabled } = require("../../api/_lib/payments-gate");

function decode(link) {
  const u = new URL(link);
  return { host: u.host, path: u.pathname, text: u.searchParams.get("text"), params: [...u.searchParams.keys()] };
}

test("the official number, exactly", () => {
  assert.equal(wa.NUMBER, "34644136936");
  assert.equal(wa.DISPLAY_NUMBER, "+34 644 136 936");
  assert.equal(wa.BASE_URL, "https://wa.me/34644136936");
  assert.match(wa.url("x"), /^https:\/\/wa\.me\/34644136936\?text=x$/);
});

test("the link carries only the message, correctly encoded, and decodes back to it exactly", () => {
  const text = "Hello & welcome? #1 100% + tax = €119.89 / día ñ ü — «quotes» \"double\" 'single' <b>x</b>\nnew line\n\n🎤🎧 emoji 漢字 a=b&c=d";
  const link = wa.url(text);
  const d = decode(link);
  assert.equal(d.host, "wa.me");
  assert.equal(d.path, "/34644136936");
  assert.deepEqual(d.params, ["text"], "nothing else in the URL");
  assert.equal(d.text, text);
  assert.doesNotMatch(link.slice(link.indexOf("=") + 1), /[ \n&#+<>"?=]/, "spaces, line breaks and reserved characters are encoded");
  assert.ok(link.includes("%26") && link.includes("%23") && link.includes("%2B") && link.includes("%0A") && link.includes("%E2%82%AC"));
  // A "+" must never stand for a space (WhatsApp would show it as "+").
  assert.equal(wa.url("a b+c"), "https://wa.me/34644136936?text=a%20b%2Bc");
});

function sample(overrides) {
  return Object.assign({
    title: "Recording session",
    reference: wa.reference("recording", ["pro", "2026-12-19", "14:00", "Ana López", "ana@example.com", "", ""]),
    details: [["Service", "Recording session with engineer"], ["Package", "Pro"], ["Date", "19 December 2026"],
      ["Time", "14:00 – 18:00 (Barcelona time)"], ["Duration", "4 hours"], ["Empty", ""]],
    price: wa.priceLines(11989),
    contact: [["Name", "Ana López"], ["Email", "ana@example.com"], ["Phone", ""]],
    notes: "",
  }, overrides || {});
}

test("the message: professional, complete, in English, no empty rows, no payment details", () => {
  const text = wa.message(sample());
  assert.match(text, /^Hello MRKLL Studios, I would like to request confirmation of the following:/);
  assert.match(text, /\*BOOKING REQUEST — RECORDING SESSION\*/);
  assert.match(text, /\nReference: MRK-REC-[0-9A-Z]{8}\n/);
  for (const line of ["Service: Recording session with engineer", "Package: Pro", "Date: 19 December 2026", "Time: 14:00 – 18:00 (Barcelona time)",
    "Duration: 4 hours", "Total: €119.89 (VAT included)", "of which VAT (21 %): €20.81", "Net amount: €99.08", "Name: Ana López", "Email: ana@example.com"]) {
    assert.ok(text.includes(line), line);
  }
  assert.doesNotMatch(text, /Empty:|Phone:/, "empty values are left out");
  assert.doesNotMatch(text, /\*Notes\*/, "no notes heading without notes");
  assert.match(text, /request, not a confirmed booking, until MRKLL confirms it\. No payment has been made\.$/);
  assert.doesNotMatch(text, /card|iban|cvc|stripe|paid\b/i);
});

test("customer text cannot break the layout or hide characters", () => {
  const text = wa.message(sample({
    contact: [["Name", "Ana\nLópez‮\u0000​  Jr"], ["Email", "a@b.co"]],
    notes: "Line 1\r\nLine 2\n\n\n\n\nLine 3\u0007",
  }));
  assert.ok(text.includes("Name: Ana López Jr"), "single-line values stay on one line, control and direction marks removed");
  assert.ok(text.includes("*Notes*\nLine 1\nLine 2\n\nLine 3\n"), "notes keep at most one empty line");
  assert.doesNotMatch(text, /[\u0000-\u0009\u000B-\u001F‮​]/);
});

test("long messages: notes are capped, the whole link stays a safe length and round-trips", () => {
  const long = ("Señal & ruido #" + "ñ€🎤".repeat(3) + " ").repeat(200);
  const text = wa.message(sample({ notes: long }));
  const notes = text.split("*Notes*\n")[1].split("\n\nI understand")[0];
  assert.ok(notes.length <= wa.MAX_NOTES, `notes capped at ${wa.MAX_NOTES} (got ${notes.length})`);
  assert.ok(notes.endsWith("…"));
  const link = wa.url(text);
  assert.equal(decode(link).text, text);
  assert.ok(link.length < 8000, `encoded link length ${link.length}`);
  const value = wa.message(sample({ contact: [["Name", "x".repeat(500)]] }));
  assert.ok(/Name: x{199}…/.test(value) && !/x{200}/.test(value), "single values are capped too");
});

test("reference: stable for the same request (duplicates are recognisable), new for any change", () => {
  const parts = ["pro", "2026-12-19", "14:00", "Ana", "ana@example.com", "", "notes"];
  const a = wa.reference("recording", parts);
  assert.equal(wa.reference("recording", parts.slice()), a);
  assert.equal(wa.reference("recording", ["PRO", "2026-12-19", "14:00", " Ana ", "ANA@example.com", "", "notes"]), a, "case and spacing do not matter");
  assert.notEqual(wa.reference("recording", ["pro", "2026-12-19", "15:00", "Ana", "ana@example.com", "", "notes"]), a);
  assert.notEqual(wa.reference("rental", parts), a);
  assert.match(wa.reference("rental", parts), /^MRK-RNT-[0-9A-Z]{8}$/);
  assert.match(wa.reference("mix", parts), /^MRK-MIX-[0-9A-Z]{8}$/);
  assert.match(wa.reference("project", parts), /^MRK-REQ-[0-9A-Z]{8}$/);
  assert.doesNotMatch(a, /ana|example|2026/i, "the reference reveals nothing about the request");
  const seen = new Set();
  for (let i = 0; i < 5000; i++) seen.add(wa.reference("recording", ["pro", "2026-12-19", "14:00", "Customer " + i]));
  assert.equal(seen.size, 5000, "no collisions in 5000 different requests");
});

test("euros", () => {
  assert.equal(wa.euros(6489), "€64.89");
  assert.equal(wa.euros(8989), "€89.89");
  assert.equal(wa.euros(7429), "€74.29");
  assert.equal(wa.euros("x"), "");
});

test("online payments are off unless ONLINE_PAYMENTS=enabled is set explicitly", () => {
  assert.equal(onlinePaymentsEnabled({}), false);
  assert.equal(onlinePaymentsEnabled({ ONLINE_PAYMENTS: "" }), false);
  assert.equal(onlinePaymentsEnabled({ ONLINE_PAYMENTS: "true" }), false);
  assert.equal(onlinePaymentsEnabled({ ONLINE_PAYMENTS: "1" }), false);
  assert.equal(onlinePaymentsEnabled({ ONLINE_PAYMENTS: "disabled" }), false);
  assert.equal(onlinePaymentsEnabled({ ONLINE_PAYMENTS: "enabled" }), true);
  assert.equal(onlinePaymentsEnabled({ ONLINE_PAYMENTS: " Enabled " }), true);
});

function fakeRes() {
  const res = { statusCode: 200, headers: {}, body: "" };
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  res.getHeader = (k) => res.headers[k.toLowerCase()];
  res.end = (b) => { res.body = b || ""; res.ended = true; };
  res.status = (c) => { res.statusCode = c; return res; };
  return res;
}

for (const [name, load] of [
  ["POST /api/create-checkout-session", () => require("../../api/create-checkout-session")],
  ["POST /api/mix-orders?op=create", () => require("../../api/mix-orders")],
]) {
  test(`${name}: the deployed handler refuses to start a payment while online payments are off, before touching anything`, async () => {
    const saved = process.env.ONLINE_PAYMENTS;
    delete process.env.ONLINE_PAYMENTS;
    try {
      const handler = load();
      const req = { method: "POST", url: "/api/x?op=create", query: { op: "create" }, headers: { "content-type": "application/json", origin: "https://mrkll.com" } };
      // Any read of the body, the database or Stripe would throw: none may happen.
      req.on = () => { throw new Error("the body must not be read"); };
      const res = fakeRes();
      await handler(req, res);
      assert.equal(res.statusCode, 403);
      const json = JSON.parse(res.body);
      assert.equal(json.error.code, "ONLINE_PAYMENTS_DISABLED");
      assert.match(json.error.message, /WhatsApp/);
    } finally {
      if (saved === undefined) delete process.env.ONLINE_PAYMENTS; else process.env.ONLINE_PAYMENTS = saved;
    }
  });
}

test("prices: final and VAT included — the breakdown is worked out backwards, never added on top", () => {
  const catalog = require("../../api/_lib/catalog");
  const taxBps = 2100;
  for (const { grossCents } of catalog.allPrices()) {
    const server = catalog.splitGross(grossCents, taxBps);
    const p = wa.priceSplit(grossCents, null, taxBps);
    assert.deepEqual([p.gross, p.net, p.vat], [server.grossCents, server.netCents, server.taxCents], `${grossCents}: same rounding as the server`);
    assert.equal(p.net + p.vat, grossCents, "net + VAT = the price shown");
    assert.equal(grossCents % 100, 89);
  }
  assert.equal(wa.priceSummary(14989), "€149.89 (VAT included: €123.88 net + €26.01 VAT 21 %)");
  assert.equal(wa.vatBreakdown(3989), "VAT included: €32.97 net + €6.92 VAT 21 %");
  assert.deepEqual(wa.priceLines(11989, 2081, 2100), [["Total", "€119.89 (VAT included)"], ["of which VAT (21 %)", "€20.81"], ["Net amount", "€99.08"]]);
  assert.deepEqual(wa.priceLines(11989, 99999), wa.priceLines(11989), "an impossible VAT from outside is recomputed");
  assert.deepEqual(wa.priceLines(0), [], "no price, no price lines");
  assert.equal(wa.priceSummary(null), "");
  const text = wa.message(sample({ price: wa.priceLines(16989) }));
  assert.match(text, /Total: €169\.89 \(VAT included\)\nof which VAT \(21 %\): €29\.49\nNet amount: €140\.40/);
  assert.doesNotMatch(text, /\+ VAT|excl\. VAT|plus VAT/i);
});

test("clothing reservation message: product, optional size, image link, not a purchase or confirmed order", () => {
  const wa = require("../../js/whatsapp.js");
  const text = wa.clothingReservation({ product: "MRKLL Sweatshirt", size: "M", imageUrl: "https://mrkll.com/images/opt/img-26-clothing-piece02.jpg" });
  assert.equal(text, [
    "Hello MRKLL, I would like to express my interest in reserving the MRKLL Sweatshirt, size M.",
    "I understand this is a reservation request and not a purchase or confirmed order. Please let me know the next steps.",
    "",
    "Product image: https://mrkll.com/images/opt/img-26-clothing-piece02.jpg",
  ].join("\n"));
  // No size given: no size line; only an https image link is added.
  const plain = wa.clothingReservation({ product: "MRKLL Bandana", imageUrl: "javascript:alert(1)" });
  assert.ok(!/size/i.test(plain));
  assert.ok(!/Product image|javascript/.test(plain));
  // Control characters are removed; the link goes to the official number.
  assert.ok(!/\u202e/.test(wa.clothingReservation({ product: "MRKLL\u202e Bandana" })));
  const link = wa.clothingReservationUrl({ product: "MRKLL Bandana" });
  assert.ok(link.startsWith("https://wa.me/34644136936?text="));
  assert.equal(decodeURIComponent(link.split("?text=")[1]), wa.clothingReservation({ product: "MRKLL Bandana" }));
  assert.ok(!/€|pay|deposit/i.test(text.replace("not a purchase or confirmed order", "")), "nothing about payment");
  assert.throws(() => wa.clothingReservation({}), /product required/);
});

test("message: a Contact or Records message has its own greeting, heading, long texts with line breaks and closing", () => {
  const text = wa.message({
    greeting: "Hello MRKLL Records, I would like to introduce myself and my music:",
    heading: "Records submission",
    title: "Beatmaker",
    details: [["Name", "Leo"], ["Email", "leo@example.com"], ["Phone", ""]],
    texts: [["About me and my music", "Line one\r\nLine two\n\n\n\nLine three"], ["Link", "https://example.com/beat"], ["Empty", "  "]],
    notes: "",
    closing: "Sent from the Records page of the MRKLL website.",
  });
  assert.match(text, /^Hello MRKLL Records, I would like to introduce myself and my music:\n\n\*RECORDS SUBMISSION — BEATMAKER\*/);
  assert.match(text, /\*About me and my music\*\nLine one\nLine two\n\nLine three/);
  assert.match(text, /\*Link\*\nhttps:\/\/example\.com\/beat/);
  assert.doesNotMatch(text, /Phone|Empty|\*Notes\*|not a confirmed booking|payment/, "empty values and the booking closing are left out");
  assert.ok(text.endsWith("Sent from the Records page of the MRKLL website."));
  const long = wa.message({ title: "x", texts: [["About", "y".repeat(5000)]], closing: "" });
  assert.ok(/y{1400}/.test(long) && !/y{1500}/.test(long) && long.endsWith("…"), "a long text is capped");
  // The booking default stays as it was.
  assert.match(wa.message({ title: "Recording session" }), /^Hello MRKLL Studios[\s\S]*\*BOOKING REQUEST — RECORDING SESSION\*[\s\S]*No payment has been made\.$/);
});

test("WhatsApp flow: opens the official conversation at once with the message, no server and no e-mail; double press ignored", async () => {
  const opened = [];
  let fetched = 0;
  const savedFetch = global.fetch;
  global.fetch = () => { fetched++; return Promise.reject(new Error("no network expected")); };
  try {
    const submit = wa.createWhatsAppFlow({ open: (link) => opened.push(link) });
    let text = "Hello MRKLL — request 1";
    const req = { kind: "recording", serviceId: "pro", date: "2027-03-10", time: "12:00", summary: [["Package", "Pro"]], compose: (ref) => `${text} · ${ref}` };
    const r = await submit(req);
    assert.equal(r.opened, true);
    assert.match(r.reference, /^MRK-REC-[0-9A-Z]{8}$/);
    assert.equal(opened.length, 1);
    const u = new URL(opened[0]);
    assert.equal(u.origin + u.pathname, "https://wa.me/34644136936");
    assert.equal(u.searchParams.get("text"), `Hello MRKLL — request 1 · ${r.reference}`);
    assert.equal(await submit(req), null, "a second press within a few seconds is ignored");
    assert.equal(opened.length, 1);
    assert.equal(fetched, 0, "nothing is sent to a server");
    // A message without a kind (Contact, Records) carries no reference.
    const plain = wa.createWhatsAppFlow({ open: (link) => opened.push(link) });
    text = "Hello MRKLL — enquiry";
    const p = await plain({ summary: [], compose: (ref) => `${text}${ref ? " " + ref : ""}` });
    assert.equal(p.reference, "");
    assert.equal(new URL(opened[1]).searchParams.get("text"), "Hello MRKLL — enquiry");
  } finally {
    global.fetch = savedFetch;
  }
  const src = require("fs").readFileSync(require("path").join(__dirname, "../../js/whatsapp.js"), "utf8");
  const flow = src.slice(src.indexOf("function createWhatsAppFlow("), src.indexOf("function summaryOf("));
  assert.doesNotMatch(flow, /fetch|ENDPOINT|XMLHttpRequest/, "the WhatsApp flow never calls the server");
  const shown = src.slice(src.indexOf("function showWhatsApp("), src.indexOf("function showWhatsAppChanged("));
  assert.match(shown, /Continue on WhatsApp to send your request/);
  assert.match(shown, /Nothing reaches us until you do/);
  assert.doesNotMatch(shown, /Request sent|has been sent|received|e-mail/i, "never claims it was sent");
});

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
    opening: "Hi MRKLL! I'd like to book a recording session at MRKLL Studios, with your engineer.",
    paragraphs: ["I've chosen Recording Pro: 4 hours on " + wa.longDate("2026-12-28") + ", from 15:30 to 19:30 (Barcelona time), for 2 people.",
      "The price is " + wa.priceSentence(11989) + "."],
    texts: [["Notes", ""]],
    closing: "Could you confirm it for me? Thanks!",
    name: "Ana López",
    contact: ["ana@example.com", ""],
  }, overrides || {});
}

test("the message: natural sentences, every selection exactly, no empty fields, no reference, no payment details", () => {
  const text = wa.letter(sample());
  assert.equal(text, [
    "Hi MRKLL! I'd like to book a recording session at MRKLL Studios, with your engineer.",
    "",
    "I've chosen Recording Pro: 4 hours on Monday 28 December 2026, from 15:30 to 19:30 (Barcelona time), for 2 people.",
    "",
    "The price is €119.89, VAT included (€99.08 + €20.81 VAT at 21 %).",
    "",
    "Could you confirm it for me? Thanks!",
    "",
    "Ana López",
  ].join("\n"), "the e-mail a caller passes is never written into the message");
  assert.doesNotMatch(text, /Notes|MRK-|Reference|\*/, "no empty notes, no internal reference, no headings");
  assert.doesNotMatch(text, /card|iban|cvc|stripe|paid\b/i);
  // A list for commercial details, the customer's words kept as written.
  const order = wa.letter({ opening: "Hi MRKLL!", body: "My own words,\nkept.", facts: { heading: "My order", rows: [["Service", "Mastering"], ["Artist", ""], ["Price", "€49.89"]] },
    texts: [["Notes", "Line 1\nLine 2"]], name: "Leo", contact: ["leo@example.com", "+34 600 000 000"] });
  assert.equal(order, "Hi MRKLL!\n\nMy own words,\nkept.\n\n*My order*\nService: Mastering\nPrice: €49.89\n\nNotes:\nLine 1\nLine 2\n\nLeo\n+34 600 000 000");
});

test("no customer e-mail address in any WhatsApp message; only contact@mrkll.com may appear", () => {
  const personal = ["ana@example.com", "Marakelle.Music+demo@gmail.com", "leo_b@studio.co.uk"];
  const text = wa.letter({
    opening: "Hi MRKLL! I'd like to rent the studio.",
    body: "Write to me at ana@example.com or Marakelle.Music+demo@gmail.com, please.",
    paragraphs: ["Would it be possible on " + wa.longDate("2027-01-14") + ", from 10:00 to 12:00 (Barcelona time)? That's the 2-hour rental, for 2 people, for recording.",
      "The price on the website is " + wa.priceSentence(3989) + "."],
    facts: { heading: "A few details", rows: [["Instagram", "@ana.band"], ["Artist / company", "Ana (leo_b@studio.co.uk)"]] },
    texts: [["Links", "https://www.tiktok.com/@anaband/video/1\nhttps://medium.com/@ana.g/post"], ["Notes", "I wrote to contact@mrkll.com too.\nCC: leo_b@studio.co.uk"]],
    closing: "Thanks!",
    name: "Ana García ana@example.com",
    contact: ["ana@example.com", "+34 600 000 000", "mailto:leo_b@studio.co.uk"],
  });
  for (const address of personal) {
    assert.ok(!text.toLowerCase().includes(address.toLowerCase()), `${address} is not in the message\n---\n${text}`);
    assert.ok(!decodeURIComponent(wa.url(text)).toLowerCase().includes(address.toLowerCase()));
  }
  assert.equal(wa.hasEmail(text), false);
  // Everything else is kept: selections, date, time, people, price and VAT, the customer's words.
  for (const part of ["Thursday 14 January 2027, from 10:00 to 12:00 (Barcelona time)", "for 2 people, for recording",
    "€39.89, VAT included (€32.97 + €6.92 VAT at 21 %)", "Write to me at or, please.", "Instagram: @ana.band", "Artist / company: Ana",
    "https://www.tiktok.com/@anaband/video/1", "https://medium.com/@ana.g/post", "I wrote to contact@mrkll.com too.", "CC:",
    "Thanks!\n\nAna García\n+34 600 000 000"]) {
    assert.ok(text.includes(part), `message has: ${part}\n---\n${text}`);
  }
  assert.ok(text.endsWith("Ana García\n+34 600 000 000"), "signature: name and phone only");
  // MRKLL's public address is the one address a message may name.
  assert.equal(wa.withoutEmails("Write to contact@mrkll.com or CONTACT@MRKLL.COM"), "Write to contact@mrkll.com or CONTACT@MRKLL.COM");
  assert.equal(wa.hasEmail("contact@mrkll.com"), false);
  assert.equal(wa.PUBLIC_EMAIL, "contact@mrkll.com");
  // The last line of defence: url() takes an address out even if a caller left one in.
  assert.equal(wa.url("Hi, I'm ana@example.com."), "https://wa.me/34644136936?text=" + encodeURIComponent("Hi, I'm."));
  // Clothing reservations carry no customer data at all.
  assert.equal(wa.hasEmail(wa.clothingReservation({ product: "MRKLL Bandana", size: "M", imageUrl: "https://mrkll.com/images/opt/x.jpg" })), false);
});

test("no flow passes the customer's e-mail to the WhatsApp message", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const dir = path.join(__dirname, "../../js");
  for (const file of ["booking.js", "rental.js", "order.js", "inquiry-form.js"]) {
    const src = fs.readFileSync(path.join(dir, file), "utf8");
    const calls = src.split("wa.letter(").slice(1).map((c) => c.slice(0, c.indexOf("});")));
    assert.ok(calls.length >= 1, `${file} builds a WhatsApp message`);
    for (const call of calls) assert.doesNotMatch(call, /email/i, `${file}: the e-mail field is not used in wa.letter()`);
  }
});

test("dates: the chosen calendar day, whatever the time zone", () => {
  assert.equal(wa.longDate("2026-12-28"), "Monday 28 December 2026");
  assert.equal(wa.longDate("2027-01-01"), "Friday 1 January 2027");
  assert.equal(wa.longDate("2028-02-29"), "Tuesday 29 February 2028");
  assert.equal(wa.longDate("2027-03-28"), "Sunday 28 March 2027", "the clock change does not move the day");
  assert.equal(wa.longDate("2027-02-30"), "2027-02-30", "an impossible date is never turned into another one");
});

test("customer text cannot break the layout or hide characters", () => {
  const text = wa.letter(sample({ name: "Ana\nLópez‮\u0000​  Jr", texts: [["Notes", "Line 1\r\nLine 2\n\n\n\n\nLine 3\u0007"]] }));
  assert.ok(text.endsWith("\n\nAna López Jr"), "single-line values stay on one line, control and direction marks removed");
  assert.ok(text.includes("Notes:\nLine 1\nLine 2\n\nLine 3\n"), "notes keep at most one empty line");
  assert.doesNotMatch(text, /[\u0000-\u0009\u000B-\u001F‮​]/);
});

test("long messages: the notes field limit is kept in full, the link round-trips", () => {
  const notes = ("Señal & ruido #" + "ñ€🎤".repeat(3) + " ").repeat(40).slice(0, wa.MAX_NOTES).trim();
  const text = wa.letter(sample({ texts: [["Notes", notes, wa.MAX_NOTES]] }));
  assert.ok(text.includes(notes), "notes up to the field limit are never shortened");
  const link = wa.url(text);
  assert.equal(decode(link).text, text);
  assert.ok(link.length < 16000, `encoded link length ${link.length}`);
  const body = "y".repeat(wa.MAX_TEXT);
  assert.ok(wa.letter({ body }).includes(body), "a description up to its field limit is kept in full");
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
  assert.equal(wa.priceSentence(11989, 2081, 2100), "€119.89, VAT included (€99.08 + €20.81 VAT at 21 %)");
  assert.equal(wa.priceSentence(11989, 99999), wa.priceSentence(11989), "an impossible VAT from outside is recomputed");
  assert.equal(wa.priceSentence(0), "", "no price, no price sentence");
  assert.equal(wa.priceSummary(null), "");
  const text = wa.letter(sample({ paragraphs: ["The price is " + wa.priceSentence(16989) + "."] }));
  assert.match(text, /The price is €169\.89, VAT included \(€140\.40 \+ €29\.49 VAT at 21 %\)\./);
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

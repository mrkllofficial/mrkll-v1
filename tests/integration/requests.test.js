"use strict";

// WhatsApp booking requests end to end against the real SQL (migrations 9
// and 10), on the throw-away database of scripts/db-test.sh:
// registration (/api/contact?op=request) → staff list/search/detail →
// contacted / declined → confirmation as a booking (conflict, short
// notice, audit) → Mix & Master order confirmed without payment → private
// upload link → upload. Google Drive is SIMULATED (tests/helpers/fake-drive.js):
// this does not prove that the real Google Drive integration works.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { createPool, createPgRepository } = require("../helpers/pg-repository");
const { createFakeDrive } = require("../helpers/fake-drive");
const ev = require("../helpers/stripe-events");
const { invoke, postJson, SITE } = require("../helpers/http");
const { staffEnv, staffCookie: signedInCookie } = require("../helpers/staff");
const { createContactRouter, SERVICES } = require("../../api/contact");
const { createRequestHandler } = require("../../api/_lib/request-create");
const { createAgendaHandler } = require("../../api/admin/agenda");
const { createAdminOrdersHandler } = require("../../api/admin/orders");
const { createOrderUploadHandler } = require("../../api/_lib/mix-order-upload");
const { createAvailabilityHandler } = require("../../api/availability");

const DB_URL = process.env.TEST_DATABASE_URL;
const LINK_SECRET = "order-link-secret-for-tests-only-0123456789";
const md5 = (b) => crypto.createHash("md5").update(b).digest("hex");

// The website upload portal is off by default (MIX_UPLOAD_PORTAL); these tests cover it switched on.
const PORTAL_ON = { MIX_UPLOAD_PORTAL: "enabled" };

test("WhatsApp requests against the real database", { skip: !DB_URL && "TEST_DATABASE_URL not set" }, async (t) => {
  const pool = createPool(DB_URL);
  const repo = createPgRepository(pool);
  const owner = new (require("pg").Pool)({ connectionString: DB_URL, max: 1 });
  const site = () => ({ siteUrl: SITE, allowedOrigins: new Set([SITE]) });
  const drive = createFakeDrive();
  const mailer = ev.fakeMailer();
  const requestMail = ev.fakeMailer(); // the team e-mail and the customer confirmation of each request
  const startedAt = new Date();
  t.after(async () => {
    // Clean up as the owner (the API role cannot delete orders, by design).
    await owner.query("update mix_orders set request_id = null where created_at >= $1", [startedAt]);
    await owner.query("update booking_requests set booking_id = null, mix_order_id = null, status = 'cancelled', decided_at = coalesce(decided_at, now()) where created_at >= $1", [startedAt]);
    await owner.query("delete from booking_requests where created_at >= $1", [startedAt]);
    await owner.query("delete from mix_orders where created_at >= $1", [startedAt]);
    await owner.query("delete from bookings where admin_kind is not null and created_at >= $1", [startedAt]);
    await owner.end();
    await pool.end();
  });

  const contact = createContactRouter({
    contact: async (req, res) => { res.statusCode = 500; res.end(); },
    request: createRequestHandler({
      projectServices: SERVICES, getSite: site, getRepository: () => repo, getSalt: () => "r".repeat(40), env: {},
      getEmail: () => ev.EMAIL_CONFIG, sendEmail: requestMail.send,
    }),
  });
  const env = await staffEnv("staff password", { secret: "b".repeat(40) });
  const agenda = createAgendaHandler({ env, getSite: site, getRepository: () => repo });
  const admin = createAdminOrdersHandler({
    env: { ...env, ...PORTAL_ON }, getSite: site, getRepository: () => repo, getSecret: () => LINK_SECRET,
    getEmail: () => ev.EMAIL_CONFIG, sendEmail: mailer.send, getDrive: () => drive,
  });
  const upload = createOrderUploadHandler({
    getRepository: () => repo, getDrive: () => drive, getSite: site, getSecret: () => LINK_SECRET,
    getEmail: () => ev.EMAIL_CONFIG, sendEmail: mailer.send, env: PORTAL_ON,
  });
  const availability = createAvailabilityHandler({ getRepository: () => repo });
  const cookie = signedInCookie(env);
  const staffGet = (query) => invoke(agenda, { method: "GET", query, headers: { cookie } });
  const staffPost = (body) => postJson(agenda, body, { headers: { cookie } });
  const ordersPost = (body) => postJson(admin, body, { headers: { cookie } });

  // POST /api/contact?op=request, as the browser sends it.
  const postRequest = (body, ip) => invoke(contact, {
    method: "POST", url: "/api/contact?op=request", query: { op: "request" },
    headers: { "content-type": "application/json", origin: SITE, "x-real-ip": ip }, body,
  });
  let n = 0;
  const register = async (o, ip) => {
    n += 1;
    // The browser sends the people count for sessions and rentals (checked
    // against the studio capacity, never stored).
    const body = { clientRef: `Wtest${crypto.randomBytes(8).toString("hex")}-${n}`, website: "", elapsedMs: 6000, people: "2",
      name: "Request Test", email: `request${n}@example.com`, ...o };
    const r = await postRequest(body, ip || `100.80.0.${n}`);
    return { ...r, body };
  };
  const register200 = async (o) => {
    const r = await register(o);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const row = (await owner.query("select * from booking_requests where reference = $1", [r.json.reference])).rows[0];
    return { ...r.json, row, clientRef: r.body.clientRef };
  };

  // A free open day well inside the booking window, no holiday.
  const { rows } = await owner.query(
    `select d::text as day from (select (now() at time zone 'Europe/Madrid')::date + i as d from generate_series(20, 50) i) x
      where extract(isodow from d) between 1 and 6
        and not exists (select 1 from blackout_periods bp
                        where bp.period && tstzrange(d::timestamp at time zone 'Europe/Madrid', (d + 1)::timestamp at time zone 'Europe/Madrid'))
        and not exists (select 1 from bookings b where b.status in ('pending_payment','confirmed','needs_review')
                        and b.during && tstzrange(d::timestamp at time zone 'Europe/Madrid', (d + 1)::timestamp at time zone 'Europe/Madrid'))
      order by d limit 1`);
  const day = rows[0].day;

  let rec;
  await t.test("registration: server reference, price snapshot from the catalogue, no personal data, duplicates keep the reference", async () => {
    rec = await register200({ kind: "recording", serviceId: "pro", date: day, time: "12:30", name: "Ana", email: "ana@example.com" });
    assert.match(rec.reference, /^MRK-R-[0-9A-HJKMNP-TV-Z]{8}$/);
    assert.equal(rec.duplicate, false);
    assert.equal(rec.row.status, "prepared");
    assert.equal(rec.row.gross_cents, 12900);
    assert.equal(rec.row.duration_minutes, 240);
    assert.match(rec.row.ip_hash, /^[0-9a-f]{64}$/);
    const personal = Object.keys(rec.row).filter((c) => /customer|name|email|phone|message|^notes?$/.test(c));
    assert.deepEqual(personal, [], "no column for personal data");
    assert.ok(!JSON.stringify(rec.row).includes("ana@example.com"));
    const mailsBefore = requestMail.sent.length;
    const again = await postRequest({ clientRef: rec.clientRef, kind: "recording", serviceId: "pro", date: day, time: "12:30", people: "2",
      name: "Ana", email: "ana@example.com", website: "", elapsedMs: 9000 }, "100.80.9.9");
    assert.equal(again.status, 200);
    assert.equal(again.json.reference, rec.reference, "a retry returns the same reference");
    assert.equal(again.json.duplicate, true);
    assert.equal(requestMail.sent.length, mailsBefore, "the duplicate record (migration 3) stops a second e-mail");
    const count = (await owner.query("select count(*)::int as c from booking_requests where client_ref = $1", [rec.clientRef])).rows[0].c;
    assert.equal(count, 1, "never a second row");
  });

  await t.test("registration: refusals are honest and store nothing", async () => {
    const before = (await owner.query("select count(*)::int as c from booking_requests")).rows[0].c;
    assert.equal((await register({ kind: "rental", serviceId: "4", date: day })).status, 400, "rental without a time");
    assert.equal((await register({ kind: "recording", serviceId: "pro", date: "2020-01-10", time: "10:00" })).json.error.code, "REQUEST_IN_PAST");
    assert.equal((await register({ kind: "recording", serviceId: "pro", date: day, time: "12:00", website: "x" })).json.error.code, "REQUEST_NOT_ACCEPTED");
    // Studio capacity (4 people): more is refused before the database, so a
    // request over the capacity never exists and can never be confirmed.
    for (const kind of [["rental", "4"], ["recording", "pro"]]) {
      const over = await register({ kind: kind[0], serviceId: kind[1], date: day, time: "15:00", people: "5" });
      assert.equal(over.status, 400);
      assert.equal(over.json.error.code, "CAPACITY_EXCEEDED");
      assert.equal(over.json.error.maxPeople, 4);
    }
    assert.equal((await register({ kind: "rental", serviceId: "4", date: day, time: "15:00", people: undefined })).json.error.code, "INVALID_INPUT", "the count is required");
    assert.equal((await owner.query("select count(*)::int as c from booking_requests")).rows[0].c, before, "nothing stored");
  });

  let rival;
  await t.test("requests never block the calendar; overlapping requests coexist and are shown to staff", async () => {
    rival = await register200({ kind: "rental", serviceId: "4", date: day, time: "13:00" });
    const av = await invoke(availability, { query: { package: "pro", month: day.slice(0, 7) } });
    assert.equal(av.status, 200);
    const slots = av.json.days.find((d) => d.date === day).slots;
    assert.ok(slots.find((s) => s.start === "12:30").available, "the requested time is still free online");
    const detail = await staffGet({ request: rec.row.id });
    assert.equal(detail.status, 200);
    assert.deepEqual(detail.json.request.overlappingRequests, [rival.reference]);
    assert.deepEqual(detail.json.request.conflicts, []);
  });

  await t.test("staff list: open first, counts, search by reference, filters by service and date", async () => {
    const open = await staffGet({ view: "requests", status: "open" });
    assert.equal(open.status, 200);
    assert.ok(open.json.items.some((i) => i.reference === rec.reference));
    assert.ok(open.json.counts.prepared >= 2);
    const found = await staffGet({ view: "requests", q: rec.reference.slice(-5) });
    assert.deepEqual(found.json.items.map((i) => i.reference), [rec.reference]);
    const rentals = await staffGet({ view: "requests", kind: "rental", from: day, to: day });
    assert.deepEqual(rentals.json.items.map((i) => i.reference), [rival.reference]);
    assert.equal((await staffGet({ view: "requests", status: "paid" })).status, 400);
    assert.equal((await invoke(agenda, { method: "GET", query: { view: "requests" } })).status, 401, "staff only");
  });

  await t.test("confirm: the booking is created, linked and audited; the overlapping request then cannot be confirmed", async () => {
    assert.equal((await staffPost({ action: "request_status", id: rec.row.id, status: "contacted" })).json.request.status, "contacted");
    const ok = await staffPost({ action: "request_confirm", id: rec.row.id, name: "Ana García", email: "ana@example.com", shortNotice: false });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    const r = ok.json.request;
    assert.equal(r.status, "confirmed");
    assert.equal(r.booking.kind, "recording");
    assert.equal(r.booking.priceCents, 12900, "the snapshot price");
    const b = (await owner.query("select * from bookings where id = $1", [r.booking.id])).rows[0];
    assert.equal(b.status, "confirmed");
    assert.equal(b.admin_kind, "recording");
    const av = await invoke(availability, { query: { package: "pro", month: day.slice(0, 7) } });
    assert.equal(av.json.days.find((d) => d.date === day).slots.find((s) => s.start === "12:30").available, false, "now the calendar is blocked");
    const audit = (await owner.query("select * from admin_audit_log where entity = 'request' and action = 'confirm' and summary->>'reference' = $1", [rec.reference])).rows;
    assert.equal(audit.length, 1);
    assert.equal(audit[0].actor, "admin");
    assert.ok(!JSON.stringify(audit[0].summary).includes("ana@example.com"), "no customer data in the audit summary");

    const clash = await staffPost({ action: "request_confirm", id: rival.row.id, name: "Bea", shortNotice: false });
    assert.equal(clash.status, 409);
    assert.equal(clash.json.error.code, "AGENDA_CONFLICT");
    const still = (await owner.query("select status, booking_id from booking_requests where id = $1", [rival.row.id])).rows[0];
    assert.deepEqual([still.status, still.booking_id], ["prepared", null], "nothing changed: the request stays open, not declined");
    const shown = await staffGet({ request: rival.row.id });
    assert.equal(shown.json.request.conflicts.length, 1, "the conflict is shown to staff");
    const twice = await staffPost({ action: "request_confirm", id: rec.row.id, name: "Ana", shortNotice: false });
    assert.equal(twice.json.error.code, "REQUEST_NOT_OPEN");
  });

  await t.test("decline: kept with its note, no longer confirmable", async () => {
    const d = await staffPost({ action: "request_status", id: rival.row.id, status: "declined", note: "Time taken" });
    assert.equal(d.json.request.status, "declined");
    assert.equal(d.json.request.staffNote, "Time taken");
    assert.equal((await staffPost({ action: "request_confirm", id: rival.row.id, name: "Bea", shortNotice: false })).json.error.code, "REQUEST_NOT_OPEN");
  });

  await t.test("short notice: refused without the explicit exception; allowed with it, audited, never skipping conflicts", async () => {
    const soon = (await owner.query(`select to_char(t, 'YYYY-MM-DD') as d, to_char(t, 'HH24:') || lpad((floor(extract(minute from t) / 15) * 15)::int::text, 2, '0') as tm
                                       from (select (now() + interval '3 hours') at time zone 'Europe/Madrid' as t) x`)).rows[0];
    const s = await register200({ kind: "rental", serviceId: "2", date: soon.d, time: soon.tm });
    const refused = await staffPost({ action: "request_confirm", id: s.row.id, name: "Late", shortNotice: false });
    assert.equal(refused.status, 409);
    assert.equal(refused.json.error.code, "REQUEST_SHORT_NOTICE");
    const allowed = await staffPost({ action: "request_confirm", id: s.row.id, name: "Late", shortNotice: true });
    if (allowed.status === 409 && allowed.json.error.code === "AGENDA_CONFLICT") {
      // Another booking or closure sits at that time on this database: the
      // exception never bypasses that check — also the expected behaviour.
      return;
    }
    assert.equal(allowed.status, 200, JSON.stringify(allowed.json));
    assert.equal(allowed.json.request.shortNotice, true);
    const audit = (await owner.query("select summary from admin_audit_log where entity = 'request' and action = 'confirm' and summary->>'reference' = $1", [s.reference])).rows[0];
    assert.equal(audit.summary.short_notice, true);
  });

  await t.test("Mix & Master: confirmed by staff without payment, private link, e-mail wording, uploads open", async () => {
    const m = await register200({ kind: "mix", serviceId: "mix-bv" });
    assert.equal(m.row.starts_at, null);
    const wrongKind = await staffPost({ action: "request_confirm", id: m.row.id, name: "Ana", shortNotice: false });
    assert.equal(wrongKind.json.error.code, "REQUEST_WRONG_KIND");
    const base = { action: "confirm_request", requestId: m.row.id, serviceId: "mix-bv", name: "Ana García", email: "ana@example.com", phone: "+34 600 000 000", track: "Night Drive", sendEmail: true };
    const mismatch = await ordersPost({ ...base, totalCents: 100 });
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.json.error.code, "ORDER_PRICE_MISMATCH");
    assert.equal((await owner.query("select count(*)::int as c from mix_orders where created_at >= $1", [startedAt])).rows[0].c, 0, "nothing created");

    const ok = await ordersPost({ ...base, totalCents: m.row.gross_cents });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    const o = ok.json.order;
    assert.equal(o.status, "confirmed");
    assert.equal(o.paymentMethod, "manual");
    assert.equal(o.confirmedBy, "admin");
    assert.equal(o.paidAt, null);
    assert.equal(o.amountPaidCents ?? null, null);
    assert.equal(ok.json.request.status, "confirmed");
    assert.equal(ok.json.request.mixOrder.reference, o.reference);
    assert.match(ok.json.uploadUrl, new RegExp(`^${SITE}/upload\\.html#t=[A-Za-z0-9_-]{43}$`));
    assert.equal(ok.json.emailed, "sent");
    const row = (await owner.query("select * from mix_orders where id = $1", [o.id])).rows[0];
    assert.deepEqual([row.paid_at, row.amount_paid_cents, row.stripe_checkout_session_id, row.stripe_payment_intent_id], [null, null, null, null]);
    assert.notEqual(row.upload_token_hash, ok.json.uploadUrl.split("#t=")[1], "only the hash of the token is stored");

    const mail = mailer.sent[mailer.sent.length - 1];
    assert.match(mail.subject, /confirmed: upload your files/);
    assert.match(mail.html + mail.text, /Order confirmed — awaiting files/);
    assert.doesNotMatch(mail.text.replace(/Nothing is charged[^\n]*/g, ""), /\bpaid\b|payment (received|confirmed)/i);
    assert.ok(!JSON.stringify(mailer.sent.map((x) => x.subject)).includes(ok.json.uploadUrl), "the link is not in the subject");

    // The same request confirmed again: the same order, never a second one.
    const again = await ordersPost({ ...base, totalCents: m.row.gross_cents, sendEmail: false });
    assert.equal(again.status, 200);
    assert.equal(again.json.created, false);
    assert.equal(again.json.order.id, o.id);

    // The customer's private link works exactly like a paid order's.
    const token = again.json.uploadUrl.split("#t=")[1];
    const view = await postJson(upload, { token, action: "get" });
    assert.equal(view.status, 200, JSON.stringify(view.json));
    const bytes = crypto.randomBytes(4000);
    const s = await postJson(upload, { token, action: "start", slot: "beat", name: "beat.wav", size: bytes.length, mimeType: "audio/wav", md5: md5(bytes) });
    assert.equal(s.status, 200, JSON.stringify(s.json));
    drive.receive(s.json.uploadUrl, bytes);
    const done = await postJson(upload, { token, action: "complete", fileId: s.json.fileId, uploadUrl: s.json.uploadUrl, md5: md5(bytes) });
    assert.equal(done.status, 200, JSON.stringify(done.json));
    const old = ok.json.uploadUrl.split("#t=")[1];
    if (old !== token) assert.equal((await postJson(upload, { token: old, action: "get" })).status >= 400, true, "a replaced link stops working");

    // Staff cannot cancel a manual order once files exist (nothing is deleted).
    const cancel = await ordersPost({ action: "cancel_manual", id: o.id });
    assert.equal(cancel.status, 409);
    assert.equal(cancel.json.error.code, "ORDER_HAS_FILES");
  });

  // Every public journey registers against the real SQL with its final
  // launch price (whole euros; the net part is bookkeeping only): Studio Rental (self-operated, no
  // engineer) for every duration, every Recording package (with an
  // engineer), every Mix & Master product. Never a booking, never a charge.
  await t.test("every journey registers: rental 2/4/6 h/day, recording starter/pro/legend, every mix product — final launch price, whole euros", async () => {
    const bookingsBefore = (await owner.query("select count(*)::int as c from bookings")).rows[0].c;
    const ordersBefore = (await owner.query("select count(*)::int as c from mix_orders")).rows[0].c;
    const cases = [
      ["rental", "2", 120, 3900, 3223, 677], ["rental", "4", 240, 7500, 6198, 1302],
      ["rental", "6", 360, 10900, 9008, 1892], ["rental", "day", 480, 13900, 11488, 2412],
      ["recording", "starter", 120, 6900, 5702, 1198], ["recording", "pro", 240, 12900, 10661, 2239],
      ["recording", "legend", 360, 17900, 14793, 3107],
      ["mix", "mix-bv", null, 8900, 7355, 1545], ["mix", "mix-stems", null, 14900, 12314, 2586],
      ["mix", "master", null, 4900, 4050, 850], ["mix", "mixmaster-bv", null, 11900, 9835, 2065],
      ["mix", "mixmaster-stems", null, 17900, 14793, 3107],
    ];
    const refs = new Set();
    for (const [kind, serviceId, minutes, gross, net, vat] of cases) {
      const body = kind === "mix" ? { kind, serviceId } : { kind, serviceId, date: day, time: "10:00" };
      const r = await register200(body);
      const label = `${kind} ${serviceId}`;
      assert.match(r.reference, /^MRK-R-[0-9A-HJKMNP-TV-Z]{8}$/, label);
      assert.ok(!refs.has(r.reference), `${label}: a unique reference`);
      refs.add(r.reference);
      assert.equal(r.row.status, "prepared", `${label}: registered, not confirmed`);
      assert.equal(r.row.booking_id, null, `${label}: no booking`);
      assert.deepEqual([r.row.gross_cents, r.row.net_cents, r.row.vat_cents], [gross, net, vat], `${label}: the final price and its bookkeeping split`);
      assert.equal(r.row.gross_cents % 100, 0, `${label}: whole euros`);
      assert.equal(r.row.net_cents + r.row.vat_cents, r.row.gross_cents, `${label}: the split adds up to the price shown, nothing added`);
      if (minutes !== null) assert.equal(r.row.duration_minutes, minutes, label);
    }
    assert.equal((await owner.query("select count(*)::int as c from bookings")).rows[0].c, bookingsBefore, "no booking created by a request");
    assert.equal((await owner.query("select count(*)::int as c from mix_orders")).rows[0].c, ordersBefore, "no order (and no charge) created by a request");
  });

  await t.test("Mix & Master with the website upload portal off (the default): confirmed, no link made or e-mailed, uploads refused", async () => {
    const adminOff = createAdminOrdersHandler({
      env, getSite: site, getRepository: () => repo, getSecret: () => LINK_SECRET,
      getEmail: () => ev.EMAIL_CONFIG, sendEmail: mailer.send, getDrive: () => drive,
    });
    const uploadOff = createOrderUploadHandler({
      getRepository: () => repo, getDrive: () => drive, getSite: site, getSecret: () => LINK_SECRET,
      getEmail: () => ev.EMAIL_CONFIG, sendEmail: mailer.send, env: {},
    });
    const m = await register200({ kind: "mix", serviceId: "mix-stems" });
    const mailsBefore = mailer.sent.length;
    const ok = await postJson(adminOff, { action: "confirm_request", requestId: m.row.id, serviceId: "mix-stems", totalCents: m.row.gross_cents,
      name: "Off Portal", email: "off@example.com", sendEmail: true }, { headers: { cookie } });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.equal(ok.json.order.status, "confirmed");
    assert.equal(ok.json.order.paidAt, null, "never recorded as paid");
    assert.deepEqual([ok.json.uploadUrl, ok.json.emailed, ok.json.filesBy], [null, null, "whatsapp"]);
    assert.equal(mailer.sent.length, mailsBefore, "no upload e-mail even when asked");
    const renew = await postJson(adminOff, { action: "link", id: ok.json.order.id, mode: "renew" }, { headers: { cookie } });
    assert.deepEqual([renew.status, renew.json.error.code], [409, "UPLOADS_OFF"]);
    const up = await postJson(uploadOff, { op: "status", token: "x".repeat(43) });
    assert.deepEqual([up.status, up.json.error.code], [404, "UPLOADS_OFF"]);
  });

  await t.test("e-mails: the team gets everything (reply-to the customer), the customer a confirmation; only hashes are recorded", async () => {
    const before = requestMail.sent.length;
    const r = await register200({ kind: "rental", serviceId: "day", date: day, time: "11:00", name: "Rita Rental", email: "rita@example.com",
      phone: "+34 600 111 222", notes: "Podcast, two microphones.", details: [["Use", "Podcast"]] });
    assert.deepEqual([r.sent, r.registered, r.duplicate, r.confirmation], [true, true, false, "accepted"]);
    const [team, customer] = requestMail.sent.slice(before);
    assert.equal(team.to.email, ev.EMAIL_CONFIG.studio.email);
    assert.equal(team.replyTo.email, "rita@example.com");
    assert.match(team.subject, new RegExp(`^New request ${r.reference} — Studio rental — Full day — 8 hours — .+, 11:00 — Rita Rental$`));
    for (const v of ["+34 600 111 222", "Podcast, two microphones.", "Use: Podcast", "€139", "11:00 – 19:00 (Barcelona time)"]) assert.ok(team.text.includes(v), v);
    assert.equal(customer.to.email, "rita@example.com");
    assert.match(customer.text, new RegExp(`Reference: ${r.reference}`));
    assert.match(customer.text, /not a booking confirmation/);
    const keys = (await owner.query("select key, kind, status from email_notifications where kind like 'request_%' and created_at >= $1", [startedAt])).rows;
    assert.ok(keys.length >= 2);
    assert.ok(keys.every((k) => /^request:[0-9a-f]{40}:(studio|ack)$/.test(k.key) && k.status === "sent"), "a hash and a status, no address");
    assert.ok(!JSON.stringify(keys).includes("rita"));
  });
});

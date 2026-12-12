"use strict";

// Technician agenda end to end: login → /api/admin/agenda → real SQL
// (migration 5) → public /api/availability, on the throw-away database of
// scripts/db-test.sh. Checks that overlaps cannot be created through the
// API, that every change is audited, and that the public calendar learns
// only "unavailable" / an occupancy level — never a name, note or reason.

const test = require("node:test");
const assert = require("node:assert/strict");
const auth = require("../../api/_lib/admin-auth");
const { createSessionHandler } = require("../../api/admin/session");
const { createAgendaHandler } = require("../../api/admin/agenda");
const { createAvailabilityHandler } = require("../../api/availability");
const { createPool, createPgRepository } = require("../helpers/pg-repository");
const { invoke, SITE } = require("../helpers/http");
const time = require("../../api/_lib/time");

const DB_URL = process.env.TEST_DATABASE_URL;

test("technician agenda against the real database", { skip: !DB_URL && "TEST_DATABASE_URL not set" }, async (t) => {
  const pool = createPool(DB_URL);
  const repo = createPgRepository(pool);
  const env = { ADMIN_PASSWORD_HASH: await auth.hashPassword("studio password 2027", { N: 16384 }), ADMIN_SESSION_SECRET: "x".repeat(40) };
  const site = () => ({ siteUrl: SITE, allowedOrigins: new Set([SITE]) });
  const session = createSessionHandler({ env, getSite: site });
  const agenda = createAgendaHandler({ env, getSite: site, getRepository: () => repo });
  const availability = createAvailabilityHandler({ getRepository: () => repo });
  const startedAt = new Date();

  t.after(async () => {
    await pool.query("delete from bookings where admin_kind is not null and created_at >= $1", [startedAt]);
    await pool.query("delete from blackout_periods where created_by is not null and created_at >= $1", [startedAt]);
    await pool.end();
  });

  const logs = [];
  const origLog = console.log;
  console.log = (l) => logs.push(String(l));
  t.after(() => { console.log = origLog; });

  const loginRes = await invoke(session, {
    method: "POST", headers: { "content-type": "application/json", origin: SITE, "x-real-ip": "203.0.113.77" },
    body: { name: "Carlo", password: "studio password 2027" },
  });
  assert.equal(loginRes.status, 200);
  const cookie = loginRes.headers["set-cookie"].split(";")[0];
  const post = (body) => invoke(agenda, { method: "POST", headers: { "content-type": "application/json", origin: SITE, cookie }, body });
  const list = (from, to) => invoke(agenda, { method: "GET", query: { from, to }, headers: { cookie } });

  // A free open day well inside the booking window, no holiday.
  const today = time.todayIn("Europe/Madrid");
  const { rows } = await pool.query(
    `select d::text as day from (select $1::date + i as d from generate_series(30, 60) i) x
      where extract(isodow from d) between 1 and 6
        and not exists (select 1 from blackout_periods bp
                        where bp.period && tstzrange(d::timestamp at time zone 'Europe/Madrid', (d + 1)::timestamp at time zone 'Europe/Madrid'))
        and not exists (select 1 from bookings b where b.status in ('pending_payment','confirmed','needs_review')
                        and b.during && tstzrange(d::timestamp at time zone 'Europe/Madrid', (d + 1)::timestamp at time zone 'Europe/Madrid'))
      order by d limit 2`, [today]);
  const [day, day2] = rows.map((r) => r.day);
  const month = day.slice(0, 7);
  const publicDay = async (pkg, d = day) => (await invoke(availability, { query: { package: pkg, month: d.slice(0, 7) } })).json.days.find((x) => x.date === d);

  let rentalId;
  await t.test("a confirmed studio rental blocks the room for every package", async () => {
    const r = await post({ action: "create", kind: "rental", startDate: day, startTime: "10:00", endDate: day, endTime: "14:00",
      title: "Secret Artist", email: "secret@example.com", phone: "+34 600 111 222", note: "Private note", priceCents: 16000 });
    assert.equal(r.status, 200, r.body);
    assert.match(r.json.saved.reference, /^MRK-/);
    rentalId = r.json.saved.id;
    const pro = await publicDay("pro");
    assert.deepEqual(pro.slots.map((s) => [s.start, s.available]), [["10:00", false], ["12:30", false], ["15:00", true], ["17:30", true]]);
    assert.equal((await publicDay("legend")).slots.find((s) => s.start === "12:30").available, false);
    assert.equal(pro.occupancy, 2, "4 h + 30 min buffer of 12 h → level 2");
  });

  await t.test("the public calendar never sees names, contacts, notes or references", async () => {
    for (const pkg of ["starter", "pro", "legend"]) {
      const raw = (await invoke(availability, { query: { package: pkg, month } })).body;
      assert.doesNotMatch(raw, /Secret Artist|secret@example|600 111|Private note|MRK-|rental|admin/i);
    }
  });

  await t.test("overlaps cannot be created through the API, and nothing is overwritten", async () => {
    const before = (await pool.query("select count(*)::int n from bookings where admin_kind is not null")).rows[0].n;
    const clash = await post({ action: "create", kind: "internal", startDate: day, startTime: "14:00", endDate: day, endTime: "15:00", title: "Photo shoot" });
    assert.equal(clash.status, 409);
    assert.equal(clash.json.error.code, "AGENDA_CONFLICT");
    assert.match(clash.json.error.detail, /studio rental MRK-\w+ \(.* 10:00 – 14:30, cleaning buffer included\)/);
    const maint = await post({ action: "create", kind: "maintenance", startDate: day, startTime: "09:00", endDate: day, endTime: "11:00", title: "Cables" });
    assert.equal(maint.status, 409);
    assert.match(maint.json.error.detail, /Move or cancel it first/);
    const after = (await pool.query("select count(*)::int n from bookings where admin_kind is not null")).rows[0].n;
    assert.equal(after, before);
    // website checkout into the rental is refused as well (same overlap rule)
    await assert.rejects(pool.query("select * from create_booking_hold('starter', $1::date, '12:30', 'it-adm', repeat(md5('it-adm'), 2))", [day]),
      /SLOT_UNAVAILABLE/);
  });

  await t.test("listing for staff includes the details; the change log names who did it", async () => {
    const r = await list(`${month}-01`, time.monthBounds(month).last);
    assert.equal(r.status, 200);
    const e = r.json.entries.find((x) => x.id === rentalId);
    assert.deepEqual([e.kind, e.editable, e.title, e.email, e.priceCents, e.start, e.end, e.blockedUntil],
      ["rental", true, "Secret Artist", "secret@example.com", 16000, `${day} 10:00`, `${day} 14:00`, `${day} 14:30`]);
    assert.equal(r.json.staff, "Carlo");
    const log = r.json.audit.find((a) => a.summary.reference === e.reference);
    assert.equal(log.actor, "Carlo");
    assert.equal(log.action, "create");
    assert.doesNotMatch(JSON.stringify(r.json.audit), /secret@example|600 111|Private note/);
  });

  await t.test("edit: move the rental; conflicts on edit leave it unchanged", async () => {
    const moved = await post({ action: "update", id: rentalId, kind: "rental", startDate: day, startTime: "11:00", endDate: day, endTime: "14:00",
      title: "Secret Artist", email: "secret@example.com", priceCents: 16000 });
    assert.equal(moved.status, 200, moved.body);
    assert.equal(moved.json.saved.start, `${day} 11:00`);
    assert.equal(moved.json.saved.end, `${day} 14:00`, "end kept as entered");
    const m = await post({ action: "create", kind: "maintenance", startDate: day, startTime: "16:00", endDate: day, endTime: "18:00", title: "Monitor calibration" });
    assert.equal(m.status, 200);
    const bad = await post({ action: "update", id: rentalId, kind: "rental", startDate: day, startTime: "11:00", endDate: day, endTime: "17:00", title: "Secret Artist" });
    assert.equal(bad.status, 409);
    assert.match(bad.json.error.detail, /maintenance "Monitor calibration"/);
    const row = (await pool.query("select to_char(ends_at at time zone 'Europe/Madrid', 'HH24:MI') e from bookings where id = $1", [rentalId])).rows[0];
    assert.equal(row.e, "14:00");
  });

  await t.test("website bookings and holidays are read-only in the agenda", async () => {
    const hold = (await pool.query("select booking_id from create_booking_hold('starter', $1::date, '10:00', 'it-adm-2', repeat(md5('it-adm-2'), 2))", [day2])).rows[0].booking_id;
    try {
      const r = await post({ action: "cancel", entryType: "booking", id: hold });
      assert.equal(r.status, 409);
      assert.equal(r.json.error.code, "AGENDA_NOT_EDITABLE");
      const l = await list(day2, day2);
      const e = l.json.entries.find((x) => x.id === hold);
      assert.deepEqual([e.kind, e.editable, e.title, e.email], ["hold", false, "Payment in progress", null]);
    } finally {
      await pool.query("delete from bookings where id = $1", [hold]);
    }
  });

  await t.test("cancel frees the time online; the audit keeps the history", async () => {
    const r = await post({ action: "cancel", entryType: "booking", id: rentalId });
    assert.equal(r.status, 200, r.body);
    assert.equal((await publicDay("pro")).slots.find((s) => s.start === "10:00").available, true);
    const again = await post({ action: "cancel", entryType: "booking", id: rentalId });
    assert.equal(again.status, 409);
    const actions = (await pool.query("select action from admin_audit_log where entity_id = $1 order by id", [rentalId])).rows.map((x) => x.action);
    assert.deepEqual(actions, ["create", "update", "cancel"]);
  });

  await t.test("signed out or forged sessions cannot write", async () => {
    const r = await invoke(agenda, { method: "POST", headers: { "content-type": "application/json", origin: SITE },
      body: { action: "create", kind: "closure", startDate: day2, startTime: "10:00", endDate: day2, endTime: "12:00", title: "x" } });
    assert.equal(r.status, 401);
    const other = await invoke(agenda, { method: "POST", headers: { "content-type": "application/json", origin: "https://evil.example", cookie },
      body: { action: "create", kind: "closure", startDate: day2, startTime: "10:00", endDate: day2, endTime: "12:00", title: "x" } });
    assert.equal(other.status, 403);
    assert.equal((await pool.query("select count(*)::int n from blackout_periods where reason = 'x'")).rows[0].n, 0);
  });

  await t.test("logs never contain the password or client contact details", () => {
    const all = logs.join("\n");
    assert.doesNotMatch(all, /studio password 2027|secret@example|600 111|Private note/);
  });
});

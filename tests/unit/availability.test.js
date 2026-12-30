"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createAvailabilityHandler } = require("../../api/availability");
const { createSupabaseRepository } = require("../../api/_lib/db");
const { ConfigError } = require("../../api/_lib/config");
const { invoke } = require("../helpers/http");

const NOW = new Date("2026-11-09T10:00:00Z"); // Monday, 11:00 in Madrid

function fakeRepository(overrides = {}) {
  const calls = [];
  const repo = {
    calls,
    async getSettings() {
      return { timezone: "Europe/Madrid", max_advance_days: 90, min_notice_hours: 24, buffer_minutes: 30 };
    },
    async getPackage(id) {
      const packages = {
        starter: { id: "starter", name: "Recording Starter", duration_minutes: 120, price_cents: 6900, currency: "eur" },
        pro: { id: "pro", name: "Recording Pro", duration_minutes: 240, price_cents: 12900, currency: "eur" },
        legend: { id: "legend", name: "Recording Legend", duration_minutes: 360, price_cents: 17900, currency: "eur" },
      };
      return packages[id] || null;
    },
    async getAvailability(id, from, to) {
      calls.push({ id, from, to });
      return [
        { day: "2026-12-07", status: "available", slots: [{ start: "10:00", end: "14:00", available: true }, { start: "12:30", end: "16:30", available: false }] },
        { day: "2026-12-08", status: "closed", slots: [] },
      ];
    },
    ...overrides,
  };
  return repo;
}

function handlerWith(repo) {
  return createAvailabilityHandler({ getRepository: () => repo, now: () => NOW });
}

test("only GET is allowed", async () => {
  const r = await invoke(handlerWith(fakeRepository()), { method: "POST", query: { package: "pro" } });
  assert.equal(r.status, 405);
  assert.equal(r.headers.allow, "GET");
  assert.equal(r.json.error.code, "METHOD_NOT_ALLOWED");
});

test("package is required and validated", async () => {
  for (const query of [{}, { package: "" }, { package: "../etc" }, { package: ["pro", "legend"] }]) {
    const r = await invoke(handlerWith(fakeRepository()), { query });
    assert.equal(r.status, 400);
    assert.equal(r.json.error.code, "INVALID_INPUT");
  }
});

test("month format is validated", async () => {
  for (const month of ["2026-13", "2026-1", "dicembre", ""]) {
    const r = await invoke(handlerWith(fakeRepository()), { query: { package: "pro", month } });
    assert.equal(r.status, 400, month);
    assert.equal(r.json.error.code, "INVALID_INPUT");
  }
});

test("unknown package returns 404", async () => {
  const r = await invoke(handlerWith(fakeRepository()), { query: { package: "vip" } });
  assert.equal(r.status, 404);
  assert.equal(r.json.error.code, "PACKAGE_NOT_FOUND");
});

test("defaults to the current studio month and queries the whole month", async () => {
  const repo = fakeRepository();
  const r = await invoke(handlerWith(repo), { query: { package: "pro" } });
  assert.equal(r.status, 200);
  assert.equal(r.json.month, "2026-11");
  assert.equal(r.json.today, "2026-11-09");
  assert.deepEqual(repo.calls, [{ id: "pro", from: "2026-11-01", to: "2026-11-30" }]);
});

test("navigation window: current month to month of today + 90 days", async () => {
  const r = await invoke(handlerWith(fakeRepository()), { query: { package: "pro", month: "2026-12" } });
  assert.equal(r.json.minMonth, "2026-11");
  assert.equal(r.json.maxMonth, "2027-02"); // 2026-11-09 + 90 days = 2027-02-07
  assert.equal(r.status, 200);

  for (const month of ["2026-10", "2027-03"]) {
    const out = await invoke(handlerWith(fakeRepository()), { query: { package: "pro", month } });
    assert.equal(out.status, 400, month);
    assert.equal(out.json.error.code, "MONTH_OUT_OF_RANGE");
    assert.equal(out.json.error.minMonth, "2026-11");
    assert.equal(out.json.error.maxMonth, "2027-02");
  }
});

test("response shape: package info, days and slots", async () => {
  const r = await invoke(handlerWith(fakeRepository()), { query: { package: "pro", month: "2026-12" } });
  assert.equal(r.json.timezone, "Europe/Madrid");
  assert.deepEqual(r.json.package, {
    id: "pro", name: "Recording Pro", durationMinutes: 240, priceCents: 12900, currency: "EUR", bookableOnline: true, requestable: true,
  });
  assert.deepEqual(r.json.days[0], {
    date: "2026-12-07",
    status: "available",
    slots: [{ start: "10:00", end: "14:00", available: true }, { start: "12:30", end: "16:30", available: false }],
    occupancy: null,
  });
  assert.deepEqual(r.json.days[1], { date: "2026-12-08", status: "closed", slots: [], occupancy: "closed" });
});

test("occupancy level per day: union minutes / open minutes, full when no start time is left", async () => {
  const occ = (day, open, used, free) => ({ day, open_minutes: open, occupied_minutes: used, free_slots: free });
  const repo = fakeRepository({
    async getAvailability() {
      return ["01", "02", "03", "04", "05", "06", "07", "08", "09"].map((d) => ({ day: `2026-12-${d}`, status: "available", slots: [] }))
        .concat([{ day: "2026-12-10", status: "closed", slots: [] }, { day: "2026-12-11", status: "past", slots: [] },
          { day: "2026-12-12", status: "out_of_range", slots: [] }, { day: "2026-12-13", status: "unavailable", slots: [] }]);
    },
    async getOccupancy(id, from, to) {
      repo.occCall = { id, from, to };
      return [occ("2026-12-01", 720, 0, 4), occ("2026-12-02", 720, 180, 3), occ("2026-12-03", 720, 181, 3),
        occ("2026-12-04", 720, 360, 2), occ("2026-12-05", 720, 540, 1), occ("2026-12-06", 720, 541, 1),
        occ("2026-12-07", 720, 540, 0), occ("2026-12-08", 720, 720, 0), occ("2026-12-09", 0, 0, 0),
        occ("2026-12-10", 0, 0, 0), occ("2026-12-11", 720, 720, 0), occ("2026-12-12", 720, 0, 4), occ("2026-12-13", 720, 0, 4)];
    },
  });
  const r = await invoke(handlerWith(repo), { query: { package: "legend", month: "2026-12" } });
  assert.equal(r.status, 200);
  assert.deepEqual(repo.occCall, { id: "legend", from: "2026-12-01", to: "2026-12-31" });
  assert.deepEqual(r.json.days.map((d) => d.occupancy), [0, 1, 2, 2, 3, 4, "full", "full", "closed", "closed", null, null, 0]);
  const json = JSON.stringify(r.json);
  assert.doesNotMatch(json, /minutes|free_slots|occupied/, "only the level leaves the server");
});

test("occupancy failure never breaks the calendar", async () => {
  const lines = [];
  const original = console.log;
  console.log = (line) => lines.push(line);
  try {
    const repo = fakeRepository({ async getOccupancy() { const e = new Error("function get_occupancy does not exist"); e.code = "42883"; throw e; } });
    const r = await invoke(handlerWith(repo), { query: { package: "pro", month: "2026-12" } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.days.map((d) => d.occupancy), [null, "closed"]);
    assert.ok(lines.some((l) => /occupancy_unavailable/.test(l)));
  } finally {
    console.log = original;
  }
});

test("the three packages report the approved durations and prices", async () => {
  const expected = { starter: [120, 6900], pro: [240, 12900], legend: [360, 17900] };
  for (const [id, [minutes, cents]] of Object.entries(expected)) {
    const r = await invoke(handlerWith(fakeRepository()), { query: { package: id } });
    assert.equal(r.json.package.durationMinutes, minutes);
    assert.equal(r.json.package.priceCents, cents);
  }
});

test("responses are never cached", async () => {
  const r = await invoke(handlerWith(fakeRepository()), { query: { package: "pro" } });
  assert.equal(r.headers["cache-control"], "no-store");
  assert.equal(r.headers["content-type"], "application/json; charset=utf-8");
});

test("month boundaries follow Madrid time, not UTC", async () => {
  // 31 Dec 2026 23:30 in Madrid is still 22:30 UTC on 31 Dec, and
  // 1 Jan 2027 00:30 in Madrid is 23:30 UTC on 31 Dec.
  const repo = fakeRepository();
  const h = createAvailabilityHandler({ getRepository: () => repo, now: () => new Date("2026-12-31T23:30:00Z") });
  const r = await invoke(h, { query: { package: "pro" } });
  assert.equal(r.json.today, "2027-01-01");
  assert.equal(r.json.month, "2027-01");
  assert.equal(r.json.minMonth, "2027-01");
});

test("missing configuration: 500 CONFIG_ERROR; the variable is named only outside Production", async () => {
  const getRepository = () => { throw new ConfigError("Missing environment variable SUPABASE_SECRET_KEY"); };
  const prod = await invoke(createAvailabilityHandler({ getRepository, now: () => NOW, env: { VERCEL_ENV: "production" } }), { query: { package: "pro" } });
  assert.equal(prod.status, 500);
  assert.equal(prod.json.error.code, "CONFIG_ERROR");
  assert.doesNotMatch(prod.body, /SUPABASE/);
  assert.equal(prod.json.error.detail, undefined);

  const preview = await invoke(createAvailabilityHandler({ getRepository, now: () => NOW, env: { VERCEL_ENV: "preview" } }), { query: { package: "pro" } });
  assert.equal(preview.status, 500);
  assert.equal(preview.json.error.code, "CONFIG_ERROR");
  assert.equal(preview.json.error.detail, "Missing environment variable SUPABASE_SECRET_KEY");

  // An unexpected initialisation error is never echoed.
  const other = await invoke(createAvailabilityHandler({
    getRepository: () => { throw new Error("secret sb_secret_abc at https://x.supabase.co"); }, now: () => NOW, env: {},
  }), { query: { package: "pro" } });
  assert.equal(other.json.error.detail, "Unable to initialise data access (Error)");
  assert.doesNotMatch(other.body, /sb_secret|supabase\.co/);
});

test("database failure returns 503 without leaking internals; Preview gets a coarse reason", async () => {
  const failing = (message, code) => fakeRepository({
    async getAvailability() {
      const e = new Error(message);
      e.code = code;
      throw e;
    },
  });
  const repo = failing("connection to server at 10.0.0.1 failed: password authentication failed", "08006");
  const prod = await invoke(createAvailabilityHandler({ getRepository: () => repo, now: () => NOW, env: { VERCEL_ENV: "production" } }), { query: { package: "pro" } });
  assert.equal(prod.status, 503);
  assert.equal(prod.json.error.code, "SERVICE_UNAVAILABLE");
  assert.equal(prod.json.error.reason, undefined);
  assert.doesNotMatch(prod.body, /password|10\.0\.0\.1/);

  const cases = [
    ["TypeError: fetch failed", "", "network_error"],
    ["Invalid API key", "", "database_auth_failed"],
    ["Could not find the function public.get_availability(p_from, p_package_id, p_to) in the schema cache", "PGRST202", "database_schema_missing"],
    ["relation \"public.studio_settings\" does not exist", "42P01", "database_schema_missing"],
    ["permission denied for table packages", "42501", "database_permission_denied"],
    ["something else", "XX000", "database_error"],
  ];
  for (const [message, code, reason] of cases) {
    const r = await invoke(createAvailabilityHandler({ getRepository: () => failing(message, code), now: () => NOW, env: { VERCEL_ENV: "preview" } }), { query: { package: "pro" } });
    assert.equal(r.status, 503, message);
    assert.equal(r.json.error.reason, reason, message);
    assert.doesNotMatch(r.body, new RegExp(message.slice(0, 12).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "raw message not returned");
  }

  const unseeded = fakeRepository({ async getSettings() { return null; } });
  const r = await invoke(createAvailabilityHandler({ getRepository: () => unseeded, now: () => NOW, env: {} }), { query: { package: "pro" } });
  assert.equal(r.json.error.reason, "database_not_seeded");
});

test("business errors from the database are mapped", async () => {
  const repo = fakeRepository({
    async getAvailability() {
      const e = new Error("PACKAGE_NOT_FOUND");
      e.code = "P0001";
      throw e;
    },
  });
  const r = await invoke(handlerWith(repo), { query: { package: "pro" } });
  assert.equal(r.status, 404);
});

test("supabase repository calls the right RPC and tables", async () => {
  const log = [];
  const builder = (table) => {
    const q = {
      select(cols) { log.push(["select", table, cols]); return q; },
      eq(col, val) { log.push(["eq", table, col, val]); return q; },
      async single() { return { data: { timezone: "Europe/Madrid", max_advance_days: 90 }, error: null }; },
      async maybeSingle() { return { data: null, error: null }; },
    };
    return q;
  };
  const client = {
    from: builder,
    async rpc(name, args) {
      log.push(["rpc", name, args]);
      return { data: null, error: { message: "SLOT_UNAVAILABLE", code: "P0001" } };
    },
  };
  const repo = createSupabaseRepository(client);
  assert.equal((await repo.getSettings()).timezone, "Europe/Madrid");
  assert.equal(await repo.getPackage("pro"), null);
  await assert.rejects(repo.getAvailability("pro", "2026-12-01", "2026-12-31"), (e) => e.code === "P0001" && e.message === "SLOT_UNAVAILABLE");
  assert.deepEqual(log.find((l) => l[0] === "rpc"), ["rpc", "get_availability", { p_package_id: "pro", p_from: "2026-12-01", p_to: "2026-12-31" }]);
  await assert.rejects(repo.getOccupancy("pro", "2026-12-01", "2026-12-31"), (e) => e.code === "P0001");
  assert.deepEqual(log.filter((l) => l[0] === "rpc")[1], ["rpc", "get_occupancy", { p_package_id: "pro", p_from: "2026-12-01", p_to: "2026-12-31" }]);
  assert.ok(log.some((l) => l[0] === "eq" && l[1] === "packages" && l[2] === "active" && l[3] === true), "only active packages");
});

test("a package whose database price differs from the catalogue is not offered online (fails closed)", async () => {
  const drifted = (row) => fakeRepository({ async getPackage() { return row; } });
  for (const row of [
    { id: "pro", name: "Recording Pro", duration_minutes: 240, price_cents: 20000, currency: "eur" },
    { id: "pro", name: "Recording Pro", duration_minutes: 180, price_cents: 12900, currency: "eur" },
    { id: "starter", name: "Recording Starter", duration_minutes: 120, price_cents: 12000, currency: "eur" },
  ]) {
    const repo = drifted(row);
    const r = await invoke(createAvailabilityHandler({ getRepository: () => repo, now: () => NOW, env: { VERCEL_ENV: "preview" } }),
      { query: { package: row.id } });
    assert.equal(r.status, 200, "the room calendar is still served (rental requests use it)");
    assert.equal(r.json.package.bookableOnline, false);
    assert.equal(r.json.package.priceCents, row.id === "pro" ? 12900 : 6900, "the published price, never the stored one");
    assert.equal(r.json.priceCheck.reason, "price_config_mismatch");
    // a different price only: requests stay open while payments are off; a different length: closed
    assert.equal(r.json.package.requestable, row.duration_minutes === (row.id === "pro" ? 240 : 120));
    assert.ok(r.json.days.length > 0);
  }
  const repo = drifted({ id: "pro", name: "Recording Pro", duration_minutes: 240, price_cents: 20000, currency: "eur" });
  const prod = await invoke(createAvailabilityHandler({ getRepository: () => repo, now: () => NOW, env: { VERCEL_ENV: "production" } }),
    { query: { package: "pro" } });
  assert.equal(prod.json.package.bookableOnline, false);
  assert.equal(prod.json.priceCheck, undefined, "Production: no diagnostic");
  assert.doesNotMatch(prod.body, /20000/);
  const ok = await invoke(handlerWith(fakeRepository()), { query: { package: "pro" } });
  assert.equal(ok.json.package.bookableOnline, true);
  assert.equal(ok.json.package.requestable, true);
  assert.equal(ok.json.priceCheck, undefined);
});

test("Production at migration 15 (Pro €119.89, Legend €169.89, before migration 16): the Recording calendar stays usable for requests, at the catalogue price", async () => {
  for (const [id, minutes, stored, published] of [["pro", 240, 11989, 12900], ["legend", 360, 16989, 17900]]) {
    const repo = fakeRepository({ async getPackage() { return { id, name: id, duration_minutes: minutes, price_cents: stored, currency: "eur" }; } });
    const r = await invoke(createAvailabilityHandler({ getRepository: () => repo, now: () => NOW, env: { VERCEL_ENV: "preview" } }), { query: { package: id } });
    assert.equal(r.status, 200);
    assert.deepEqual([r.json.package.bookableOnline, r.json.package.requestable, r.json.package.priceCents], [false, true, published]);
    assert.ok(r.json.days.some((d) => d.slots && d.slots.length), "real days and times");
    assert.match(r.json.priceCheck.detail, /Left by migration 13\. Still to apply: 20261230000000_launch_prices\.sql \(migration 16\)\.$/);
    // With online payments switched on the stored price would be charged: closed.
    const paid = await invoke(createAvailabilityHandler({ getRepository: () => repo, now: () => NOW, env: { VERCEL_ENV: "preview", ONLINE_PAYMENTS: "enabled" } }), { query: { package: id } });
    assert.equal(paid.json.package.requestable, false);
  }
});

test("drift diagnostic names exactly the migrations still missing", () => {
  const { recordingDriftDetail, RECORDING_PRICE_HISTORY, RECORDING } = require("../../api/_lib/catalog");
  const last = RECORDING_PRICE_HISTORY[RECORDING_PRICE_HISTORY.length - 1];
  for (const id of Object.keys(RECORDING)) assert.equal(last.prices[id], RECORDING[id].grossCents, `history ends at the catalogue (${id})`);
  assert.match(recordingDriftDetail("starter", 6989), /Left by migration 11\. Still to apply: 20261221000000_final_catalogue\.sql \(migration 12\), 20261222000000_recording_progressive_prices\.sql \(migration 13\), 20261230000000_launch_prices\.sql \(migration 16\)\.$/);
  assert.match(recordingDriftDetail("pro", 12990), /Left by migration 8\. Still to apply: 20261220000000_vat_inclusive_89\.sql/);
  assert.match(recordingDriftDetail("pro", 11111), /never set by a migration/);
});

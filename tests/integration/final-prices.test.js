"use strict";

// Migrations 8 and 11 (Recording prices) on the real schema: migration 8
// moves a database still holding the seed prices (€120/€200/€280) to
// €69.90/€129.90/€189.90; migration 11 then sets the approved final prices,
// VAT included, ending in ,89 (the catalogue) and makes Mix & Master
// VAT-inclusive too. Both are safe to re-run, refuse a hand-adjusted price,
// leave existing bookings' prices alone, and the booking API then accepts
// exactly the catalogue amounts.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { Pool } = require("pg");
const catalog = require("../../api/_lib/catalog");
const { createAvailabilityHandler } = require("../../api/availability");
const { createPool, createPgRepository } = require("../helpers/pg-repository");
const { invoke } = require("../helpers/http");

const DB_URL = process.env.TEST_DATABASE_URL;
const M8 = fs.readFileSync(path.join(__dirname, "../../supabase/migrations/20261217000000_final_prices.sql"), "utf8");
const M11 = fs.readFileSync(path.join(__dirname, "../../supabase/migrations/20261220000000_vat_inclusive_89.sql"), "utf8");
const SEED = fs.readFileSync(path.join(__dirname, "../../supabase/seed.sql"), "utf8");

test("migrations 8 and 11: final prices, VAT included, ending in ,89", { skip: !DB_URL && "TEST_DATABASE_URL not set" }, async (t) => {
  const admin = new Pool({ connectionString: DB_URL, max: 1 });
  const pool = createPool(DB_URL);
  const repo = createPgRepository(pool);
  const prices = async () => Object.fromEntries((await admin.query(
    "select id, price_cents from public.packages where id in ('starter','pro','legend')")).rows.map((r) => [r.id, r.price_cents]));
  const afterM8 = { starter: 6990, pro: 12990, legend: 18990 };
  const expected = { starter: 6989, pro: 12989, legend: 18989 }; // the catalogue

  try {
    await t.test("seed.sql and the catalogue agree", async () => {
      for (const [id, cents] of Object.entries(expected)) {
        assert.equal(catalog.RECORDING[id].grossCents, cents);
        assert.match(SEED, new RegExp(`\\('${id}',\\s*'Recording [A-Za-z]+',\\s*\\d+,\\s*${cents},`), `seed.sql ${id}`);
      }
    });

    await t.test("a database with the previous prices is refused online, then updated by migrations 8 and 11", async () => {
      await admin.query("update public.packages set price_cents = case id when 'starter' then 12000 when 'pro' then 20000 else 28000 end where id in ('starter','pro','legend')");
      const availability = createAvailabilityHandler({ getRepository: () => repo, env: { VERCEL_ENV: "preview" } });
      const before = await invoke(availability, { query: { package: "pro" } });
      assert.equal(before.status, 200);
      assert.equal(before.json.package.bookableOnline, false, "no online booking at a price the site does not show");
      assert.equal(before.json.package.priceCents, 12989, "the published price is shown, never the stored one");
      assert.match(before.json.priceCheck ? before.json.priceCheck.detail : "", /Package pro: price differs from catalogue/, "the Preview diagnostic seen before the migrations");

      await admin.query(M8);
      assert.deepEqual(await prices(), afterM8);
      await admin.query(M8); // re-run: no error, no change
      assert.deepEqual(await prices(), afterM8);
      const between = await invoke(availability, { query: { package: "pro" } });
      assert.equal(between.json.package.bookableOnline, false, "€129.90 is not the catalogue price any more");

      await admin.query(M11);
      assert.deepEqual(await prices(), expected);
      await admin.query(M11); // re-run: no error, no change
      assert.deepEqual(await prices(), expected);

      const after = await invoke(availability, { query: { package: "pro" } });
      assert.equal(after.status, 200);
      assert.equal(after.json.package.bookableOnline, true);
      assert.equal(after.json.priceCheck, undefined, "no diagnostic once the database agrees");
      assert.equal(after.json.package.priceCents, 12989);
      assert.equal(after.json.package.netCents + after.json.package.taxCents, 12989);
      assert.deepEqual([after.json.package.netCents, after.json.package.taxCents], [10735, 2254], "VAT included, worked out backwards");

      // Migration 11 straight after the seed prices (migration 8 skipped) works too.
      await admin.query("update public.packages set price_cents = case id when 'starter' then 12000 when 'pro' then 20000 else 28000 end where id in ('starter','pro','legend')");
      await admin.query(M11);
      assert.deepEqual(await prices(), expected);
    });

    await t.test("a hand-adjusted Recording price is never overwritten: the whole file stops and rolls back", async () => {
      const snapshot = async () => (await admin.query(
        "select id, price_cents, updated_at, name, duration_minutes, currency, active, sort_order from public.packages order by id")).rows;
      // starter still at the previous price, pro adjusted by hand, legend already final.
      await admin.query("update public.packages set price_cents = case id when 'starter' then 12000 when 'pro' then 15000 else 18990 end where id in ('starter','pro','legend')");
      const before = await snapshot();
      await assert.rejects(admin.query(M8), (error) => {
        assert.match(error.message, /Unexpected Recording price \(adjusted by hand\?\): legend=18990, pro=15000, starter=12000\. Nothing changed\./);
        return true;
      });
      assert.deepEqual(await snapshot(), before, "nothing changed: not pro, not starter (rolled back), not any other package");
      assert.deepEqual(await prices(), { starter: 12000, pro: 15000, legend: 18990 });

      // Any other unexpected value is refused too (lower, higher, already a different "final" price).
      for (const cents of [1, 6990, 18990, 99999]) {
        await admin.query("update public.packages set price_cents = $1 where id = 'pro'", [cents]);
        await assert.rejects(admin.query(M8), /Unexpected Recording price/, `pro = ${cents}`);
        assert.equal((await prices()).pro, cents, `pro = ${cents} kept`);
      }

      // Mixed previous / final prices (no hand adjustment) are accepted: only the previous ones move.
      await admin.query("update public.packages set price_cents = case id when 'starter' then 12000 when 'pro' then 12990 else 28000 end where id in ('starter','pro','legend')");
      const proBefore = (await admin.query("select updated_at from public.packages where id = 'pro'")).rows[0].updated_at;
      await admin.query(M8);
      assert.deepEqual(await prices(), afterM8);
      const proAfter = (await admin.query("select updated_at from public.packages where id = 'pro'")).rows[0].updated_at;
      assert.equal(proAfter.getTime(), proBefore.getTime(), "a row already at the final price is not touched");
    });

    await t.test("migration 11 refuses a hand-adjusted Recording or Mix & Master price and changes nothing", async () => {
      await admin.query("update public.packages set price_cents = case id when 'starter' then 6990 when 'pro' then 15000 else 18989 end where id in ('starter','pro','legend')");
      await assert.rejects(admin.query(M11), /Unexpected Recording price \(adjusted by hand\?\): legend=18989, pro=15000, starter=6990\. Nothing changed\./);
      assert.deepEqual(await prices(), { starter: 6990, pro: 15000, legend: 18989 });
      await admin.query("update public.packages set price_cents = case id when 'starter' then 6989 when 'pro' then 12989 else 18989 end where id in ('starter','pro','legend')");
      const mix = async () => (await admin.query("select id, gross_cents, net_cents from public.mix_services order by sort")).rows;
      const mixBefore = await mix();
      await admin.query("alter table public.mix_services drop constraint mix_services_net_from_gross");
      await admin.query("update public.mix_services set net_cents = 9000 where id = 'mix-bv'");
      await assert.rejects(admin.query(M11), /Unexpected Mix & Master price/);
      await admin.query("update public.mix_services set net_cents = 8917 where id = 'mix-bv'");
      await admin.query(M11); // restores the constraint
      assert.deepEqual(await mix(), mixBefore);
      await assert.rejects(admin.query("update public.mix_services set net_cents = 8900 where id = 'mix-bv'"), /mix_services_net_from_gross/,
        "net and final price can never drift apart");
    });

    await t.test("Mix & Master: the final price is stored, VAT included, net and VAT worked out backwards", async () => {
      const { rows } = await admin.query("select id, gross_cents, net_cents, vat_bps from public.mix_services order by sort");
      for (const r of rows) {
        const p = catalog.mixPrice(r.id);
        assert.equal(r.gross_cents, p.grossCents, `${r.id} final price = catalogue`);
        assert.equal(r.net_cents, p.netCents, `${r.id} net = catalogue`);
        assert.equal(r.gross_cents % 100, 89, `${r.id} ends in ,89`);
      }
    });

    await t.test("a booking keeps the price it was held at", async () => {
      const { rows } = await admin.query("select count(*)::int n from public.bookings where price_cents in (12000, 20000, 28000, 6990, 12990, 18990)");
      const n = rows[0].n;
      await admin.query(M11);
      const again = await admin.query("select count(*)::int n from public.bookings where price_cents in (12000, 20000, 28000, 6990, 12990, 18990)");
      assert.equal(again.rows[0].n, n, "bookings.price_cents untouched");
    });
  } finally {
    // Leave the catalogue prices in place for the other tests (explicitly:
    // the migrations refuse to run over a price set by a failed test).
    await admin.query("update public.packages set price_cents = case id when 'starter' then 6989 when 'pro' then 12989 else 18989 end where id in ('starter','pro','legend')");
    await admin.end();
    await pool.end();
  }
});

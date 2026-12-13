"use strict";

// Migration 8 (final Recording prices) on the real schema: it moves a
// database still holding the previous prices to the catalogue, is safe to
// re-run, leaves existing bookings' prices alone, and the booking API then
// accepts exactly the catalogue amounts.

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
const SEED = fs.readFileSync(path.join(__dirname, "../../supabase/seed.sql"), "utf8");

test("migration 8: final prices, VAT included", { skip: !DB_URL && "TEST_DATABASE_URL not set" }, async (t) => {
  const admin = new Pool({ connectionString: DB_URL, max: 1 });
  const pool = createPool(DB_URL);
  const repo = createPgRepository(pool);
  const prices = async () => Object.fromEntries((await admin.query(
    "select id, price_cents from public.packages where id in ('starter','pro','legend')")).rows.map((r) => [r.id, r.price_cents]));
  const expected = { starter: 6990, pro: 12990, legend: 18990 };

  try {
    await t.test("seed.sql and the catalogue agree", async () => {
      for (const [id, cents] of Object.entries(expected)) {
        assert.equal(catalog.RECORDING[id].grossCents, cents);
        assert.match(SEED, new RegExp(`\\('${id}',\\s*'Recording [A-Za-z]+',\\s*\\d+,\\s*${cents},`), `seed.sql ${id}`);
      }
    });

    await t.test("a database with the previous prices is refused online, then updated by migration 8", async () => {
      await admin.query("update public.packages set price_cents = case id when 'starter' then 12000 when 'pro' then 20000 else 28000 end where id in ('starter','pro','legend')");
      const availability = createAvailabilityHandler({ getRepository: () => repo, env: { VERCEL_ENV: "preview" } });
      const before = await invoke(availability, { query: { package: "pro" } });
      assert.equal(before.status, 200);
      assert.equal(before.json.package.bookableOnline, false, "no online booking at a price the site does not show");
      assert.equal(before.json.package.priceCents, 12990, "the published price is shown, never the stored one");

      await admin.query(M8);
      assert.deepEqual(await prices(), expected);
      await admin.query(M8); // re-run: no error, no change
      assert.deepEqual(await prices(), expected);

      const after = await invoke(availability, { query: { package: "pro" } });
      assert.equal(after.status, 200);
      assert.equal(after.json.package.bookableOnline, true);
      assert.equal(after.json.package.priceCents, 12990);
      assert.equal(after.json.package.netCents + after.json.package.taxCents, 12990);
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
      assert.deepEqual(await prices(), expected);
      const proAfter = (await admin.query("select updated_at from public.packages where id = 'pro'")).rows[0].updated_at;
      assert.equal(proAfter.getTime(), proBefore.getTime(), "a row already at the final price is not touched");
    });

    await t.test("a booking keeps the price it was held at", async () => {
      const { rows } = await admin.query("select count(*)::int n from public.bookings where price_cents in (12000, 20000, 28000)");
      const n = rows[0].n;
      await admin.query(M8);
      const again = await admin.query("select count(*)::int n from public.bookings where price_cents in (12000, 20000, 28000)");
      assert.equal(again.rows[0].n, n, "bookings.price_cents untouched");
    });
  } finally {
    // Leave the catalogue prices in place for the other tests (explicitly:
    // migration 8 itself refuses to run over a price set by a failed test).
    await admin.query("update public.packages set price_cents = case id when 'starter' then 6990 when 'pro' then 12990 else 18990 end where id in ('starter','pro','legend')");
    await admin.end();
    await pool.end();
  }
});

"use strict";

// Migrations 8, 11, 12 and 13 (prices) on the real schema: migration 8 moves a
// database still holding the seed prices (€120/€200/€280) to
// €69.90/€129.90/€189.90; migration 11 sets prices ending in ,89, VAT
// included (€69.89/€129.89/€189.89) and makes Mix & Master VAT-inclusive;
// migration 12 sets the final approved catalogue (Starter €64.89, Mix
// €89.89/€143.89/€49.89/€158.89/€198.89); migration 13 sets the Recording
// prices confirmed by MRKLL (Pro €119.89, Legend €169.89, Starter
// unchanged). All are safe to re-run, refuse a
// hand-adjusted price, leave existing bookings' prices alone, and the
// booking API then accepts exactly the catalogue amounts.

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
const M12 = fs.readFileSync(path.join(__dirname, "../../supabase/migrations/20261221000000_final_catalogue.sql"), "utf8");
const M13 = fs.readFileSync(path.join(__dirname, "../../supabase/migrations/20261222000000_recording_progressive_prices.sql"), "utf8");
const M15 = fs.readFileSync(path.join(__dirname, "../../supabase/migrations/20261224000000_mix_bundle_prices.sql"), "utf8");
const SEED = fs.readFileSync(path.join(__dirname, "../../supabase/seed.sql"), "utf8");

test("migrations 8, 11, 12, 13 and 15: final prices, VAT included, ending in ,89", { skip: !DB_URL && "TEST_DATABASE_URL not set" }, async (t) => {
  const admin = new Pool({ connectionString: DB_URL, max: 1 });
  const pool = createPool(DB_URL);
  const repo = createPgRepository(pool);
  const prices = async () => Object.fromEntries((await admin.query(
    "select id, price_cents from public.packages where id in ('starter','pro','legend')")).rows.map((r) => [r.id, r.price_cents]));
  const afterM8 = { starter: 6990, pro: 12990, legend: 18990 };
  const afterM11 = { starter: 6989, pro: 12989, legend: 18989 };
  const afterM12 = { starter: 6489, pro: 12989, legend: 18989 };
  const expected = { starter: 6489, pro: 11989, legend: 16989 }; // the catalogue (migration 13)
  const mix = async () => Object.fromEntries((await admin.query("select id, gross_cents, net_cents from public.mix_services order by sort"))
    .rows.map((r) => [r.id, [r.gross_cents, r.net_cents]]));
  const MIX_M11 = { "mix-bv": [10789, 8917], "mix-stems": [14389, 11892], master: [5989, 4950], "mixmaster-bv": [16689, 13793], "mixmaster-stems": [20389, 16850] };
  const MIX_M12 = { "mix-bv": [8989, 7429], "mix-stems": [14389, 11892], master: [4989, 4123], "mixmaster-bv": [15889, 13131], "mixmaster-stems": [19889, 16437] };
  // The catalogue (migration 15): each Mix + Master costs less than its mix plus mastering.
  const MIX_FINAL = { ...MIX_M12, "mixmaster-bv": [12989, 10735], "mixmaster-stems": [17989, 14867] };
  // Gross and net together (the check of migration 11 keeps them consistent).
  const setMix = (values) => admin.query(
    "update public.mix_services s set gross_cents = v.g, net_cents = v.n from jsonb_each($1::jsonb) e, lateral (select (e.value->>0)::int g, (e.value->>1)::int n) v where s.id = e.key",
    [JSON.stringify(values)]);
  const setPackages = (p) => admin.query("update public.packages set price_cents = case id when 'starter' then $1::int when 'pro' then $2::int else $3::int end where id in ('starter','pro','legend')",
    [p.starter, p.pro, p.legend]);

  try {
    await t.test("seed.sql and the catalogue agree", async () => {
      for (const [id, cents] of Object.entries(expected)) {
        assert.equal(catalog.RECORDING[id].grossCents, cents);
        assert.match(SEED, new RegExp(`\\('${id}',\\s*'Recording [A-Za-z]+',\\s*\\d+,\\s*${cents},`), `seed.sql ${id}`);
      }
    });

    await t.test("the catalogue: Recording €64.89 / €119.89 / €169.89 (migration 13), Mix €89.89 / €143.89 / €49.89 / €158.89 / €198.89 (migration 12)", async () => {
      assert.deepEqual(Object.fromEntries(Object.entries(catalog.RECORDING).map(([id, p]) => [id, p.grossCents])), expected);
      assert.ok(M13.includes("('pro', 11989), ('legend', 16989)"), "migration 13 sets Pro and Legend");
      assert.doesNotMatch(M13.slice(M13.indexOf("begin;")), /mix_services s|update public\.mix_services/, "migration 13 does not touch Mix & Master");
      const perHour = Object.values(catalog.RECORDING).map((p) => p.grossCents / (p.minutes / 60));
      assert.ok(perHour[0] > perHour[1] && perHour[1] > perHour[2], `price per hour goes down: ${perHour.map((x) => (x / 100).toFixed(2)).join(" > ")}`);
      for (const [id, [gross, net]] of Object.entries(MIX_FINAL)) {
        assert.equal(catalog.MIX[id].grossCents, gross, id);
        assert.equal(catalog.mixPrice(id).netCents, net, `${id}: net worked out backwards`);
        assert.ok(M12.includes(`('${id}', ${MIX_M12[id][0]})`), `migration 12 sets ${id} to ${MIX_M12[id][0]}`);
      }
      for (const [bundle, single] of [["mixmaster-bv", "mix-bv"], ["mixmaster-stems", "mix-stems"]]) {
        assert.ok(catalog.MIX[bundle].grossCents < catalog.MIX[single].grossCents + catalog.MIX.master.grossCents, `${bundle} costs less than ${single} + master`);
        assert.ok(M15.includes(`('${bundle}', ${MIX_FINAL[bundle][0]})`), `migration 15 sets ${bundle}`);
      }
    });

    await t.test("a database with the previous prices is refused online, then updated by migrations 8, 11, 12 and 13", async () => {
      await setMix(MIX_M11);
      await admin.query("update public.packages set price_cents = case id when 'starter' then 12000 when 'pro' then 20000 else 28000 end where id in ('starter','pro','legend')");
      const availability = createAvailabilityHandler({ getRepository: () => repo, env: { VERCEL_ENV: "preview" } });
      const before = await invoke(availability, { query: { package: "pro" } });
      assert.equal(before.status, 200);
      assert.equal(before.json.package.bookableOnline, false, "no online booking at a price the site does not show");
      assert.equal(before.json.package.priceCents, 11989, "the published price is shown, never the stored one");
      assert.match(before.json.priceCheck ? before.json.priceCheck.detail : "", /Package pro: stored €200\.00, catalogue €119\.89\. Left by the original seed \(before migration 8\)\. Still to apply: 20261217000000_final_prices\.sql/, "the Preview diagnostic seen before the migrations");
      assert.equal(before.json.package.requestable, true, "payments off: requests still use the calendar, at the catalogue price");

      await admin.query(M8);
      assert.deepEqual(await prices(), afterM8);
      await admin.query(M8); // re-run: no error, no change
      assert.deepEqual(await prices(), afterM8);
      const between = await invoke(availability, { query: { package: "pro" } });
      assert.equal(between.json.package.bookableOnline, false, "€129.90 is not the catalogue price any more");

      await admin.query(M11);
      assert.deepEqual(await prices(), afterM11);
      await admin.query(M11); // re-run: no error, no change
      assert.deepEqual(await prices(), afterM11);
      assert.deepEqual(await mix(), MIX_M11);
      const starterAt6989 = await invoke(availability, { query: { package: "starter" } });
      assert.equal(starterAt6989.json.package.bookableOnline, false, "€69.89 is not the final Starter price");
      assert.match(starterAt6989.json.priceCheck.detail, /Package starter: stored €69\.89, catalogue €64\.89\. Left by migration 11\. Still to apply: 20261221000000_final_catalogue\.sql \(migration 12\), 20261222000000_recording_progressive_prices\.sql \(migration 13\)\./);

      await admin.query(M12);
      assert.deepEqual(await prices(), afterM12);
      assert.deepEqual(await mix(), MIX_M12);
      await admin.query(M12); // re-run: no error, no change
      assert.deepEqual(await prices(), afterM12);
      assert.deepEqual(await mix(), MIX_M12);
      const proAt12989 = await invoke(availability, { query: { package: "pro" } });
      assert.equal(proAt12989.json.package.bookableOnline, false, "€129.89 is not the confirmed Pro price any more");
      assert.equal(proAt12989.json.package.priceCents, 11989, "the published price is shown, never the stored one");
      // This is the state of Staging today (migration 12 applied, 13 not): only migration 13 is named as certainly missing.
      assert.match(proAt12989.json.priceCheck.detail, /Package pro: stored €129\.89, catalogue €119\.89\. Left by migration 11 or migration 12\. Still to apply: 20261222000000_recording_progressive_prices\.sql \(migration 13\)/);
      assert.equal(proAt12989.json.package.requestable, true, "the Recording Pro calendar stays usable for requests");
      assert.ok(proAt12989.json.days.some((d) => d.slots && d.slots.some((x) => x.available)), "real bookable times");

      await admin.query(M13);
      assert.deepEqual(await prices(), expected);
      assert.deepEqual(await mix(), MIX_M12, "Mix & Master untouched by migration 13");
      await admin.query(M13); // re-run: no error, no change
      assert.deepEqual(await prices(), expected);

      const starter = await invoke(availability, { query: { package: "starter" } });
      assert.equal(starter.json.package.bookableOnline, true);
      assert.equal(starter.json.priceCheck, undefined);
      assert.deepEqual([starter.json.package.priceCents, starter.json.package.netCents, starter.json.package.taxCents], [6489, 5363, 1126]);

      const after = await invoke(availability, { query: { package: "pro" } });
      assert.equal(after.status, 200);
      assert.equal(after.json.package.bookableOnline, true);
      assert.equal(after.json.priceCheck, undefined, "no diagnostic once the database agrees");
      assert.equal(after.json.package.priceCents, 11989);
      assert.equal(after.json.package.netCents + after.json.package.taxCents, 11989);
      assert.deepEqual([after.json.package.netCents, after.json.package.taxCents], [9908, 2081], "VAT included, worked out backwards");

      const legend = await invoke(availability, { query: { package: "legend" } });
      assert.equal(legend.json.package.bookableOnline, true);
      assert.equal(legend.json.priceCheck, undefined);
      assert.deepEqual([legend.json.package.priceCents, legend.json.package.netCents, legend.json.package.taxCents], [16989, 14040, 2949]);

      // Migrations 11, 12 and 13 straight after the seed prices (migration 8 skipped) work too.
      await admin.query("update public.packages set price_cents = case id when 'starter' then 12000 when 'pro' then 20000 else 28000 end where id in ('starter','pro','legend')");
      await setMix(MIX_M11);
      await admin.query(M11);
      assert.deepEqual(await prices(), afterM11);
      await admin.query(M12);
      assert.deepEqual(await prices(), afterM12);
      assert.deepEqual(await mix(), MIX_M12);
      await admin.query(M13);
      assert.deepEqual(await prices(), expected);
      assert.deepEqual(await mix(), MIX_M12);
    });

    await t.test("migration 12 refuses a hand-adjusted price and changes nothing; 8 and 11 refuse to run after it", async () => {
      await setPackages(afterM12);
      await setMix(MIX_M12);
      const packagesBefore = await prices();
      // Recording adjusted by hand
      await setPackages({ starter: 7000, pro: 12989, legend: 18989 });
      await assert.rejects(admin.query(M12), /Unexpected Recording price \(adjusted by hand\?\): legend=18989, pro=12989, starter=7000\. Nothing changed\./);
      assert.deepEqual(await prices(), { starter: 7000, pro: 12989, legend: 18989 }, "kept, nothing overwritten");
      await setPackages(afterM12);
      // Mix adjusted by hand (consistent gross and net, but not an approved price)
      await setMix({ "mix-bv": [9989, Math.round(9989 * 10000 / 12100)] });
      await assert.rejects(admin.query(M12), /Unexpected Mix & Master price \(adjusted by hand\?\): .*mix-bv=9989@2100/);
      assert.deepEqual((await mix())["mix-bv"], [9989, 8255], "kept, nothing overwritten");
      // a mixed state (some rows at migration 11's price, some final) is completed
      await setMix({ "mix-bv": MIX_M11["mix-bv"], master: MIX_M11.master });
      await setPackages(afterM11);
      await admin.query(M12);
      assert.deepEqual(await mix(), MIX_M12);
      assert.deepEqual(await prices(), packagesBefore);
      // after migration 12, the older price migrations stop and roll back
      await assert.rejects(admin.query(M11), /Unexpected (Recording|Mix & Master) price/);
      await assert.rejects(admin.query(M8), /Unexpected Recording price/);
      assert.deepEqual(await prices(), afterM12);
      assert.deepEqual(await mix(), MIX_M12);
    });

    await t.test("migration 13 refuses a hand-adjusted price and changes nothing; 8, 11 and 12 refuse to run after it", async () => {
      await setMix(MIX_M12);
      const mixBefore = await mix();
      // Pro adjusted by hand, Legend still at migration 12's price
      await setPackages({ starter: 6489, pro: 12500, legend: 18989 });
      await assert.rejects(admin.query(M13), /Unexpected Recording price \(adjusted by hand\?\): legend=18989, pro=12500, starter=6489\. Nothing changed\./);
      assert.deepEqual(await prices(), { starter: 6489, pro: 12500, legend: 18989 }, "kept, nothing overwritten (Legend not moved either)");
      // Starter is not changed by migration 13: any other Starter price is refused
      for (const starter of [6989, 7000]) {
        await setPackages({ ...afterM12, starter });
        await assert.rejects(admin.query(M13), /Unexpected Recording price/, `starter = ${starter}`);
        assert.equal((await prices()).starter, starter, `starter = ${starter} kept`);
      }
      // A mixed state (Pro already new, Legend at migration 12's price) is completed; Pro is not touched.
      await setPackages({ starter: 6489, pro: 11989, legend: 18989 });
      const proBefore = (await admin.query("select updated_at from public.packages where id = 'pro'")).rows[0].updated_at;
      await admin.query(M13);
      assert.deepEqual(await prices(), expected);
      const proAfter = (await admin.query("select updated_at from public.packages where id = 'pro'")).rows[0].updated_at;
      assert.equal(proAfter.getTime(), proBefore.getTime(), "a row already at the new price is not touched");
      assert.deepEqual(await mix(), mixBefore, "Mix & Master untouched");
      // After migration 13, the older price migrations stop and roll back.
      await assert.rejects(admin.query(M12), /Unexpected Recording price \(adjusted by hand\?\): legend=16989, pro=11989, starter=6489\./);
      await assert.rejects(admin.query(M11), /Unexpected (Recording|Mix & Master) price/);
      await assert.rejects(admin.query(M8), /Unexpected Recording price/);
      assert.deepEqual(await prices(), expected);
      assert.deepEqual(await mix(), mixBefore);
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
      await setMix(MIX_M11);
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

    await t.test("migration 15: Mix + Master €129.89 / €179.89; refuses a hand-adjusted price; 12, 11 and 8 refuse to run after it", async () => {
      await setMix(MIX_M12);
      const pricesBefore = await prices();
      await admin.query(M15);
      assert.deepEqual(await mix(), MIX_FINAL);
      assert.deepEqual(await prices(), pricesBefore, "Recording untouched");
      await admin.query(M15); // re-run: no error, no change
      assert.deepEqual(await mix(), MIX_FINAL);
      // A single service or a bundle adjusted by hand: the whole file stops, nothing changes.
      for (const [id, cents] of [["mixmaster-bv", 14989], ["master", 5989]]) {
        await setMix(MIX_M12);
        await setMix({ [id]: [cents, Math.round(cents * 10000 / 12100)] });
        const before = await mix();
        await assert.rejects(admin.query(M15), new RegExp(`Unexpected Mix & Master price .*${id}=${cents}@2100`), id);
        assert.deepEqual(await mix(), before, `${id}: nothing overwritten`);
      }
      // Only one bundle already moved: the other follows.
      await setMix({ ...MIX_M12, "mixmaster-bv": MIX_FINAL["mixmaster-bv"] });
      await admin.query(M15);
      assert.deepEqual(await mix(), MIX_FINAL);
      // After migration 15, the older price migrations stop and roll back.
      await assert.rejects(admin.query(M12), /Unexpected (Recording|Mix & Master) price/);
      await assert.rejects(admin.query(M11), /Unexpected (Recording|Mix & Master) price/);
      assert.deepEqual(await mix(), MIX_FINAL);
    });

    await t.test("Mix & Master: the final price is stored, VAT included, net and VAT worked out backwards", async () => {
      await setMix(MIX_M12);
      await admin.query(M12);
      await admin.query(M15);
      const { rows } = await admin.query("select id, gross_cents, net_cents, vat_bps from public.mix_services order by sort");
      for (const r of rows) {
        const p = catalog.mixPrice(r.id);
        assert.equal(r.gross_cents, p.grossCents, `${r.id} final price = catalogue`);
        assert.equal(r.net_cents, p.netCents, `${r.id} net = catalogue`);
        assert.equal(r.gross_cents % 100, 89, `${r.id} ends in ,89`);
      }
    });

    await t.test("a booking keeps the price it was held at", async () => {
      const { rows } = await admin.query("select count(*)::int n from public.bookings where price_cents in (12000, 20000, 28000, 6990, 12990, 18990, 12989, 18989)");
      const n = rows[0].n;
      await setMix(MIX_M11);
      await setPackages(afterM11);
      await admin.query(M11);
      await admin.query(M12);
      await admin.query(M13);
      await admin.query(M15);
      const again = await admin.query("select count(*)::int n from public.bookings where price_cents in (12000, 20000, 28000, 6990, 12990, 18990, 12989, 18989)");
      assert.equal(again.rows[0].n, n, "bookings.price_cents untouched");
    });
  } finally {
    // Leave the catalogue prices in place for the other tests (explicitly:
    // the migrations refuse to run over a price set by a failed test).
    await setPackages(expected);
    await setMix(MIX_FINAL);
    await admin.end();
    await pool.end();
  }
});

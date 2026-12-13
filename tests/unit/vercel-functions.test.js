"use strict";

// Vercel deploys every .js file under api/ (except names starting with "_",
// such as api/_lib) as one Function. A deployment on the Hobby plan may hold
// at most 12: with 14 the Preview deployment failed. Keep the count in check.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { createMixOrdersRouter } = require("../../api/mix-orders");
const { invoke } = require("../helpers/http");

function functionsIn(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith("_") || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...functionsIn(full));
    else if (/\.(js|mjs|cjs|ts)$/.test(entry.name)) out.push(path.relative(path.join(__dirname, "../.."), full));
  }
  return out;
}

test("api/: at most 12 Vercel Functions (Hobby plan limit)", () => {
  const fns = functionsIn(path.join(__dirname, "../../api"));
  assert.ok(fns.length <= 12, `${fns.length} functions: ${fns.join(", ")}`);
});

test("mix-orders router: known operations only", async () => {
  const seen = [];
  const router = createMixOrdersRouter({
    create: async (req, res) => { seen.push("create"); res.statusCode = 200; res.end("{}"); },
    status: async (req, res) => { seen.push("status"); res.statusCode = 200; res.end("{}"); },
  });
  assert.equal((await invoke(router, { method: "POST", url: "/api/mix-orders?op=create" })).status, 200);
  assert.equal((await invoke(router, { method: "GET", url: "/api/mix-orders?op=status&session_id=cs_x" })).status, 200);
  for (const url of ["/api/mix-orders", "/api/mix-orders?op=toString", "/api/mix-orders?op=__proto__", "/api/mix-orders?op=upload"]) {
    assert.equal((await invoke(router, { method: "POST", url })).status, 404, url);
  }
  assert.deepEqual(seen, ["create", "status"]);
});

#!/usr/bin/env node
"use strict";

// Prepares the staff sign-in values LOCALLY, on your own computer:
//
//   node scripts/admin-password.js --out-dir ~/mrkll-admin-secrets
//
// It asks for the password twice (nothing is shown while typing) and
// writes two files, readable only by you (mode 0600), in a NEW folder
// outside this repository:
//
//   ADMIN_PASSWORD_HASH    scrypt hash of the password (N=2^17, r=8, p=1)
//   ADMIN_SESSION_SECRET   a new random signing secret (64 characters)
//
// Neither the password nor the hash nor the secret is printed, logged or
// sent anywhere. Copy each value into Vercel → Project → Settings →
// Environment Variables (type "Sensitive"), together with
// ADMIN_USERNAME=admin, then delete the folder. The README of the staff area
// (docs/admin-and-inquiries.md) has the full procedure.
//
// A password shorter than 12 characters is accepted only after you confirm
// that it is TEMPORARY: replace it with a long password before launch.

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { hashPassword, DEFAULT_COST } = require("../api/_lib/admin-auth");

const REPO = path.resolve(__dirname, "..");

function usage(message) {
  process.stderr.write(`${message ? message + "\n\n" : ""}Usage: node scripts/admin-password.js --out-dir <new folder outside the repository>\n`);
  process.exit(2);
}

function expandHome(p) {
  return p === "~" || p.startsWith("~/") ? path.join(os.homedir(), p.slice(1)) : p;
}

function readArgs(argv) {
  const i = argv.indexOf("--out-dir");
  if (i < 0 || !argv[i + 1]) usage();
  const dir = path.resolve(expandHome(argv[i + 1]));
  const rel = path.relative(REPO, dir);
  if (!rel.startsWith("..") && !path.isAbsolute(rel)) usage("The folder must be OUTSIDE the repository (nothing secret may be committed).");
  if (fs.existsSync(dir)) usage("Choose a folder that does not exist yet (it is created with access for you only).");
  return { dir };
}

// Reads one line from the terminal without showing it.
function askHidden(question) {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stderr.write(question);
    let value = "";
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\u0003") { stdin.setRawMode(false); process.stderr.write("\n"); process.exit(130); }
        if (ch === "\r" || ch === "\n" || ch === "\u0004") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.removeListener("data", onData);
          process.stderr.write("\n");
          resolve(value);
          return;
        }
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

function askVisible(question) {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stderr.write(question);
    stdin.resume();
    stdin.setEncoding("utf8");
    stdin.once("data", (d) => { stdin.pause(); resolve(String(d).trim()); });
  });
}

async function main() {
  const { dir } = readArgs(process.argv.slice(2));
  if (!process.stdin.isTTY) throw new Error("Run this in a terminal: the password is read from the keyboard, never from a file or a pipe.");

  const first = await askHidden("Staff password: ");
  if (first.length < 8) throw new Error("Use at least 8 characters.");
  if (first.length > 200) throw new Error("Use at most 200 characters.");
  if (/[\u0000-\u001f\u007f]/.test(first)) throw new Error("The password contains a control character.");
  const second = await askHidden("Repeat the password: ");
  if (first !== second) throw new Error("The two passwords are different. Nothing was written.");

  if (first.length < 12) {
    process.stderr.write(
      "\n  WARNING: this password is short and weak. Use it ONLY as a temporary\n" +
      "  password, and replace it with a long one (16+ characters, e.g. from a\n" +
      "  password manager) before the public launch.\n\n");
    const answer = await askVisible('Type "temporary" to continue: ');
    if (answer !== "temporary") throw new Error("Stopped. Nothing was written.");
  }

  process.stderr.write("Hashing (a few seconds)…\n");
  const hash = await hashPassword(first, DEFAULT_COST);
  const secret = crypto.randomBytes(48).toString("base64url");

  fs.mkdirSync(path.dirname(dir), { recursive: true });
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  fs.writeFileSync(path.join(dir, "ADMIN_PASSWORD_HASH"), hash, { mode: 0o600, flag: "wx" });
  fs.writeFileSync(path.join(dir, "ADMIN_SESSION_SECRET"), secret, { mode: 0o600, flag: "wx" });

  process.stderr.write(
    `\nWritten (values not shown) in ${dir}:\n` +
    "  ADMIN_PASSWORD_HASH\n  ADMIN_SESSION_SECRET\n\n" +
    "Next: add ADMIN_USERNAME=admin and these two values in Vercel (Sensitive),\n" +
    "redeploy, sign in at /admin, then delete this folder.\n");
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
});

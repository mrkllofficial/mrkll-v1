#!/usr/bin/env node
"use strict";

// Creates the values for the staff area (technician agenda), LOCALLY, on
// Carlo's computer:
//
//   node scripts/admin-password.js
//
// It asks for the studio password twice (nothing is shown while typing)
// and prints:
//   ADMIN_PASSWORD_HASH   — scrypt hash of the password (not the password)
//   ADMIN_SESSION_SECRET  — a new random signing secret
//
// Paste both into Vercel → Project → Settings → Environment Variables,
// environment "Preview" only, type "Sensitive". Never paste them in a chat,
// a commit or a ticket. Nothing is sent anywhere by this script.

const crypto = require("crypto");
const { hashPassword } = require("../api/_lib/admin-auth");

function ask(question) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      reject(new Error("Run this in a terminal (the password is read without echo)."));
      return;
    }
    process.stdout.write(question);
    let value = "";
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const onData = (ch) => {
      if (ch === "\u0003") { process.stdout.write("\n"); process.exit(130); }
      if (ch === "\r" || ch === "\n" || ch === "\u0004") {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener("data", onData);
        process.stdout.write("\n");
        resolve(value);
        return;
      }
      if (ch === "\u007f" || ch === "\b") { value = value.slice(0, -1); return; }
      value += ch;
    };
    stdin.on("data", onData);
  });
}

async function main() {
  const first = await ask("Studio password (min. 12 characters): ");
  if (first.length < 12) throw new Error("Use at least 12 characters.");
  if (first.length > 200) throw new Error("Use at most 200 characters.");
  const second = await ask("Repeat the password: ");
  if (first !== second) throw new Error("The two passwords are different.");
  const hash = await hashPassword(first);
  const secret = crypto.randomBytes(48).toString("base64url");
  process.stdout.write(
    "\nAdd these two variables in Vercel (Preview only, Sensitive):\n\n" +
    `ADMIN_PASSWORD_HASH=${hash}\n` +
    `ADMIN_SESSION_SECRET=${secret}\n\n` +
    "Then redeploy the Preview. Do not share these values.\n"
  );
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
});

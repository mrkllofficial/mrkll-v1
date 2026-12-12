#!/usr/bin/env node
"use strict";

// Phase 5.2 — one-time Google authorisation for the Drive proof of concept.
// Run LOCALLY by Carlo, signed in to the MRKLL Google account:
//
//   GOOGLE_OAUTH_CLIENT_ID=… GOOGLE_OAUTH_CLIENT_SECRET=… node scripts/google-auth.js
//
// (or run it without the variables: it asks for them, without echo for the secret)
//
// 1. Opens Google's consent page (scope drive.file only: the app can see
//    only the files and folder it creates — never the rest of the Drive).
// 2. Receives the answer on http://127.0.0.1:<random port> (PKCE + state).
// 3. Creates the test folder "MRKLL Client Uploads — TEST" in that Drive.
// 4. Prints, in THIS terminal only, GOOGLE_DRIVE_REFRESH_TOKEN and
//    GOOGLE_DRIVE_FOLDER_ID for Vercel → Preview → Sensitive.
//
// Nothing is written to disk and nothing is sent anywhere except Google.
// Never paste the printed values in a chat, a commit or a ticket.

const http = require("http");
const crypto = require("crypto");
const { execFile } = require("child_process");

const SCOPE = "https://www.googleapis.com/auth/drive.file";
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const FOLDER_NAME = "MRKLL Client Uploads — TEST";

function ask(question, { hidden = false } = {}) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) { reject(new Error("Run this in a terminal.")); return; }
    process.stdout.write(question);
    let value = "";
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\u0003") { process.stdout.write("\n"); process.exit(130); }
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode(false); stdin.pause(); stdin.removeListener("data", onData);
          process.stdout.write("\n");
          resolve(value.trim());
          return;
        }
        if (ch === "\u007f" || ch === "\b") { value = value.slice(0, -1); continue; }
        value += ch;
        if (!hidden) process.stdout.write(ch);
      }
    };
    stdin.on("data", onData);
  });
}

function openBrowser(url) {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
  execFile(cmd, [url], () => {});
}

async function main() {
  const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID || await ask("OAuth client ID: ");
  const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET || await ask("OAuth client secret (hidden): ", { hidden: true });
  if (!/\.apps\.googleusercontent\.com$/.test(clientId)) throw new Error("The client ID should end with .apps.googleusercontent.com");
  if (!clientSecret) throw new Error("The client secret is required.");

  const verifier = crypto.randomBytes(48).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const state = crypto.randomBytes(16).toString("base64url");

  const { code, redirectUri } = await new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname !== "/callback") { res.statusCode = 404; res.end(); return; }
      const ok = url.searchParams.get("state") === state && url.searchParams.get("code");
      res.setHeader("content-type", "text/plain; charset=utf-8");
      res.end(ok ? "MRKLL: authorisation received. You can close this tab and go back to the terminal."
        : `MRKLL: authorisation failed (${url.searchParams.get("error") || "invalid answer"}).`);
      server.close();
      if (!ok) reject(new Error(`Google answered: ${url.searchParams.get("error") || "state mismatch"}`));
      else resolve({ code: url.searchParams.get("code"), redirectUri: `http://127.0.0.1:${server.address().port}/callback` });
    });
    server.listen(0, "127.0.0.1", () => {
      const redirect = `http://127.0.0.1:${server.address().port}/callback`;
      const auth = `${AUTH_URL}?${new URLSearchParams({
        client_id: clientId, redirect_uri: redirect, response_type: "code", scope: SCOPE,
        access_type: "offline", prompt: "consent", state, code_challenge: challenge, code_challenge_method: "S256",
      })}`;
      process.stdout.write(`\nOpen this page and sign in with the MRKLL Google account:\n\n${auth}\n\n`);
      openBrowser(auth);
    });
    setTimeout(() => { server.close(); reject(new Error("No answer within 5 minutes.")); }, 5 * 60 * 1000).unref();
  });

  const tokenRes = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri,
      grant_type: "authorization_code", code_verifier: verifier,
    }).toString(),
  });
  const tokens = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !tokens.refresh_token) {
    throw new Error(`Token exchange failed: ${tokens.error || tokenRes.status}. ` +
      "If no refresh token came back, remove the app from https://myaccount.google.com/permissions and run again.");
  }
  if (!String(tokens.scope || "").split(" ").includes(SCOPE) || String(tokens.scope).split(" ").length !== 1) {
    process.stdout.write(`\nWarning: granted scopes are "${tokens.scope}" (expected only drive.file).\n`);
  }
  const bearer = { Authorization: `Bearer ${tokens.access_token}` };

  const about = await fetch("https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)", { headers: bearer })
    .then((r) => r.json()).catch(() => ({}));

  const folderRes = await fetch("https://www.googleapis.com/drive/v3/files?fields=id,name", {
    method: "POST",
    headers: { ...bearer, "Content-Type": "application/json" },
    body: JSON.stringify({ name: FOLDER_NAME, mimeType: "application/vnd.google-apps.folder", appProperties: { mrkll_poc: "1" } }),
  });
  const folder = await folderRes.json().catch(() => ({}));
  if (!folderRes.ok || !folder.id) throw new Error(`Could not create the test folder: ${(folder.error && folder.error.status) || folderRes.status}`);

  process.stdout.write(
    `\nAuthorised Google account: ${(about.user && about.user.emailAddress) || "(unknown)"}\n` +
    `Created folder: ${FOLDER_NAME}\n\n` +
    "Add these in Vercel → Settings → Environment Variables → Preview only, type Sensitive:\n\n" +
    `GOOGLE_OAUTH_CLIENT_ID=${clientId}\n` +
    "GOOGLE_OAUTH_CLIENT_SECRET=(the secret you just used)\n" +
    `GOOGLE_DRIVE_REFRESH_TOKEN=${tokens.refresh_token}\n` +
    `GOOGLE_DRIVE_FOLDER_ID=${folder.id}\n` +
    "DRIVE_POC_ENABLED=1\n\n" +
    "Do not share these values. Then redeploy the Preview and open /studio-upload-test.html.\n"
  );
}

main().catch((error) => {
  process.stderr.write(`\n${error.message}\n`);
  process.exit(1);
});

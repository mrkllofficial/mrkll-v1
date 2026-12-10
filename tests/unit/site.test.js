"use strict";

// Static checks of the public pages (no browser): SEO basics, accessibility
// basics, local resources only, no broken internal links or anchors.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "../..");
const PAGES = fs.readdirSync(ROOT).filter((f) => f.endsWith(".html"));
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
const NOINDEX = new Set(["checkout.html", "booking-success.html", "404.html"]);

test("every page has lang, a unique title and a description", () => {
  const titles = new Map();
  assert.ok(PAGES.length >= 13, `found ${PAGES.length} pages`);
  for (const p of PAGES) {
    const s = read(p);
    assert.match(s, /<html lang="en">/, p);
    const title = (s.match(/<title>([^<]+)<\/title>/) || [])[1];
    assert.ok(title && title.length >= 10 && title.length <= 70, `${p}: title "${title}"`);
    assert.ok(!titles.has(title), `${p}: duplicate title with ${titles.get(title)}`);
    titles.set(title, p);
    const desc = (s.match(/<meta name="description" content="([^"]+)">/) || [])[1];
    assert.ok(desc && desc.length >= 50 && desc.length <= 170, `${p}: description length ${desc && desc.length}`);
    assert.match(s, /<meta name="viewport" content="width=device-width, initial-scale=1.0">/, p);
  }
});

test("indexable pages have canonical + Open Graph; private pages are noindex", () => {
  const sitemap = read("sitemap.xml");
  for (const p of PAGES) {
    const s = read(p);
    if (NOINDEX.has(p)) {
      assert.match(s, /<meta name="robots" content="noindex/, p);
      assert.ok(!sitemap.includes(`/${p}<`), `${p} must not be in the sitemap`);
      continue;
    }
    const url = p === "index.html" ? "https://mrkll.com/" : `https://mrkll.com/${p}`;
    assert.ok(s.includes(`<link rel="canonical" href="${url}">`), `${p}: canonical`);
    assert.ok(s.includes(`<meta property="og:url" content="${url}">`), `${p}: og:url`);
    assert.match(s, /<meta property="og:image" content="https:\/\/mrkll\.com\/images\/opt\/og-mrkll\.jpg">/, p);
    assert.ok(sitemap.includes(`<loc>${url}</loc>`), `${p}: in sitemap`);
  }
  assert.match(read("robots.txt"), /Sitemap: https:\/\/mrkll\.com\/sitemap\.xml/);
  assert.match(read("robots.txt"), /Disallow: \/api\//);
});

test("only local resources (no CDN, no Google Fonts): works under the CSP", () => {
  for (const p of PAGES) {
    const s = read(p);
    for (const m of s.matchAll(/<(?:script|link|img|source|audio)\b[^>]*?(?:src|href|srcset)="(https?:[^"]+)"/g)) {
      if (/rel="canonical"/.test(m[0])) continue;
      assert.fail(`${p}: external resource ${m[1]}`);
    }
    assert.doesNotMatch(s, /<script>(?!\s*$)/, `${p}: inline script (blocked by the CSP)`);
    assert.doesNotMatch(s, / on[a-z]+="/, `${p}: inline event handler (blocked by the CSP)`);
  }
  const csp = JSON.parse(read("vercel.json")).headers[0].headers.find((h) => h.key === "Content-Security-Policy").value;
  assert.match(csp, /script-src 'self';/);
  assert.match(csp, /frame-ancestors 'none'/);
});

test("all local links, images and anchors exist (exact case, as on Vercel)", () => {
  const ids = new Map(PAGES.map((p) => [p, new Set([...read(p).matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]))]));
  const exists = (rel) => {
    // Case-sensitive check, like Vercel (macOS would hide a wrong case).
    let dir = ROOT;
    for (const part of rel.split("/")) {
      if (!fs.existsSync(dir) || !fs.readdirSync(dir).includes(part)) return false;
      dir = path.join(dir, part);
    }
    return true;
  };
  for (const p of PAGES) {
    const s = read(p);
    for (const [, attr, value] of s.matchAll(/\b(href|src|srcset)="([^"]+)"/g)) {
      if (/^(https?:|mailto:|tel:|data:)/.test(value)) continue;
      const [target, frag] = value.split(" ")[0].split("#");
      const file = target.split("?")[0].replace(/^\//, "") || (target === "/" ? "index.html" : p);
      assert.ok(exists(file), `${p}: ${attr}="${value}" -> missing ${file}`);
      if (frag && file.endsWith(".html")) assert.ok(ids.get(file).has(frag), `${p}: missing anchor ${value}`);
    }
  }
});

test("accessibility basics: alt text, real buttons, labelled form fields", () => {
  for (const p of PAGES) {
    const s = read(p);
    for (const img of s.matchAll(/<img\b[^>]*>/g)) assert.match(img[0], /\balt="[^"]+"/, `${p}: ${img[0]}`);
    assert.doesNotMatch(s, /<div class="hamburger"/, `${p}: hamburger must be a button`);
    if (s.includes('id="hamburger"')) {
      assert.match(s, /<button type="button" class="hamburger" id="hamburger" aria-label="Open menu" aria-controls="mobileMenu" aria-expanded="false">/, p);
      assert.match(s, /id="mobileMenuClose"/, `${p}: menu can be closed`);
    }
    for (const field of s.matchAll(/<(input|select|textarea)\b[^>]*\bid="([^"]+)"[^>]*>/g)) {
      if (/type="hidden"/.test(field[0])) continue;
      assert.ok(s.includes(`for="${field[2]}"`) || /aria-label=/.test(field[0]), `${p}: #${field[2]} has no label`);
    }
    assert.doesNotMatch(s, /wa\.me\/X/, `${p}: placeholder WhatsApp number`);
  }
});

test("optimised images exist for every photo; originals are not deployed", () => {
  for (const p of PAGES) {
    for (const m of read(p).matchAll(/images\/([^"\s]+\.(?:jpe?g|webp))/gi)) {
      assert.ok(m[1].startsWith("opt/"), `${p}: serves an original photo images/${m[1]}`);
    }
  }
  const ignore = read(".vercelignore");
  assert.match(ignore, /^\/images\/\*\.jpg$/m);
  for (const f of fs.readdirSync(path.join(ROOT, "images", "opt"))) {
    assert.ok(fs.statSync(path.join(ROOT, "images", "opt", f)).size < 600 * 1024, `images/opt/${f} is over 600 KB`);
  }
});

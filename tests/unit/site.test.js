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
      if (attr === "href") {
        assert.notEqual(value.trim(), "#", `${p}: empty link href="#"`);
        assert.doesNotMatch(value, /^javascript:/i, `${p}: javascript: link`);
      }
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

test("STUDIOS menu: dropdown and mobile sub-menu on every page, to the three service pages", () => {
  for (const p of PAGES) {
    const s = read(p);
    if (!s.includes('class="nav-links"')) continue;
    const pre = p === "404.html" ? "/" : "";
    const dd = /<div class="nav-dropdown(?: is-active)?" data-nav-dropdown>([\s\S]*?)<\/div>\s*<\/div>/.exec(s);
    assert.ok(dd, `${p}: STUDIOS dropdown`);
    const studioPage = ["studios", "recording", "mixing", "mastering", "studio-rental", "booking", "checkout"].includes(p.replace(/\.html$/, ""));
    const own = p === "studios.html" ? ' class="nav-link active" aria-current="page"' : studioPage ? ' class="nav-link active"' : ' class="nav-link"';
    assert.ok(dd[1].includes(`<a href="${pre}studios.html"${own}>STUDIOS</a>`), `${p}: STUDIOS text links to studios.html (active on studio pages)`);
    assert.match(dd[1], /<button type="button" class="nav-dropdown-toggle" aria-expanded="false" aria-controls="studiosMenu" aria-label="[^"]+">/, `${p}: toggle`);
    const items = [...dd[1].matchAll(/<a href="([^"]+)"(?: class="active" aria-current="page")?>([A-Z]+)<\/a>/g)].map((m) => `${m[2]}=${m[1]}`);
    assert.deepEqual(items, [`RECORDING=${pre}recording.html`, `MIXING=${pre}mixing.html`, `MASTERING=${pre}mastering.html`], p);
    for (const svc of ["recording", "mixing", "mastering"]) {
      assert.equal(dd[1].includes(`href="${pre}${svc}.html" class="active" aria-current="page"`), p === `${svc}.html`, `${p}: ${svc} marked current only on its own page`);
    }

    const mobile = /<nav class="mobile-menu"[\s\S]*?<\/nav>/.exec(s)[0];
    assert.match(mobile, /class="mobile-submenu-toggle" aria-expanded="false" aria-controls="mobileStudiosMenu"/, `${p}: mobile toggle`);
    const sub = /<div class="mobile-submenu-list" id="mobileStudiosMenu" hidden>([\s\S]*?)<\/div>/.exec(mobile);
    assert.ok(sub, `${p}: mobile sub-menu`);
    assert.deepEqual([...sub[1].matchAll(/href="([^"]+)"/g)].map((m) => m[1]), [`${pre}recording.html`, `${pre}mixing.html`, `${pre}mastering.html`], p);
  }
});

test("Studios service cards are whole-card links; service CTAs lead to checkout or the request form", () => {
  const studios = read("studios.html");
  const cards = [...studios.matchAll(/<a class="service-card" href="([^"]+)">[\s\S]*?<h3>([A-Za-z ]+)<\/h3>[\s\S]*?<\/a>/g)].map((m) => `${m[2]}=${m[1]}`);
  assert.deepEqual(cards, ["Recording=recording.html", "Mixing=mixing.html", "Mastering=mastering.html"]);

  const recording = read("recording.html");
  for (const pkg of ["starter", "pro", "legend"]) {
    assert.ok(recording.includes(`href="checkout.html?package=${pkg}"`), `recording: ${pkg} → checkout`);
  }
  const mastering = read("mastering.html");
  assert.ok(mastering.includes('href="booking.html?service=mastering&amp;offer=standard#bookingRequestForm"'), "mastering order CTA");
  assert.match(mastering, /<strong>€49<\/strong>/, "standard mastering price (€49, authorised)");
  const mixing = read("mixing.html");
  assert.match(mixing, /href="mailto:[^"]+@mrkll\.com" class="btn btn--secondary"/, "mixing e-mail CTA");
  for (const offer of ["mixmaster&amp;offer=beat-vocals", "mixmaster&amp;offer=stems", "mastering&amp;offer=standard"]) {
    assert.ok(mixing.includes(`href="booking.html?service=${offer}#bookingRequestForm"`), `mixing order CTA ${offer}`);
  }
  const studiosRoutes = [...studios.matchAll(/href="(studio-rental\.html|mixing\.html#order|recording\.html#packages)"/g)].map((m) => m[1]);
  for (const href of ["studio-rental.html", "mixing.html#order", "recording.html#packages"]) assert.ok(studiosRoutes.includes(href), `studios links ${href}`);
  assert.ok(read("recording.html").includes('href="mixing.html#order"'), "recording → Mix & Master");
  assert.equal(read("index.html").includes("recording.html#packages"), true, "header CTA → recording packages");
  const booking = read("booking.html");
  for (const v of ["recording", "content", "mixmaster", "mixing", "mastering"]) assert.ok(booking.includes(`<option value="${v}">`), `booking form offers ${v}`);
});

test("generated pages match their sources (npm run site:check) and image slots are documented", () => {
  const { execFileSync } = require("child_process");
  execFileSync(process.execPath, [path.join(ROOT, "scripts/site/build.js"), "--check"], { cwd: ROOT, stdio: "pipe" });
  const manifest = JSON.parse(read("images/manifest.json"));
  const list = Object.entries(manifest.images);
  assert.ok(list.length >= 20, `${list.length} image slots`);
  for (const [id, img] of list) {
    assert.match(id, /^IMG-\d{2}$/);
    assert.ok(img.alt && img.file && img.ratio, `${id}: alt, file and ratio documented`);
    assert.ok(["placeholder", "interim", "final"].includes(img.status), `${id}: status ${img.status}`);
  }
  for (const p of PAGES) assert.doesNotMatch(read(p), /JOIN NOW|Producer Contest/i, `${p}: contest block removed`);
});

test("the MRKLL motto appears exactly as approved, and the old line is gone", () => {
  const MOTTO = "Where the frequencies becomes reality";
  for (const p of PAGES) {
    const s = read(p);
    assert.ok(s.includes(MOTTO), `${p}: motto`);
    assert.doesNotMatch(s, /Where Sound Becomes Frequencies|Where the frequencies become reality/i, `${p}: no other wording`);
  }
  assert.ok(read("index.html").includes(`"slogan": "${MOTTO}"`) || read("index.html").includes(`"slogan":"${MOTTO}"`), "structured data slogan");
});

test("studio rental: a request form, separate from recording sessions, with no public ID upload and no unapproved prices", () => {
  const s = read("studio-rental.html");
  assert.match(s, /<form class="summary-card rental-form" id="rentalForm" action="\/api\/contact"/);
  assert.doesNotMatch(s, /type="file"/, "no document upload");
  assert.doesNotMatch(s, /checkout\.html/, "rental never starts the session checkout");
  assert.doesNotMatch(s, /€\s?\d/, "no rental price published before approval");
  assert.ok(s.includes('<script src="js/rental.js" defer></script>') || /<script src="js\/rental\.js"/.test(s), "rental script");
  const config = read("js/site-config.js");
  assert.match(config, /rentalRates: null/, "rental rates stay unpublished until approved");
  const rental = read("js/rental.js");
  assert.match(rental, /service: "rental"/);
  assert.match(rental, /\/api\/availability\?package=/, "availability is read-only");
  assert.doesNotMatch(rental, /method: "POST"[\s\S]*\/api\/checkout|\/api\/checkout/, "no checkout call");
  assert.ok(read("sitemap.xml").includes("https://mrkll.com/studio-rental.html"));
});

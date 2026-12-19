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
const NOINDEX = new Set(["checkout.html", "booking-success.html", "404.html", "studio-admin.html", "studio-upload-test.html",
  "order.html", "order-success.html", "upload.html"]);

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
    const studioPage = ["studios", "recording", "mixing", "mastering", "studio-rental", "booking", "checkout",
      "mixing-beat-vocals", "mixing-full-stems", "order", "order-success"].includes(p.replace(/\.html$/, ""));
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

test("Studios service cards are whole-card links; service CTAs lead to checkout or the order pages", () => {
  const studios = read("studios.html");
  const cards = [...studios.matchAll(/<a class="service-card" href="([^"]+)">[\s\S]*?<h3>([A-Za-z ]+)<\/h3>[\s\S]*?<\/a>/g)].map((m) => `${m[2]}=${m[1]}`);
  assert.deepEqual(cards, ["Recording=recording.html", "Mixing=mixing.html", "Mastering=mastering.html"]);

  const recording = read("recording.html");
  for (const pkg of ["starter", "pro", "legend"]) {
    assert.ok(recording.includes(`href="checkout.html?package=${pkg}"`), `recording: ${pkg} → checkout`);
  }
  const mastering = read("mastering.html");
  assert.ok(mastering.includes('href="order.html?service=master"'), "mastering order CTA → order review");
  assert.match(mastering, /<strong>€49\.89<\/strong>/, "mastering price (€49.89, VAT included)");
  const mixing = read("mixing.html");
  assert.match(mixing, /href="mailto:[^"]+@mrkll\.com" class="btn btn--secondary"/, "mixing e-mail CTA");
  for (const href of ["mixing-beat-vocals.html", "mixing-full-stems.html", "mixing-beat-vocals.html#buy", "mixing-full-stems.html#buy", "mastering.html"]) {
    assert.ok(mixing.includes(`href="${href}"`), `mixing → product page ${href}`);
  }
  assert.doesNotMatch(mixing + mastering, /booking\.html\?service=(mixing|mixmaster|mastering)/, "no enquiry flow for online services");
  for (const [page, services] of [["mixing-beat-vocals.html", ["mix-bv", "mixmaster-bv"]], ["mixing-full-stems.html", ["mix-stems", "mixmaster-stems"]], ["mastering.html", ["master"]]]) {
    const s = read(page);
    for (const id of services) assert.ok(s.includes(`href="order.html?service=${id}"`), `${page}: buy ${id}`);
    for (const part of ["Included", "Not included", "Estimated production time", "What to", "Formats and specs", "How to export", "VAT included", "Net €"]) {
      assert.ok(s.includes(part), `${page}: ${part}`);
    }
    assert.match(s, /estimate, not a guarantee/, `${page}: no guaranteed time`);
  }
  const studiosRoutes = [...studios.matchAll(/href="(studio-rental\.html|mixing\.html#order|recording\.html#packages)"/g)].map((m) => m[1]);
  for (const href of ["studio-rental.html", "mixing.html#order", "recording.html#packages"]) assert.ok(studiosRoutes.includes(href), `studios links ${href}`);
  assert.ok(read("recording.html").includes('href="mixing.html#order"'), "recording → Mix & Master");
  assert.equal(read("index.html").includes("recording.html#packages"), true, "header CTA → recording packages");
  const booking = read("booking.html");
  for (const v of ["recording", "content", "mixing", "other"]) assert.ok(booking.includes(`<option value="${v}">`), `booking form offers ${v}`);
  assert.doesNotMatch(booking, /data-for="(mixing|mixmaster|mastering)"/, "single-track mixes are bought online, not requested");
  assert.match(read("js/booking-form.js"), /"mixing:stems": "mixing-full-stems\.html"/, "old request links go to the product pages");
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
  const MOTTO = "Where Sound Becomes Frequencies";
  for (const p of PAGES) {
    const s = read(p);
    assert.ok(s.includes(MOTTO), `${p}: motto`);
    assert.doesNotMatch(s, /Where frequencies becomes reality|Where the frequencies become|frequencies become reality/i, `${p}: no other wording`);
  }
  assert.ok(read("index.html").includes(`"slogan": "${MOTTO}"`) || read("index.html").includes(`"slogan":"${MOTTO}"`), "structured data slogan");
});

test("studio rental: a request form, separate from recording sessions, with no public ID upload and only the approved prices", () => {
  const s = read("studio-rental.html");
  assert.match(s, /<form class="summary-card rental-form" id="rentalForm" method="post"/);
  assert.match(s, /data-wa-request>Register Request<\/button>/);
  assert.doesNotMatch(s, /type="file"/, "no document upload");
  assert.doesNotMatch(s, /checkout\.html/, "rental never starts the session checkout");
  const prices = [...s.matchAll(/€(\d+(?:\.\d{2})?)/g)].map((m) => m[1]);
  assert.ok(prices.length >= 4, "rental prices are published");
  for (const p of prices) assert.ok(["39.89", "74.89", "109.89", "149.89"].includes(p), `studio-rental: unexpected price €${p}`);
  assert.ok(s.includes('data-rates="{&quot;2&quot;:3989,&quot;4&quot;:7489,&quot;6&quot;:10989,&quot;day&quot;:14989}"'), "rates (cents, VAT included) reach the request form");
  assert.match(s, /10:00 – 23:00/, "opening hours to 23:00");
  assert.match(s, /<span class="rate-time">Full day<\/span><span class="rate-price">€149\.89<\/span><span class="rate-note">8 hours<\/span>/, "full day = 8 hours");
  assert.match(s, /One fixed price per rental, VAT included/);
  assert.match(s, /Registered[\s\S]*Sent[\s\S]*Confirmed[\s\S]*Declined/, "the request → confirmation states are explained");
  assert.ok(s.includes('<script src="js/rental.js" defer></script>') || /<script src="js\/rental\.js"/.test(s), "rental script");
  const config = read("js/site-config.js");
  assert.doesNotMatch(config, /assistedSessionsFrom/, "no public limit on session hours");
  const rental = read("js/rental.js");
  assert.match(rental, /register\(\{ kind: "rental", serviceId: state\.duration, date: when\.date, time: when\.time, people: form\.elements\.people\.value, summary: summary, compose: compose \}\)/,
    "only duration, date, time and the people count (checked, never stored) are sent; the rest goes only into the customer's WhatsApp message");
  // Studio capacity: 1 to 4 people, never more (no "5 or more" choice).
  const people = s.match(/<select id="rt-people" name="people" required>([\s\S]*?)<\/select>/);
  assert.ok(people, "people select");
  assert.deepEqual([...people[1].matchAll(/value="([^"]+)"/g)].map((m) => m[1]), ["1", "2", "3", "4"]);
  assert.match(s, /for up to 4 people/);
  assert.match(rental, /wa\.peopleProblem\(form\.elements\.people\.value\)/, "the form checks the people count before registering");
  assert.match(rental, /\/api\/availability\?package=/, "availability is read-only");
  assert.doesNotMatch(rental, /method: "POST"[\s\S]*\/api\/checkout|\/api\/checkout/, "no checkout call");
  assert.ok(read("sitemap.xml").includes("https://mrkll.com/studio-rental.html"));
});

test("prices: every public price is final, VAT included, ends in ,89 — the same everywhere, no 'Quote' placeholders", () => {
  const catalog = require("../../api/_lib/catalog");
  const { PRICE_CENTS, VAT_BPS } = require("../../scripts/site/build.js");
  assert.equal(VAT_BPS, 2100);
  // The approved final prices (December 2026): VAT included, ending in ,89.
  assert.deepEqual(catalog.allPrices().map((p) => [p.id, p.grossCents]), [
    ["starter", 6489], ["pro", 12989], ["legend", 18989],
    ["2", 3989], ["4", 7489], ["6", 10989], ["day", 14989],
    ["mix-bv", 8989], ["mix-stems", 14389], ["master", 4989], ["mixmaster-bv", 15889], ["mixmaster-stems", 19889],
  ]);
  const FINAL = new Set();
  const BREAKDOWN = new Set(); // net and VAT, shown only as parts of a final price
  for (const cents of Object.values(PRICE_CENTS)) {
    assert.equal(cents % 100, 89, `${cents}: ends in ,89`);
    FINAL.add((cents / 100).toFixed(2));
    const split = catalog.splitGross(cents, VAT_BPS);
    assert.equal(split.netCents + split.taxCents, cents, "net + VAT = the final price (VAT never added on top)");
    BREAKDOWN.add((split.netCents / 100).toFixed(2));
    BREAKDOWN.add((split.taxCents / 100).toFixed(2));
  }
  for (const p of PAGES) {
    const s = read(p).replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>/g, "");
    assert.doesNotMatch(s, /\bQuote\b|Price on request|On confirmation/, `${p}: no price placeholder`);
    assert.doesNotMatch(s, /\+ VAT|plus VAT|excl(\.|uding) VAT|VAT[- ]exclusive/i, `${p}: VAT is never added on top`);
    for (const m of s.matchAll(/€\s?(\d+(?:\.\d{2})?)/g)) {
      assert.ok(FINAL.has(m[1]) || BREAKDOWN.has(m[1]), `${p}: unexpected price €${m[1]}`);
      if (!FINAL.has(m[1])) {
        const around = s.slice(Math.max(0, m.index - 120), m.index + 40);
        assert.match(around, /Net|VAT/, `${p}: €${m[1]} is only shown as part of a price breakdown`);
      }
    }
  }
  const mixing = read("mixing.html");
  for (const [id, prices] of [["mixing-only", ["€89.89", "€143.89"]], ["mix-master", ["€158.89", "€198.89"]], ["mastering-only", ["€49.89"]]]) {
    const block = (mixing.match(new RegExp(`id="${id}"[\\s\\S]*?</article>`)) || [""])[0];
    assert.ok(block, `mixing: ${id} plan`);
    for (const pr of prices) assert.ok(block.includes(pr), `mixing ${id}: ${pr}`);
  }
  assert.match(mixing, /Fixed prices per track, VAT \(21 %\) included/);
  assert.match(mixing, /Recommended upgrade/, "mixing + mastering is an upgrade, not the only offer");
  for (const page of ["mixing-beat-vocals.html", "mixing-full-stems.html"]) {
    assert.ok(mixing.includes(`href="${page}"`), `mixing only can be ordered: ${page}`);
  }
  assert.match(mixing, /id="workflow"/, "the workflow is explained");
  const recording = read("recording.html");
  for (const pr of ["€64.89", "€129.89", "€189.89"]) assert.ok(recording.includes(pr), `recording package ${pr}`);
  assert.equal((recording.match(/<span class="meta"><strong>\d hours<\/strong>VAT included<\/span>/g) || []).length, 3, "recording prices labelled VAT included");
  const studios = read("studios.html");
  for (const pr of ["€39.89", "€74.89", "€109.89", "€149.89", "€64.89", "€129.89", "€189.89", "€89.89", "€143.89", "€49.89"]) assert.ok(studios.includes(pr), `studios: ${pr}`);
  // Product pages: the final price, then its breakdown (VAT included, not added).
  for (const [page, id, total, net, vat] of [
    ["mixing-beat-vocals.html", "mix-bv", "€89.89", "€74.29", "€15.60"], ["mixing-beat-vocals.html", "mixmaster-bv", "€158.89", "€131.31", "€27.58"],
    ["mixing-full-stems.html", "mix-stems", "€143.89", "€118.92", "€24.97"], ["mixing-full-stems.html", "mixmaster-stems", "€198.89", "€164.37", "€34.52"],
    ["mastering.html", "master", "€49.89", "€41.23", "€8.66"]]) {
    const s = read(page);
    assert.ok(s.includes(`<p class="net"><strong>${total}</strong> VAT included</p>`), `${page}: ${id} final price`);
    assert.ok(s.includes(`<p class="breakdown">Net ${net} · VAT 21 % ${vat} (included)</p>`), `${page}: ${id} breakdown`);
    assert.ok(s.includes(`href="order.html?service=${id}" class="btn btn--primary">Order mix${id.startsWith("mixmaster") ? " + master" : ""} · ${total}</a>`)
      || s.includes(`href="order.html?service=${id}" class="btn btn--primary">Order mastering · ${total}</a>`), `${page}: ${id} order button shows the final price`);
  }
});

test("first paint never depends on the external stylesheet: critical CSS is inlined", () => {
  for (const p of PAGES) {
    const s = read(p);
    const head = s.slice(0, s.indexOf("</head>"));
    const inline = (head.match(/<style>([\s\S]*?)<\/style>/) || [])[1] || "";
    assert.ok(inline.includes("--red") && inline.includes(".mobile-menu") && inline.includes(".navbar"), `${p}: critical CSS`);
    assert.ok(inline.includes("@font-face"), `${p}: fonts declared inline`);
    assert.ok(head.indexOf("<style>") < head.indexOf("css/mrkll.css"), `${p}: inline CSS before the stylesheet`);
    assert.doesNotMatch(head, /css\/fonts\.css/, `${p}: fonts.css merged into the critical CSS`);
    assert.match(head, /<meta name="color-scheme" content="dark">/, p);
  }
});

test("records, contact and clothing: honest content, working request forms", () => {
  const records = read("records.html");
  assert.match(records, /<form[^>]*id="recordsForm"[^>]*data-request-form[^>]*data-service="records"|<form[^>]*data-service="records"[^>]*id="recordsForm"/);
  assert.match(records, /<script src="js\/request-form\.js"/);
  assert.match(records, /type="url"[^>]*required|required[^>]*type="url"/, "a demo link is required");
  assert.doesNotMatch(records, /type="file"/);
  for (const topic of ["Songwriting", "Ghostwriting", "Recording", "Mixing", "Mastering", "Artwork", "Distribution", "Release"]) {
    assert.match(records, new RegExp(topic, "i"), `records: ${topic}`);
  }
  assert.doesNotMatch(records, /guarantee(d)? (success|a deal|distribution|streams)|record deal for every/i);
  const contact = read("contact.html");
  assert.match(contact, /<form[^>]*id="contactForm"[^>]*data-request-form/);
  for (const svc of ["recording", "rental", "mixing", "mastering", "records", "other"]) assert.ok(contact.includes(`data-service="${svc}"`), `contact topic → ${svc}`);
  const clothing = read("clothing.html");
  assert.doesNotMatch(clothing, /€|add to cart|buy now|in stock|shipping/i, "clothing: nothing for sale yet");
  assert.match(clothing, /not on sale yet/i);
  const manifest = JSON.parse(read("images/manifest.json"));
  for (let n = 23; n <= 31; n++) assert.ok(manifest.images[`IMG-${n}`], `manifest IMG-${n}`);
  // No product photos exist yet: no placeholders, sample pieces or campaign
  // frames on the page (the slots stay in the manifest for the real photos).
  assert.doesNotMatch(clothing, /is-placeholder|data-img="IMG-(19|2[3-9]|30)"|Piece 0\d|Details at launch/, "clothing: no placeholders or sample products");
  assert.match(clothing, /id="collection"/, "the header CTA target still exists");
  const api = read("api/contact.js");
  assert.match(api, /records: "Records — Artist Submission"/);
  assert.match(api, /mixmaster: "Mixing \+ Mastering"/);
});

test("phase 4: no public 19:00 limit; Starter, Pro and Legend can always be requested", () => {
  for (const p of PAGES) {
    assert.doesNotMatch(read(p), /from 19:00|Evening sessions|start from 19/i, `${p}: no public engineer-hours limit`);
  }
  for (const f of ["js/booking.js", "js/booking-core.js", "js/site-config.js"]) {
    assert.doesNotMatch(read(f), /assistedSessionsFrom|applyStaffing|19:00/, `${f}: no staffing filter`);
  }
  const booking = read("booking.html");
  for (const [pkg, price] of [["starter", "€64\\.89"], ["pro", "€129\\.89"], ["legend", "€189\\.89"]]) {
    assert.match(booking, new RegExp(`<option value="${pkg}" data-for="recording">[^<]*${price}`), `request option ${pkg}`);
  }
  assert.match(booking, /<option value="custom" data-for="recording">/);
  const checkout = read("checkout.html");
  assert.match(checkout, /id="requestSessionLink" href="booking\.html\?service=recording&amp;offer=pro#bookingRequestForm"/);
  assert.match(checkout, /A request is not a booking until we confirm it/);
  assert.ok(read("recording.html").includes('href="booking.html?service=recording#bookingRequestForm"'), "recording → request a session");
});

test("WhatsApp only at the final step: no floating button, no WhatsApp link or prompt on any page", () => {
  const wa = require("../../js/whatsapp.js");
  assert.equal(wa.NUMBER, "34644136936");
  assert.equal(wa.CONTINUE_LABEL, "Continue to WhatsApp");
  assert.doesNotMatch(read("js/site-config.js"), /whatsappNumber/, "no site-wide WhatsApp setting");
  assert.doesNotMatch(read("js/main.js"), /data-whatsapp|wa\.me/, "main.js shows no WhatsApp button");
  assert.doesNotMatch(read("scripts/site/build.js"), /whatsapp-float|wa\.me\/"|data-whatsapp/, "the page template has no WhatsApp button");
  assert.doesNotMatch(read("css/mrkll.css"), /whatsapp-float/, "no floating-button style left");
  for (const p of PAGES) {
    const s = read(p);
    assert.doesNotMatch(s, /whatsapp-float|data-whatsapp(?![-\w])|data-whatsapp-row/, `${p}: no floating or header/footer WhatsApp button`);
    // The staff agenda (noindex, sign-in only) shares a confirmed order's
    // link with a customer; it is not a public page.
    if (p === "studio-admin.html") continue;
    assert.doesNotMatch(s, /wa\.me|whatsapp:\/\/|api\.whatsapp\.com/i, `${p}: no WhatsApp link in the page itself`);
    assert.doesNotMatch(s, /<a\b[^>]*>[^<]*whatsapp[^<]*<\/a>/i, `${p}: no link labelled WhatsApp`);
    assert.doesNotMatch(s, /<button\b[^>]*>[^<]*whatsapp[^<]*<\/button>/i, `${p}: no button labelled WhatsApp`);
    assert.doesNotMatch(s, /data-whatsapp-preview|btn--whatsapp/, `${p}: no WhatsApp element before the request is registered`);
  }
  // The contact page keeps the number as ordinary contact information.
  assert.match(read("contact.html"), /<dt>WhatsApp Business<\/dt><dd>\+34 644 136 936<\/dd>/);
  // The one WhatsApp action is created by js/whatsapp.js, after registration.
  const src = read("js/whatsapp.js");
  assert.match(src, /function showRegistered[\s\S]*CONTINUE_LABEL[\s\S]*function showNotRegistered/, "the final action belongs to the registered step");
});

test("every public booking journey ends in a registered request, then WhatsApp — none in an online payment", () => {
  const wa = require("../../js/whatsapp.js");
  assert.equal(wa.BASE_URL, "https://wa.me/34644136936");
  const JOURNEYS = {
    "checkout.html": "js/booking.js",
    "studio-rental.html": "js/rental.js",
    "order.html": "js/order.js",
    "booking.html": "js/booking-form.js",
  };
  for (const [page, script] of Object.entries(JOURNEYS)) {
    const html = read(page);
    assert.match(html, /<button type="submit"[^>]*data-wa-request[^>]*>Register Request<\/button>/, `${page}: step 1 — register the request`);
    assert.ok(html.indexOf('src="js/whatsapp.js"') >= 0 && html.indexOf('src="js/whatsapp.js"') < html.indexOf(`src="${script}"`), `${page}: whatsapp.js loads first`);
    assert.match(html, /<div[^>]*class="form-status"[^>]*role="status"/, `${page}: the final step has room for the summary`);
    assert.doesNotMatch(html, /<form[^>]*action="https?:/, `${page}: the form is never sent to another site`);
    const js = read(script);
    assert.match(js, /MRKLLWhatsApp/, `${script}: uses js/whatsapp.js`);
    assert.match(js, /wa\.createRequestFlow\(\{[^}]*form: /, `${script}: two steps — register, then open WhatsApp; a change withdraws the final step`);
    assert.match(js, /summary: summary, compose: compose/, `${script}: the final summary is shown with the reference`);
    assert.doesNotMatch(js, /bindPreview/, `${script}: no message preview before registration`);
    assert.doesNotMatch(js, /create-checkout-session|mix-orders\?op=create|window\.location\.assign|wa\.open\(|createSender/, `${script}: no payment, no redirect, WhatsApp never opened by itself`);
  }
  // No public page offers or describes an online payment any more (the
  // internal payment status pages and the staff/upload pages aside).
  const INTERNAL = new Set(["booking-success.html", "order-success.html", "studio-admin.html"]);
  for (const p of PAGES) {
    if (INTERNAL.has(p)) continue;
    const s = read(p).replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>/g, "");
    assert.doesNotMatch(s, /Stripe|pay securely|secure (online )?payment|(?<!nothing is )paid online|(?<!nothing to )pay online|Continue to payment|after payment/i, `${p}: no online payment wording`);
    assert.doesNotMatch(s, /booking-success\.html|order-success\.html/, `${p}: no link to a payment status page`);
  }
});

test("studios: the room (rock wool, treated not soundproofed, 4 people) and the real equipment, nothing invented", () => {
  const s = read("studios.html");
  assert.match(s, /id="room"[\s\S]*rock wool[\s\S]*not a soundproofed one[\s\S]*Up to 4 people/);
  assert.match(s, /data-img="IMG-37"/, "the real lounge photo");
  const names = [...s.matchAll(/<span class="gear-name">([^<]+)<\/span>/g)].map((m) => m[1]);
  assert.deepEqual(names, ["Audient iD44", "RØDE NT1-A", "Yamaha HS7", "PreSonus Temblor T10", "Sennheiser HD 650", "Beyerdynamic DT 150", "M-Audio Keystation 61"]);
  assert.match(s, /<dt>Woofer<\/dt><dd>10"<\/dd>[\s\S]*<dt>Frequency range<\/dt><dd>20 – 200 Hz<\/dd>[\s\S]*<dt>Power<\/dt><dd>170 W RMS · 250 W peak<\/dd>/, "Temblor T10 specs as given");
  assert.match(s, /Sennheiser HD 650[\s\S]*Open-back[\s\S]*Mixing and monitoring/);
  assert.match(s, /Beyerdynamic DT 150[\s\S]*<dd>Recording<\/dd>/);
  for (const p of PAGES) assert.doesNotMatch(read(p), /Genelec|soundproofed studio|luxury/i, `${p}: no equipment or claims MRKLL does not have`);
  // Tabs are an enhancement: without JavaScript every category is listed.
  assert.match(s, /role="tablist"[^>]*hidden/);
  assert.match(s, /<script src="js\/equipment\.js"/);
  assert.match(read("recording.html"), /Up to 4 people in the studio/);
});

test("live: a short, visual page — image, intro, Human + machine early, concept, second image, philosophy, then events and contact", () => {
  const s = read("live.html");
  const at = (id) => s.indexOf(`id="${id}"`);
  const order = ["what", "human", "moment", "why", "bring"].map(at);
  assert.ok(order.every((v) => v > 0), "every section is present");
  assert.deepEqual([...order].sort((a, b) => a - b), order, "intro → Human + machine → concept → philosophy → final CTA");
  assert.equal([...s.matchAll(/<section /g)].length, 7, "short: hero, 5 chapters and one image band");
  // Image rhythm: the hero image first, Human + machine with its image early, the stage image later as a band.
  const img = (file) => s.indexOf(`images/opt/${file}`);
  assert.ok(img("music-created-in-the-moment") > 0 && img("music-created-in-the-moment") < at("what"));
  assert.ok(img("human-machine") > at("human") && img("human-machine") < at("moment"));
  assert.ok(img("img-33-live-cover") > at("moment") && img("img-33-live-cover") < at("why"));
  assert.doesNotMatch(s, /is-placeholder/, "no empty image frames on the LIVE page");
  // Dot labels as on the rest of the site: no chapter numbers.
  assert.doesNotMatch(s, /live-kicker"[^>]*><span>/);
  assert.doesNotMatch(s, /<a href="#[a-z]+"><span>/);
  const nav = [...s.matchAll(/<li><a href="#([a-z]+)">/g)].map((m) => m[1]);
  assert.deepEqual(nav, ["what", "human", "moment", "why", "bring"]);
  // Final section: the events and the CTA; nothing invented.
  assert.match(s, /More than<\/span> a moment/);
  assert.match(s, /No dates are announced yet/);
  assert.match(s.slice(at("bring")), /href="booking\.html\?service=other#bookingRequestForm"/);
});

test("audio lab: RAW / MRKLL is the primary control; the material tabs are secondary; the loudness claim is per measured demo", () => {
  for (const page of ["studios.html", "mixing.html"]) {
    const s = read(page);
    const versions = s.indexOf('class="ab-versions"');
    const materials = s.indexOf('class="ab-materials"');
    assert.ok(versions > 0 && versions < materials, `${page}: the version switch comes before the material tabs`);
    assert.match(s, /<button type="button" id="rawBtn" class="ab-version ab-version--raw active" aria-pressed="true">/);
    assert.match(s, /<button type="button" id="mixedBtn" class="ab-version ab-version--mrkll" aria-pressed="false">/);
    assert.match(s, /id="abStatus" role="status"/);
  }
  const js = fs.readFileSync(path.join(ROOT, "js/audio-lab.js"), "utf8");
  // Each demo that claims matched loudness has the measurement written next to it.
  const demos = js.slice(js.indexOf("var DEMOS"), js.indexOf("var HONEST_MATCHED"));
  const claims = (demos.match(/matchedLoudness: true/g) || []).length;
  const measured = (demos.match(/Measured with ffmpeg ebur128: RAW -[\d.]+ LUFS, MRKLL -[\d.]+ LUFS \(0\.\d LU\)/g) || []).length;
  assert.equal(claims, measured, "no 'within 1 LU' without a measurement under 1 LU");
  for (const [, file] of demos.matchAll(/(?:raw|mixed): "(audio\/[^"]+)"/g)) assert.ok(fs.existsSync(path.join(ROOT, file)), `${file} exists`);
  // Africa Song replaces Full track: two comparisons only; the loudness gap is stated, not hidden.
  assert.doesNotMatch(demos, /fulltrack/);
  assert.match(demos, /raw: "audio\/africasongdemonotmix\.mp3",\s*mixed: "audio\/africasongdemomix\.mp3"/);
  assert.match(demos, /matchedLoudness: false,\s*loudnessNote: "Loudness is not matched on this demo: the MRKLL version plays 2\.6 LU louder \(measured\)/);
  for (const page of ["studios.html", "mixing.html"]) {
    const s = read(page);
    assert.deepEqual([...s.matchAll(/class="audio-tab[^"]*" data-demo="([a-z]+)"/g)].map((m) => m[1]), ["africasong", "vocals"], page);
    assert.doesNotMatch(s, /fulltrack|Full track/, `${page}: no Full track left`);
    assert.doesNotMatch(s, /id="abHonest">[^<]*within 1 LU/, `${page}: Africa Song (the default) is not loudness-matched`);
  }
  const css = fs.readFileSync(path.join(ROOT, "css/mrkll.css"), "utf8");
  assert.match(css, /\.ab-player\[data-version="mrkll"\] \.ab-versions::before \{[^}]*background: var\(--red\)/);
});

test("audio files excluded from the deploy are not used by any public page", () => {
  const ignored = read(".vercelignore").split("\n").filter((l) => /^\/audio\//.test(l)).map((l) => l.slice(1));
  assert.deepEqual(ignored, ["audio/fulltrack-raw.mp3", "audio/fulltrack-mixed.mp3"]);
  const scripts = new Set();
  for (const p of PAGES) {
    const s = read(p);
    for (const f of ignored) assert.ok(!s.includes(f), `${p} references ${f}`);
    for (const [, src] of s.matchAll(/<script src="(js\/[^"?]+)/g)) scripts.add(src);
  }
  for (const src of scripts) {
    const js = fs.readFileSync(path.join(ROOT, src), "utf8");
    for (const f of ignored) assert.ok(!js.includes(f), `${src} (loaded by a page) references ${f}`);
  }
  assert.ok(!scripts.has("js/recording.js"), "the legacy player script is not loaded by any page");
  for (const f of ["africasongdemomix.mp3", "africasongdemonotmix.mp3", "vocals-raw.mp3", "vocals-mixed.mp3"]) {
    assert.ok(fs.existsSync(path.join(ROOT, "audio", f)), f);
    assert.ok(!read(".vercelignore").includes(f), `${f} is deployed`);
  }
});

test("records and mixing: the two descriptive cards are static (no hover, no pointer)", () => {
  const css = fs.readFileSync(path.join(ROOT, "css/mrkll.css"), "utf8");
  assert.doesNotMatch(css, /\.compare(?:-col)?(?:\.active)?:hover/, "no hover rule on .compare / .compare-col");
  assert.doesNotMatch(css, /\.compare-col[^{]*\{[^}]*cursor/, "no pointer cursor on the cards");
  for (const page of ["records.html", "mixing.html"]) {
    const s = read(page);
    const block = s.slice(s.indexOf('<div class="compare"'), s.indexOf("</section>", s.indexOf('<div class="compare"')));
    assert.doesNotMatch(block, /<a |<button|tabindex/, `${page}: the cards hold no links or controls`);
  }
});

test("home: the hero is the wide studio photo; the second photo and the LIVE card use real MRKLL images", () => {
  const s = read("index.html");
  const hero = s.slice(s.indexOf('class="hero hero--type hero--home'), s.indexOf("</section>", s.indexOf('class="hero hero--type hero--home')));
  assert.match(hero, /images\/opt\/img-32-home-hero\.(?:jpg|webp)/);
  assert.match(s, /images\/opt\/img-01-home-studio-band\./);
  assert.match(s, /images\/opt\/img-04-home-live\./);
  const m = JSON.parse(read("images/manifest.json"));
  const slots = m.images;
  for (const id of ["IMG-01", "IMG-04", "IMG-32", "IMG-31", "IMG-33"]) assert.equal(slots[id].status, "final", id);
});

test("photos: the received originals are never published; the prepared copies carry no metadata", () => {
  const ignore = read(".vercelignore");
  assert.match(ignore, /^\/public\/images\/incoming\/$/m, "deliveries (with location data and screenshots) are not deployed");
  const manifest = JSON.parse(read("images/manifest.json")).images;
  for (const id of ["IMG-01", "IMG-02", "IMG-08", "IMG-10", "IMG-12", "IMG-13", "IMG-16", "IMG-32", "IMG-37"]) {
    assert.equal(manifest[id].status, "final", id);
    assert.match(manifest[id].note, /Original MRKLL photograph/, `${id}: provenance noted`);
    const file = `images/opt/${manifest[id].file.toLowerCase()}.jpg`;
    const buf = fs.readFileSync(path.join(ROOT, file));
    assert.equal(buf.indexOf(Buffer.from("Exif\0\0")), -1, `${file}: no EXIF (no location)`);
  }
});

test("WhatsApp number: one source in js/whatsapp.js, read by the server", () => {
  const src = read("js/whatsapp.js");
  assert.equal((src.match(/644 136 936/g) || []).length, 1, "the number is written once");
  assert.match(read("api/_lib/payments-gate.js"), /require\("\.\.\/\.\.\/js\/whatsapp\.js"\)/);
  assert.doesNotMatch(read("api/_lib/payments-gate.js"), /644/);
  const { refuseWhenPaymentsOff } = require("../../api/_lib/payments-gate");
  let body = "";
  refuseWhenPaymentsOff({ setHeader() {}, statusCode: 0, end(b) { body = b; } }, () => false);
  assert.match(body, /\+34 644 136 936/);
});

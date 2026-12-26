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
  assert.match(mixing, /href="contact\.html\?service=mixing#contactForm" class="btn btn--secondary">Ask a question</, "mixing questions go to WhatsApp (Contact)");
  assert.match(read("studio-rental.html"), /href="contact\.html\?service=rental#contactForm" class="btn btn--secondary">Ask a question</, "rental questions go to WhatsApp (Contact)");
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
  const contact = read("contact.html");
  for (const v of ["recording", "rental", "mixing", "mastering", "mixmaster", "content", "records", "clothing", "other"]) {
    assert.ok(contact.includes(`<option value="${v}">`), `studio questions on WhatsApp: ${v}`);
  }
  const project = read("js/project-request.js");
  assert.match(project, /"mixing:stems": "mixing-full-stems\.html"/, "old request links go to the product pages");
  assert.match(project, /LEGACY_SERVICE\[service\]\) target = "contact\.html\?service="/, "old studio request links go to the Contact form (WhatsApp)");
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
  const MOTTO = "Where Frequencies Become Reality";
  for (const p of PAGES) {
    const s = read(p);
    assert.ok(s.includes(MOTTO), `${p}: motto`);
    assert.doesNotMatch(s, /Where Sound Becomes Frequencies|Frequencies Becomes Reality|Where the frequencies become/i, `${p}: no obsolete wording`);
    for (const m of s.matchAll(/where frequencies become reality/gi)) assert.equal(m[0], MOTTO, `${p}: exact capitalisation`);
  }
  assert.ok(read("index.html").includes(`"slogan": "${MOTTO}"`) || read("index.html").includes(`"slogan":"${MOTTO}"`), "structured data slogan");
});

test("studio rental: a request form, separate from recording sessions, with no public ID upload and only the approved prices", () => {
  const s = read("studio-rental.html");
  assert.match(s, /<form class="summary-card rental-form" id="rentalForm" method="post"/);
  assert.match(s, /data-wa-request>Continue on WhatsApp<\/button>/);
  assert.doesNotMatch(s, /type="file"/, "no document upload");
  assert.doesNotMatch(s, /checkout\.html/, "rental never starts the session checkout");
  const prices = [...s.matchAll(/€(\d+(?:\.\d{2})?)/g)].map((m) => m[1]);
  assert.ok(prices.length >= 4, "rental prices are published");
  for (const p of prices) assert.ok(["39.89", "74.89", "109.89", "149.89"].includes(p), `studio-rental: unexpected price €${p}`);
  assert.ok(s.includes('data-rates="{&quot;2&quot;:3989,&quot;4&quot;:7489,&quot;6&quot;:10989,&quot;day&quot;:14989}"'), "rates (cents, VAT included) reach the request form");
  assert.match(s, /10:00 – 23:00/, "opening hours to 23:00");
  assert.match(s, /<span class="rate-time">Full day<\/span><span class="rate-price">€149\.89<\/span><span class="rate-note">8 hours<\/span>/, "full day = 8 hours");
  assert.match(s, /One fixed price per rental, VAT included/);
  assert.match(s, /Sent[\s\S]*Reviewed[\s\S]*Confirmed[\s\S]*Declined/, "the request → confirmation states are explained");
  assert.match(s, /A time shown as free is not reserved: we confirm availability personally\./, "free times are not promised");
  assert.ok(s.includes('<script src="js/rental.js" defer></script>') || /<script src="js\/rental\.js"/.test(s), "rental script");
  const config = read("js/site-config.js");
  assert.doesNotMatch(config, /assistedSessionsFrom/, "no public limit on session hours");
  const rental = read("js/rental.js");
  assert.match(rental, /register\(\{ kind: "rental", serviceId: state\.duration, date: when\.date, time: when\.time, people: form\.elements\.people\.value, summary: summary, compose: compose \}\)/,
    "duration, date, time and people; the request written out for WhatsApp");
  // Studio capacity: 1 to 4 people, never more (no "5 or more" choice).
  const people = s.match(/<select id="rt-people" name="people" required>([\s\S]*?)<\/select>/);
  assert.ok(people, "people select");
  assert.deepEqual([...people[1].matchAll(/value="([^"]+)"/g)].map((m) => m[1]), ["1", "2", "3", "4"]);
  assert.match(s, /for up to 4 people/);
  assert.match(rental, /wa\.peopleProblem\(form\.elements\.people\.value\)/, "the form checks the people count before sending");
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
    ["starter", 6489], ["pro", 11989], ["legend", 16989],
    ["2", 3989], ["4", 7489], ["6", 10989], ["day", 14989],
    ["mix-bv", 8989], ["mix-stems", 14389], ["master", 4989], ["mixmaster-bv", 12989], ["mixmaster-stems", 17989],
  ]);
  const FINAL = new Set();
  const BREAKDOWN = new Set(); // net and VAT, shown only as parts of a final price
  const SAVINGS = new Set(); // Mix + Master against the two services apart
  for (const cents of Object.values(PRICE_CENTS)) {
    assert.equal(cents % 100, 89, `${cents}: ends in ,89`);
    FINAL.add((cents / 100).toFixed(2));
    const split = catalog.splitGross(cents, VAT_BPS);
    assert.equal(split.netCents + split.taxCents, cents, "net + VAT = the final price (VAT never added on top)");
    BREAKDOWN.add((split.netCents / 100).toFixed(2));
    BREAKDOWN.add((split.taxCents / 100).toFixed(2));
  }
  // What Mix + Master saves against the mix and the mastering apart (shown
  // as "You save €9.89"): a difference of two final prices, not a price.
  for (const [bundle, single] of [["mixmaster-bv", "mix-bv"], ["mixmaster-stems", "mix-stems"]]) {
    SAVINGS.add(((PRICE_CENTS[single] + PRICE_CENTS.master - PRICE_CENTS[bundle]) / 100).toFixed(2));
  }
  for (const p of PAGES) {
    // The inquiry form's budget ranges (contact.html) are the client's own
    // estimate, not MRKLL prices: checked separately below.
    const s = read(p).replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>/g, "")
      .replace(/<select id="cf-budget" name="budget">[\s\S]*?<\/select>/, "");
    assert.doesNotMatch(s, /\bQuote\b|Price on request|On confirmation/, `${p}: no price placeholder`);
    assert.doesNotMatch(s, /\+ VAT|plus VAT|excl(\.|uding) VAT|VAT[- ]exclusive/i, `${p}: VAT is never added on top`);
    for (const m of s.matchAll(/€\s?(\d+(?:\.\d{2})?)/g)) {
      assert.ok(FINAL.has(m[1]) || BREAKDOWN.has(m[1]) || SAVINGS.has(m[1]), `${p}: unexpected price €${m[1]}`);
      if (SAVINGS.has(m[1]) && !FINAL.has(m[1]) && !BREAKDOWN.has(m[1])) {
        assert.match(s.slice(Math.max(0, m.index - 60), m.index), /\bsave\b/i, `${p}: €${m[1]} is only shown as a saving`);
      } else if (!FINAL.has(m[1])) {
        const around = s.slice(Math.max(0, m.index - 120), m.index + 40);
        assert.match(around, /Net|VAT/, `${p}: €${m[1]} is only shown as part of a price breakdown`);
      }
    }
  }
  const mixing = read("mixing.html");
  for (const [id, prices] of [["mixing-only", ["€89.89", "€143.89"]], ["mix-master", ["€129.89", "€179.89"]], ["mastering-only", ["€49.89"]]]) {
    const block = (mixing.match(new RegExp(`id="${id}"[\\s\\S]*?</article>`)) || [""])[0];
    assert.ok(block, `mixing: ${id} plan`);
    for (const pr of prices) assert.ok(block.includes(pr), `mixing ${id}: ${pr}`);
  }
  assert.match(mixing, /Fixed prices per track, VAT \(21 %\) included/);
  assert.match(mixing, /<p class="plan-tag">Take it all the way\.<\/p>/, "mixing + mastering is an upgrade, not the only offer");
  for (const page of ["mixing-beat-vocals.html", "mixing-full-stems.html"]) {
    assert.ok(mixing.includes(`href="${page}"`), `mixing only can be ordered: ${page}`);
  }
  assert.match(mixing, /id="workflow"/, "the workflow is explained");
  const recording = read("recording.html");
  for (const pr of ["€64.89", "€119.89", "€169.89"]) assert.ok(recording.includes(pr), `recording package ${pr}`);
  assert.equal((recording.match(/<span class="meta"><strong>\d hours<\/strong>VAT included<\/span>/g) || []).length, 3, "recording prices labelled VAT included");
  const studios = read("studios.html");
  for (const pr of ["€39.89", "€74.89", "€109.89", "€149.89", "€64.89", "€119.89", "€169.89", "€89.89", "€143.89", "€49.89"]) assert.ok(studios.includes(pr), `studios: ${pr}`);
  // Product pages: the final price, then its breakdown (VAT included, not added).
  for (const [page, id, total, net, vat] of [
    ["mixing-beat-vocals.html", "mix-bv", "€89.89", "€74.29", "€15.60"], ["mixing-beat-vocals.html", "mixmaster-bv", "€129.89", "€107.35", "€22.54"],
    ["mixing-full-stems.html", "mix-stems", "€143.89", "€118.92", "€24.97"], ["mixing-full-stems.html", "mixmaster-stems", "€179.89", "€148.67", "€31.22"],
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
  assert.doesNotMatch(records, /<form/, "records: no second enquiry form — proposals go to Request a Project");
  assert.match(records, /href="booking\.html\?category=records#projectForm"/, "records → Request a Project, as a Records proposal");
  assert.match(records, /href="booking\.html\?category=producer#projectForm"/, "beatmakers → Request a Project, as a producer collaboration");
  assert.match(records, /href="contact\.html\?service=records#contactForm"/, "questions about the Records services → WhatsApp");
  assert.doesNotMatch(records, /<script src="js\/(whatsapp|inquiry-form)\.js"/);
  const contactPage = read("contact.html");
  assert.doesNotMatch(contactPage, /\/api\/contact|action="/, "contact: nothing sent to our server");
  assert.match(contactPage, /<button type="submit" class="btn btn--primary">Continue on WhatsApp<\/button>/, "contact: sent on WhatsApp");
  assert.match(contactPage, /agree to send these details to MRKLL on WhatsApp/, "contact: the consent says where the details go");
  assert.doesNotMatch(contactPage, /MRKLL stores and uses these details/, "contact: no storage claim");
  assert.doesNotMatch(contactPage, /<option value="live">/, "LIVE proposals are not a WhatsApp service enquiry");
  for (const c of ["records", "live", "venue", "collaboration"]) assert.ok(contactPage.includes(`booking.html?category=${c}#projectForm`), `contact → Request a Project (${c})`);
  for (const topic of ["Songwriting", "Ghostwriting", "Recording", "Mixing", "Mastering", "Artwork", "Distribution", "Release"]) {
    assert.match(records, new RegExp(topic, "i"), `records: ${topic}`);
  }
  assert.doesNotMatch(records, /guarantee(d)? (success|a deal|distribution|streams)|record deal for every/i);
  const contact = read("contact.html");
  assert.match(contact, /<form[^>]*id="contactForm"[^>]*data-inquiry-form data-kind="contact"/);
  const { BUDGETS } = require("../../api/_lib/inquiry");
  const svcSelect = (contact.match(/<select id="cf-service"[\s\S]*?<\/select>/) || [""])[0];
  const svcValues = [...svcSelect.matchAll(/<option value="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(svcValues, ["recording", "rental", "mixing", "mastering", "mixmaster", "content", "records", "clothing", "press", "other"],
    "studio and service questions only (proposals go to Request a Project)");
  const budget = (contact.match(/<select id="cf-budget" name="budget">[\s\S]*?<\/select>/) || [""])[0];
  assert.deepEqual([...budget.matchAll(/<option value="([^"]+)">([^<]+)</g)].map((m) => [m[1], m[2]]), Object.entries(BUDGETS),
    "budget ranges = the server list (the client's estimate, not prices)");
  const clothing = read("clothing.html");
  assert.doesNotMatch(clothing, /€|add to cart|buy now|in stock|shipping/i, "clothing: nothing for sale yet");
  assert.match(clothing, /not on sale yet/i);
  const manifest = JSON.parse(read("images/manifest.json"));
  for (let n = 23; n <= 31; n++) assert.ok(manifest.images[`IMG-${n}`], `manifest IMG-${n}`);
  // Only the real first-drop images (main visual, Bandana, Sweatshirt): no
  // placeholders, sample pieces or campaign frames that were never supplied.
  assert.doesNotMatch(clothing, /is-placeholder|data-img="IMG-(20|2[3-4]|2[7-9]|30)"|Piece 0\d|Details at launch/, "clothing: no placeholders or sample products");
  for (const id of ["IMG-19", "IMG-25", "IMG-26"]) {
    assert.equal(manifest.images[id].status, "final", id);
    assert.ok(clothing.includes(`data-img="${id}"`), `clothing shows ${id}`);
  }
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
  // Another date, a full day or a custom session: asked on WhatsApp.
  const checkout = read("checkout.html");
  assert.match(checkout, /id="requestSessionLink" href="contact\.html\?service=recording#contactForm"/, "without JavaScript: the Contact form");
  assert.match(checkout, /A request is not a booking until we confirm it/);
  assert.ok(read("recording.html").includes('href="contact.html?service=recording#contactForm"'), "recording → request a session on WhatsApp");
  assert.match(read("js/booking.js"), /return "contact\.html\?service=recording&package=" \+ encodeURIComponent\(state\.packageId\) \+ "#contactForm";/, "the chosen package goes with the request");
});

test("WhatsApp: the request pages send on WhatsApp (one \u201cContinue on WhatsApp\u201d button), no floating button, no WhatsApp link in the pages", () => {
  const wa = require("../../js/whatsapp.js");
  assert.equal(wa.NUMBER, "34644624313");
  assert.equal(wa.WHATSAPP_LABEL, "Continue on WhatsApp");
  assert.doesNotMatch(read("js/site-config.js"), /whatsappNumber/, "no site-wide WhatsApp setting");
  assert.doesNotMatch(read("js/main.js"), /data-whatsapp|wa\.me/, "main.js shows no WhatsApp button");
  assert.doesNotMatch(read("scripts/site/build.js"), /whatsapp-float|wa\.me\/"|data-whatsapp/, "the page template has no WhatsApp button");
  assert.doesNotMatch(read("css/mrkll.css"), /whatsapp-float/, "no floating-button style left");
  const WHATSAPP_FORMS = new Set(["checkout.html", "studio-rental.html", "order.html", "contact.html"]);
  for (const p of PAGES) {
    const s = read(p);
    assert.doesNotMatch(s, /whatsapp-float|data-whatsapp(?![-\w])|data-whatsapp-row/, `${p}: no floating or header/footer WhatsApp button`);
    // The staff agenda (noindex, sign-in only) shares a confirmed order's
    // link with a customer; it is not a public page.
    if (p === "studio-admin.html") continue;
    // Clothing reserves through WhatsApp by design: exactly its two
    // product reservation links (checked in the Clothing test), nothing else.
    const page = p === "clothing.html"
      ? s.replace(/<a href="https:\/\/wa\.me\/34644624313\?text=Hello%20MRKLL%2C%20I%20would%20like%20to%20express%20my%20interest%20in%20reserving[^"]*"[^>]*data-reserve="[^"]+">Reserve via WhatsApp<\/a>/g, "")
      : s;
    assert.doesNotMatch(page, /wa\.me|whatsapp:\/\/|api\.whatsapp\.com/i, `${p}: no WhatsApp link in the page itself`);
    assert.doesNotMatch(page, /<a\b[^>]*>[^<]*whatsapp[^<]*<\/a>/i, `${p}: no link labelled WhatsApp`);
    const buttons = [...s.matchAll(/<button\b[^>]*>[^<]*whatsapp[^<]*<\/button>/gi)].map((m) => m[0]);
    if (WHATSAPP_FORMS.has(p)) {
      assert.equal(buttons.length, 1, `${p}: one WhatsApp button`);
      assert.match(buttons[0], /type="submit"[^>]*>Continue on WhatsApp<\/button>/, `${p}: the form's own submit button`);
    } else {
      assert.deepEqual(buttons, [], `${p}: no button labelled WhatsApp`);
    }
    assert.doesNotMatch(s, /data-whatsapp-preview|btn--whatsapp/, `${p}: no other WhatsApp element`);
  }
  // The contact page keeps the number as ordinary contact information.
  assert.match(read("contact.html"), /<dt>WhatsApp Business<\/dt><dd>\+34 644 624 313<\/dd>/);
  // The WhatsApp module has no e-mail or server step left.
  assert.doesNotMatch(read("js/whatsapp.js"), /createRequestFlow|showNotSent|\/api\/contact|fetch\(/, "no e-mail or server request in js/whatsapp.js");
});

test("submission channels: WhatsApp for Recording, Rental, Mix & Master, Contact, Records and LIVE; e-mail only for the Project Request — none in an online payment", () => {
  const wa = require("../../js/whatsapp.js");
  assert.equal(wa.BASE_URL, "https://wa.me/34644624313");
  const WHATSAPP = {
    "checkout.html": "js/booking.js",
    "studio-rental.html": "js/rental.js",
    "order.html": "js/order.js",
  };
  for (const [page, script] of Object.entries(WHATSAPP)) {
    const html = read(page);
    assert.match(html, /<button type="submit"[^>]*data-wa-request[^>]*>Continue on WhatsApp<\/button>/, `${page}: one step — continue on WhatsApp`);
    assert.doesNotMatch(html, /e-mailed|by e-mail and you receive|confirmation with a summary|Send Request|Register Request/i, `${page}: no e-mail step, no old wording`);
    assert.match(html, /nothing is sent until you press Send there/, `${page}: says the customer sends it on WhatsApp`);
    assert.ok(html.indexOf('src="js/whatsapp.js"') >= 0 && html.indexOf('src="js/whatsapp.js"') < html.indexOf(`src="${script}"`), `${page}: whatsapp.js loads first`);
    assert.match(html, /<div[^>]*class="form-status"[^>]*role="status"/, `${page}: room for the summary`);
    assert.doesNotMatch(html, /<form[^>]*action="https?:/, `${page}: the form is never sent to another site`);
    const js = read(script);
    assert.match(js, /MRKLLWhatsApp/, `${script}: uses js/whatsapp.js`);
    assert.match(js, /wa\.createWhatsAppFlow\(\{[^}]*form: /, `${script}: the WhatsApp flow; a change withdraws the summary`);
    assert.doesNotMatch(js, /createRequestFlow|\/api\/contact|fetch\([^)]*contact/, `${script}: no server request, no e-mail`);
    assert.match(js, /summary: summary, compose: compose/, `${script}: the summary is shown, the message is composed`);
    assert.match(js, /wa\.letter\(\{/, `${script}: a message written in plain sentences`);
    assert.doesNotMatch(js, /reference: ref|PENDING_REF|wa\.message\(/, `${script}: no internal reference in the message`);
    assert.doesNotMatch(js, /bindPreview|create-checkout-session|mix-orders\?op=create|window\.location\.assign|createSender/, `${script}: no payment, no redirect`);
  }
  const inquiry = read("js/inquiry-form.js");
  assert.match(inquiry, /wa\.createWhatsAppFlow\(/, "Contact: the WhatsApp flow");
  assert.doesNotMatch(inquiry, /fetch\(|\/api\/|XMLHttpRequest|sendBeacon/, "Contact: nothing sent to our server");
  // Request a Project: the one proposal form, an e-mail prepared in the
  // visitor's own e-mail app — never sent by the website.
  const booking = read("booking.html");
  assert.match(booking, /<form[^>]*id="projectForm" data-project-form data-mail-to="contact@mrkll\.com" data-mail-cc=""/, "booking.html: the configured recipient");
  assert.match(booking, /<button type="submit" class="btn btn--primary">Prepare my email<\/button>/);
  assert.match(booking, /nothing is sent until you press Send there/);
  assert.doesNotMatch(booking, /src="js\/whatsapp\.js"|data-wa-request|Send Request/);
  const project = read("js/project-request.js");
  assert.match(project, /mailto:/);
  assert.doesNotMatch(project, /fetch\(|XMLHttpRequest|sendBeacon|\/api\//, "Request a Project: nothing sent to our server");
  const PUBLIC_SCRIPTS = ["js/booking.js", "js/rental.js", "js/order.js", "js/inquiry-form.js", "js/project-request.js", "js/whatsapp.js", "js/main.js", "js/recording.js", "js/booking-core.js"];
  const callers = PUBLIC_SCRIPTS.filter((f) => /createRequestFlow\(|\/api\/contact|\bbrevo\b/i.test(read(f)));
  assert.deepEqual(callers, [], "no public script reaches an e-mail endpoint");
  for (const f of ["js/request-form.js", "js/booking-form.js"]) assert.ok(!fs.existsSync(path.join(ROOT, f)), `${f} is gone`);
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
  assert.deepEqual(names, ["Audient iD44 MKI", "RØDE NT1-A", "Yamaha HS7", "PreSonus Temblor T10", "Sennheiser HD 650", "Beyerdynamic DT 150", "M-Audio Keystation 61"]);
  assert.match(s, /<dt>Woofer<\/dt><dd>10"[^<]*<\/dd>[\s\S]*<dt>Frequency range<\/dt><dd>20 – 200 Hz<\/dd>[\s\S]*<dt>Power<\/dt><dd>170 W RMS · 250 W peak<\/dd>/, "Temblor T10 specs as given");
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
  assert.ok(img("img-38-live-together") > at("moment") && img("img-38-live-together") < at("why"), "second image: PDF page 9, before the closing sections");
  assert.equal(img("img-33-live-cover"), -1, "the cover image (not approved) is gone");
  assert.doesNotMatch(s, /Every element has a purpose/);
  assert.doesNotMatch(s, /is-placeholder/, "no empty image frames on the LIVE page");
  // Dot labels as on the rest of the site: no chapter numbers.
  assert.doesNotMatch(s, /live-kicker"[^>]*><span>/);
  assert.doesNotMatch(s, /<a href="#[a-z]+"><span>/);
  const nav = [...s.matchAll(/<li><a href="#([a-z]+)">/g)].map((m) => m[1]);
  assert.deepEqual(nav, ["what", "human", "moment", "why", "bring"]);
  // Final section: the events and the CTA; nothing invented.
  assert.match(s, /More than<\/span> a moment/);
  assert.match(s, /No dates are announced yet/);
  assert.match(s.slice(at("bring")), /href="booking\.html\?category=live#projectForm"/, "LIVE proposals go to Request a Project");
  assert.match(s.slice(at("bring")), /href="booking\.html\?category=venue#projectForm"/, "venue enquiries go to Request a Project");
});

test("audio lab: RAW / MRKLL is the primary control; Full Track and Vocals are secondary; descriptions, no loudness claims", () => {
  for (const page of ["studios.html", "mixing.html"]) {
    const s = read(page);
    const versions = s.indexOf('class="ab-versions"');
    const materials = s.indexOf('class="ab-materials"');
    assert.ok(versions > 0 && versions < materials, `${page}: the version switch comes before the material tabs`);
    assert.match(s, /<button type="button" id="rawBtn" class="ab-version ab-version--raw active" aria-pressed="true">/);
    assert.match(s, /<button type="button" id="mixedBtn" class="ab-version ab-version--mrkll" aria-pressed="false">/);
    assert.match(s, /id="abStatus" role="status"/);
    assert.deepEqual([...s.matchAll(/class="audio-tab[^"]*" data-demo="([a-z]+)"[^>]*>([^<]+)</g)].map((m) => [m[1], m[2]]), [["fulltrack", "Full Track"], ["vocals", "Vocals"]], page);
    const player = s.slice(s.indexOf('<div class="ab"'), s.indexOf("</section>", s.indexOf('<div class="ab"')));
    assert.doesNotMatch(player, /Africa Song|\bLU\b|loudness/i, `${page}: no demo name, no loudness claim`);
    assert.match(player, /<audio id="audioRaw" preload="metadata" loop><source src="audio\/africasongdemonotmix\.mp3"/);
    assert.match(player, /<audio id="audioMixed" preload="metadata" loop><source src="audio\/africasongdemomix\.mp3"/);
    assert.match(player, /id="abDesc">The MRKLL version is the full track mixed and mastered\./);
  }
  const js = fs.readFileSync(path.join(ROOT, "js/audio-lab.js"), "utf8");
  const demos = js.slice(js.indexOf("var DEMOS"), js.indexOf("var activeTab"));
  assert.deepEqual([...demos.matchAll(/^ {4}([a-z]+): \{/gm)].map((m) => m[1]), ["fulltrack", "vocals"]);
  assert.doesNotMatch(js, /\bLU\b|matchedLoudness|loudnessNote/, "no loudness claims left in the player");
  assert.doesNotMatch(demos, /audio\/fulltrack-/, "the old Full track files are not used");
  assert.match(demos, /raw: "audio\/africasongdemonotmix\.mp3",\s*mixed: "audio\/africasongdemomix\.mp3",\s*mixedOffset: -0\.01,/);
  assert.match(demos, /raw: "audio\/vocals-raw-20s\.mp3",\s*mixed: "audio\/vocals-mixed-20s\.mp3",\s*mixedOffset: 0\.06,/);
  assert.doesNotMatch(demos, /audio\/vocals-(raw|mixed)\.mp3/, "the full-length Vocals files are kept but no longer played");
  for (const [, file] of demos.matchAll(/(?:raw|mixed): "(audio\/[^"]+)"/g)) assert.ok(fs.existsSync(path.join(ROOT, file)), `${file} exists`);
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
  for (const f of ["africasongdemomix.mp3", "africasongdemonotmix.mp3", "vocals-raw-20s.mp3", "vocals-mixed-20s.mp3", "vocals-raw.mp3", "vocals-mixed.mp3"]) {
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
  // The Home LIVE card uses the LIVE page's main image.
  const card = s.slice(s.indexOf('data-img="IMG-04"'), s.indexOf("</figure>", s.indexOf('data-img="IMG-04"')));
  const liveHero = read("live.html").match(/<section class="hero live-hero">[\s\S]*?<img src="([^"]+)"/)[1];
  assert.ok(card.includes(liveHero), `Home LIVE card shows ${liveHero}`);
  assert.match(hero.slice(0, hero.indexOf("<h1")), /<p class="eyebrow" data-reveal>Barcelona<\/p>/, "hero eyebrow: Barcelona only");
  const m = JSON.parse(read("images/manifest.json"));
  const slots = m.images;
  for (const id of ["IMG-01", "IMG-32", "IMG-31", "IMG-38"]) assert.equal(slots[id].status, "final", id);
});

test("photos: the received originals are never published; the prepared copies carry no metadata", () => {
  const ignore = read(".vercelignore");
  assert.match(ignore, /^\/public\/images\/incoming\/$/m, "deliveries (with location data and screenshots) are not deployed");
  const manifest = JSON.parse(read("images/manifest.json")).images;
  for (const id of ["IMG-01", "IMG-02", "IMG-10", "IMG-12", "IMG-13", "IMG-16", "IMG-32", "IMG-37", "IMG-39", "IMG-19", "IMG-25", "IMG-26"]) {
    assert.equal(manifest[id].status, "final", id);
    assert.match(manifest[id].note, /Original MRKLL photograph|Supplied by MRKLL/, `${id}: provenance noted`);
    const file = `images/opt/${manifest[id].file.toLowerCase()}.jpg`;
    const buf = fs.readFileSync(path.join(ROOT, file));
    assert.equal(buf.indexOf(Buffer.from("Exif\0\0")), -1, `${file}: no EXIF (no location)`);
  }
});

test("WhatsApp number: one source in js/whatsapp.js, read by the server", () => {
  const src = read("js/whatsapp.js");
  assert.equal((src.match(/644 624 313/g) || []).length, 1, "the number is written once");
  assert.match(read("api/_lib/payments-gate.js"), /require\("\.\.\/\.\.\/js\/whatsapp\.js"\)/);
  assert.doesNotMatch(read("api/_lib/payments-gate.js"), /644/);
  const { refuseWhenPaymentsOff } = require("../../api/_lib/payments-gate");
  let body = "";
  refuseWhenPaymentsOff({ setHeader() {}, statusCode: 0, end(b) { body = b; } }, () => false);
  assert.match(body, /\+34 644 624 313/);
});

// ---- Master refinement: Records, Producer Network, Clothing, Studios, Mixing/Mastering ----

test("Records: the nine topics are an accordion (details/summary), the first one open", () => {
  const s = read("records.html");
  const list = (s.match(/<ol class="topics"[^>]*>([\s\S]*?)<\/ol>/) || [])[1];
  assert.ok(list, "topics list present");
  const items = [...list.matchAll(/<details class="topic"( open)?>\s*<summary>/g)];
  assert.equal(items.length, 9, "nine topics");
  assert.equal(items.filter((m) => m[1]).length, 1, "only one open by default");
  assert.ok(items[0][1], "the first topic is open");
  assert.equal([...list.matchAll(/class="topic-index">(\d\d)</g)].map((m) => m[1]).join(","), "01,02,03,04,05,06,07,08,09");
});

test("Records: artists, Serious Work (text only), Are you a beatmaker?, the way to Request a Project, then the final CTA", () => {
  const s = read("records.html");
  const order = ['id="artists"', 'aria-labelledby="honest-title"', 'id="producers"', 'id="submit"', 'class="cta-band"'].map((m) => s.indexOf(m));
  assert.ok(order.every((i) => i > 0), `all five sections present: ${order}`);
  assert.deepEqual([...order].sort((a, b) => a - b), order, "in the agreed order");
  const section = (re) => (s.match(re) || [])[0] || "";
  const artists = section(/<section[^>]*id="artists"[\s\S]*?<\/section>/);
  assert.match(artists, /Your sound\. Your identity\. <span class="accent">Your space\.<\/span>/);
  assert.match(artists, /data-img="IMG-40"[\s\S]*?<img src="images\/opt\/img-40-records-artist\.jpg"/);
  assert.match(artists, /rappers, singers/i);
  assert.ok(!/microphone/i.test(JSON.parse(read("images/manifest.json")).images["IMG-40"].alt), "no microphone is visible in the photo");
  const honest = section(/<section[^>]*aria-labelledby="honest-title"[\s\S]*?<\/section>/);
  assert.match(honest, /Serious work\. <span class="accent">No empty promises\.<\/span>/);
  assert.match(honest, /We don't promise record deals, streaming numbers or overnight success\./);
  assert.ok(!/<figure|<img|<picture|background-image|data-img=/.test(honest), "Serious Work is text only");
  const producers = section(/<section[^>]*id="producers"[\s\S]*?<\/section>/);
  assert.match(producers, /Are you a <span class="accent">beatmaker\?<\/span>/);
  assert.ok(!/Create with/.test(s), "the old title is gone");
  assert.match(producers, /data-img="IMG-39"/);
  assert.match(producers, /samples and drum kits/);
  assert.match(producers, /does not create a contract, a signing, a placement or a commitment/);
  assert.ok(!/<form/.test(producers), "no second form");
  assert.ok(!/\b(we will sign|guaranteed|contract offer|placement guaranteed|record deal for)\b/i.test(producers), "no promises");
  // No form on the page: artists and producers use Request a Project.
  assert.equal([...s.matchAll(/<form\b/g)].length, 0, "no second enquiry form on the site");
  const sub = section(/<section[^>]*id="submit"[\s\S]*?<\/section>/);
  assert.match(sub, /Introduce yourself\./);
  assert.match(sub, /href="booking\.html\?category=records#projectForm"[^>]*>Submit your project</);
  assert.match(sub, /href="booking\.html\?category=producer#projectForm"/);
  assert.match(producers, /href="booking\.html\?category=producer#projectForm"/);
  assert.ok(!/type="file"/.test(s), "no file upload");
  // The final section is unchanged and still leads to the form.
  const cta = section(/<section class="cta-band">[\s\S]*?<\/section>/);
  assert.match(cta, /Records sits alongside MRKLL Studios/);
  assert.match(cta, /<a href="#submit" class="btn btn--primary">Submit your project<\/a>/);
  const { SERVICES } = require("../../api/contact");
  assert.equal(SERVICES.records, "Records — Artist Submission");
  assert.equal(SERVICES.producer, "Records — Producer Network");
});

test("Clothing: first drop, reservation on WhatsApp only — product, image link, not a purchase or order; no payment, no form", () => {
  const s = read("clothing.html");
  const wa = require("../../js/whatsapp.js");
  assert.match(s, /MRKLL Bandana/);
  assert.match(s, /MRKLL Sweatshirt/);
  assert.ok(!/<form\b/.test(s), "no e-mail reservation form: WhatsApp only");
  assert.ok(!/\bfree\b/i.test(s), "the reservation is not described as free");
  assert.ok(!/non-binding/i.test(s), "no 'non-binding'");
  assert.match(s, /Not an apparel purchase or order\./);
  assert.ok(!/stripe|checkout\.html|order\.html|add to cart|buy now|in stock|limited stock|only \d+ left|deposit (is|of)|pay now/i.test(s), "no payment or scarcity claims");
  const links = [...s.matchAll(/<a href="(https:\/\/wa\.me\/[^"]+)"([^>]*)>([^<]*)<\/a>/g)];
  assert.equal(links.length, 2, "one reservation link per product");
  const manifest = JSON.parse(read("images/manifest.json")).images;
  for (const [i, [product, id]] of [["MRKLL Bandana", "IMG-25"], ["MRKLL Sweatshirt", "IMG-26"]].entries()) {
    const [, href, attrs, label] = links[i];
    assert.equal(label, "Reserve via WhatsApp");
    assert.match(attrs, new RegExp(`data-reserve="${product}"`));
    assert.match(attrs, /target="_blank" rel="noopener noreferrer"/);
    const url = new URL(href.replace(/&amp;/g, "&"));
    assert.equal(url.origin + url.pathname, wa.BASE_URL, "the official number from js/whatsapp.js");
    const text = url.searchParams.get("text");
    const image = `https://mrkll.com/images/opt/${manifest[id].file.toLowerCase()}.jpg`;
    assert.equal(text, wa.clothingReservation({ product, imageUrl: image }));
    assert.match(text, new RegExp(`^Hello MRKLL, I would like to express my interest in reserving the ${product}\\.`));
    assert.match(text, /I understand this is a reservation request and not a purchase or confirmed order\. Please let me know the next steps\./);
    assert.ok(text.includes(`Product image: ${image}`), "the product's own image");
    assert.ok(fs.existsSync(path.join(ROOT, `images/opt/${manifest[id].file.toLowerCase()}.jpg`)), `${id} image exists`);
    assert.ok(!/size/i.test(text), "no size while sizes are not confirmed");
    assert.ok(!/€|pay|deposit|order confirmed/i.test(text.replace(/not a purchase or confirmed order/, "")), "nothing about payment");
  }
});

test("Studios equipment: complete manufacturer figures, the iD44 as a first-generation unit, no MKII-only values", () => {
  const s = read("studios.html");
  const item = (name) => (s.match(new RegExp(`<span class="gear-name">${name}</span>[\\s\\S]*?</details>`)) || [])[0] || "";
  const id44 = item("Audient iD44 MKI");
  for (const w of [/first generation \(MKI\)/, /20 in \/ 24 out/, /4 × Audient Console mic preamps: discrete Class-A/, /up to 60 dB of gain/,
    /48 V phantom power · −10 dB pad · high-pass filter/, /2 × JFET Class-A DI/, /2 × fully balanced insert points/, /24-bit \/ 96 kHz · A-D converters by AKM, D-A by Cirrus Logic/,
    /2 independent stereo headphone outputs/, /up to 4 cue mixes/, /2 optical inputs and outputs \(ADAT or S\/PDIF\): up to 16 extra channels · word clock output/,
    /USB-C \(USB 2\.0\); class compliant on macOS, Audient driver on Windows/, /external 12 V power supply/]) assert.match(id44, w);
  assert.doesNotMatch(id44, /32-bit|126\.5|122 ?dB|ScrollControl|loopback|loop-back|\b126 ?dB/i, "nothing published only for the MKII");
  assert.match(item("RØDE NT1-A"), /20 Hz – 20 kHz[\s\S]*5 dBA[\s\S]*137 dB SPL/);
  assert.match(item("Yamaha HS7"), /<dt>Frequency response<\/dt><dd>43 Hz – 30 kHz \(−10 dB\) · 55 Hz – 24 kHz \(−3 dB\)<\/dd>/);
  assert.match(item("Yamaha HS7"), /crossover at 2 kHz[\s\S]*60 W LF \+ 35 W HF[\s\S]*ROOM CONTROL 0 \/ −2 \/ −4 dB below 500 Hz · HIGH TRIM ±2 dB/);
  assert.match(item("PreSonus Temblor T10"), /<dt>Frequency range<\/dt><dd>20 – 200 Hz<\/dd>[\s\S]*113 dB \(at 1 m\)[\s\S]*Variable low-pass 50 – 130 Hz/);
  assert.match(item("Sennheiser HD 650"), /10 Hz – 41 kHz[\s\S]*103 dB/);
  assert.match(item("Beyerdynamic DT 150"), /5 Hz – 30 kHz[\s\S]*97 dB/);
  // Every item explains its use in a sentence; the approved "In the session" values stay.
  assert.equal((s.match(/<p class="gear-desc">/g) || []).length, 7);
  for (const v of ["Recording and playback", "Vocals and recording", "Main monitoring", "Mixing and monitoring"]) assert.ok(s.includes(`<dt>In the session</dt><dd>${v}</dd>`), v);
  assert.match(read("css/mrkll.css"), /\.gear-desc \{/);
});

test("Studios: equipment specs, USB-C section and content creation request", () => {
  const s = read("studios.html");
  for (const spec of ["Audient iD44", "20 in / 24 out", "NT1-A", "137 dB SPL", "HS7", "43 Hz", "T10", "170 W RMS", "HD 650", "300 Ω", "DT 150", "250 Ω", "Keystation 61"]) {
    assert.ok(s.includes(spec), `equipment: ${spec}`);
  }
  const usb = (s.match(/<section[^>]*id="usb-c"[\s\S]*?<\/section>/) || [])[0];
  assert.ok(usb, "usb-c section");
  assert.match(usb, /USB-C ready\. One cable\. <span class="accent">Your session\.<\/span>/);
  assert.ok(!/every (computer|laptop)|any (computer|laptop)|universal/i.test(usb.replace(/not every/gi, "")), "no universal compatibility claim");
  const content = (s.match(/<section[^>]*id="content"[\s\S]*?<\/section>/) || [])[0];
  assert.ok(content, "content creation section");
  assert.match(content, /Create your music\. <span class="accent">Capture the process\.<\/span>/);
  assert.match(content, /availability/i);
  assert.match(content, /confirmed separately/i);
  assert.ok(content.includes('href="contact.html?service=content#contactForm"'), "content creation is asked on WhatsApp (Contact form)");
  const goodToKnow = (usb.match(/<li><h3>GOOD TO KNOW<\/h3><p>([^<]*)<\/p><\/li>/) || [])[1];
  assert.equal(goodToKnow, "Simply connect your laptop using our USB-C cable. The connection provides everything you need to work and keeps your laptop charging throughout the session.", "the approved USB-C copy, exactly");
  assert.doesNotMatch(s, /bring your laptop charger|own power supply, so bring/i, "no separate charger asked for");
  assert.ok(!/€/.test(content), "no fixed price for content creation");
  assert.ok(read("contact.html").includes('<option value="content">'), "the Contact form keeps the content service");
});

test("Recording: the engineer section is present", () => {
  const s = read("recording.html");
  const sec = (s.match(/<section[^>]*id="engineer"[\s\S]*?<\/section>/) || [])[0];
  assert.ok(sec);
  assert.match(sec, /Your session\. <span class="accent">Professionally guided\.<\/span>/);
});

test("Mixing and Mastering are distinct pages, each with its combined offer, VAT included", () => {
  const mix = read("mixing.html");
  const master = read("mastering.html");
  assert.match(mix, /<title>Mixing \| MRKLL Studios<\/title>/);
  for (const topic of ["Balance", "Vocal treatment", "EQ", "Dynamics", "Spatial positioning", "Effects", "Separation", "Cohesion"]) {
    assert.ok(mix.includes(`<h3>${topic}</h3>`), `mixing explains ${topic}`);
  }
  assert.match(mix, /Take it all the way\./);
  assert.ok(!/VAT not included/i.test(mix), "never 'VAT not included'");
  for (const topic of ["Tonal balance", "Loudness", "Dynamics", "Translation", "Final refinement", "Delivery"]) {
    assert.ok(master.includes(`<h3>${topic}</h3>`), `mastering explains ${topic}`);
  }
  const limits = (master.match(/<section[^>]*id="limits"[\s\S]*?<\/section>/) || [])[0];
  assert.ok(limits, "limits of mastering explained");
  const combo = (master.match(/<section[^>]*id="mix-and-master"[\s\S]*?<\/section>/) || [])[0];
  assert.match(combo, /From the mix to the <span class="accent">final master\.<\/span>/);
  for (const p of ["€129.89", "€179.89"]) assert.ok(combo.includes(p), p);
  // Mix + Master always costs less than the mix and the mastering apart, and says so.
  const MIX = require("../../api/_lib/catalog").MIX;
  for (const [bundle, single, page] of [["mixmaster-bv", "mix-bv", "mixing-beat-vocals.html"], ["mixmaster-stems", "mix-stems", "mixing-full-stems.html"]]) {
    const saving = MIX[single].grossCents + MIX.master.grossCents - MIX[bundle].grossCents;
    assert.ok(saving > 0, `${bundle} costs less than ${single} + master`);
    const text = `You save €${(saving / 100).toFixed(2)}`;
    assert.ok(read(page).includes(`<strong>${text}</strong>`), `${page}: ${text}`);
  }
  for (const page of ["mixing.html", "mastering.html"]) assert.match(read(page), /you save €9\.89 \(beat \+ vocals\) or €13\.89 \(full stems\) per track/, page);
  for (const href of ["mixing-beat-vocals.html#buy", "mixing-full-stems.html#buy"]) assert.ok(combo.includes(`href="${href}"`), href);
});

test("supplied images: Home Clothing card = Clothing main visual, studioback in The Room, producer photo in Producer Network", () => {
  const src = (html, id) => ((html.match(new RegExp(`data-img="${id}"[\\s\\S]*?<img src="([^"]+)"`)) || [])[1]);
  const home = read("index.html");
  const clothing = read("clothing.html");
  assert.equal(src(home, "IMG-05"), src(clothing, "IMG-19"), "Home 04 Clothing uses the Clothing main visual");
  assert.equal(src(clothing, "IMG-19"), "images/opt/img-19-clothing-hero.jpg");
  assert.match(clothing, /<div class="hero-media"><figure[^>]*data-img="IMG-19"[\s\S]*?Wear the<br><span class="accent">message\.<\/span>/, "main visual behind the hero title");
  assert.match(clothing, /class="[^"]*media--contain[^"]*" data-img="IMG-25"[\s\S]*MRKLL Bandana/);
  assert.match(clothing, /class="[^"]*media--contain[^"]*" data-img="IMG-26"[\s\S]*MRKLL Sweatshirt/);
  assert.equal(src(read("studios.html"), "IMG-37"), "images/opt/img-37-studios-room-back.jpg", "The Room uses studioback");
  const producers = (read("records.html").match(/<section[^>]*id="producers"[\s\S]*?<\/section>/) || [])[0];
  assert.equal(src(producers, "IMG-39"), "images/opt/img-39-records-producer.jpg");
  assert.equal(src(home, "IMG-32"), "images/opt/img-32-home-hero.jpg", "the homepage hero image is unchanged");
});

test("Recording hero reuses recording-room (artist on the right); Serious Work text only, Mixing image unchanged; order summary says VAT is included", () => {
  const rec = read("recording.html");
  const hero = (rec.match(/<div class="hero-media">([\s\S]*?)<\/figure><\/div>/) || [])[1] || "";
  assert.match(hero, /data-img="IMG-11" style="--pos:50% 35%;--pos-m:86% 40%"/, "favours the artist on the right on mobile");
  assert.match(hero, /<img src="images\/opt\/recording-room\.jpg"/);
  assert.ok(!/images\/opt\/recording-room-?\d|recording-room-copy/.test(rec), "no duplicate asset");
  assert.ok(!read("records.html").includes('data-img="IMG-31"'), "Serious Work is text only now (IMG-31 kept in the manifest)");
  assert.match(read("mixing.html"), /data-img="IMG-13"[\s\S]*?<img src="images\/opt\/img-13-mixing-hero\.jpg"/);
  const order = read("order.html");
  assert.match(order, /<span>Net amount<\/span><strong id="sumNet">/);
  assert.match(order, /<span>VAT \(21 %, included\)<\/span><strong id="sumVat">/);
  assert.match(order, /<span>Total, VAT included<\/span><strong id="sumTotal">/);
  for (const p of PAGES) assert.doesNotMatch(read(p), /Price per track<\/span><strong id="sumNet"|review the order with VAT and/, `${p}: no wording that suggests VAT on top`);
  const studios = read("studios.html");
  const content = (studios.match(/<section[^>]*id="content"[\s\S]*?<\/section>/) || [])[0];
  for (const w of [/professional photographers and videographers/, /documentation of your recording session/, /behind-the-scenes/, /social media/]) assert.match(content, w);
});

test("Mastering image: the Mastering hero and the Studios Mastering card share one supplied file; not used for Mixing", () => {
  const src = (html, id) => ((html.match(new RegExp(`data-img="${id}"[\\s\\S]*?<img src="([^"]+)"`)) || [])[1]);
  assert.equal(src(read("mastering.html"), "IMG-14"), "images/opt/img-14-mastering-hero.jpg");
  assert.equal(src(read("studios.html"), "IMG-09"), "images/opt/img-14-mastering-hero.jpg", "same file, no duplicate");
  for (const p of ["mixing.html", "mixing-beat-vocals.html", "mixing-full-stems.html", "recording.html", "index.html"]) {
    assert.ok(!read(p).includes("img-14-mastering-hero"), `${p}: the mastering image stays on Mastering`);
  }
});

test("Studios service cards: the Mixing card shows the Mixing main image; the other three cards are unchanged", () => {
  const src = (html, id) => ((html.match(new RegExp(`data-img="${id}"[\\s\\S]*?<img src="([^"]+)"`)) || [])[1]);
  const studios = read("studios.html");
  const hero = src(read("mixing.html"), "IMG-13");
  assert.equal(hero, "images/opt/img-13-mixing-hero.jpg", "the Mixing page hero is unchanged");
  assert.equal(src(studios, "IMG-08"), hero, "Mixing card = the Mixing page image (same file, no copy)");
  assert.ok(!studios.includes("img-08-studios-mixing"), "the previous card photo is no longer used");
  assert.match(studios, /data-img="IMG-08"[^>]*style="--pos:50% 45%;--pos-m:50% 45%"/, "framed like the Mixing hero (head and screen in view)");
  assert.equal(src(studios, "IMG-09"), "images/opt/img-14-mastering-hero.jpg", "Mastering card keeps mastering(1).webp");
  assert.equal(src(studios, "IMG-07"), "images/opt/recording.jpg", "Recording card unchanged");
  const manifest = JSON.parse(read("images/manifest.json")).images;
  assert.equal(manifest["IMG-13"].status, "final");
  assert.match(manifest["IMG-13"].note, /Original MRKLL photograph/);
});

test("Recording prices confirmed by MRKLL: €64.89 / €119.89 / €169.89 everywhere, the old Pro and Legend prices nowhere", () => {
  const catalog = require("../../api/_lib/catalog");
  assert.deepEqual(Object.fromEntries(Object.entries(catalog.RECORDING).map(([id, p]) => [id, [p.minutes, p.grossCents]])),
    { starter: [120, 6489], pro: [240, 11989], legend: [360, 16989] });
  const html = fs.readdirSync(ROOT).filter((f) => f.endsWith(".html"));
  // €129.89 (the old Pro price) is now also Mix + Master — Beat + Vocals:
  // it is refused only next to a Recording package; €189.89 everywhere.
  const OLD_REC = /(Pro|Legend|Recording|4 hours|6 hours)[^<]{0,40}(129|189)[.,]89|(129|189)[.,]89[^<]{0,20}(Pro|Legend)\b|189[.,]89/;
  for (const f of html) assert.doesNotMatch(read(f), OLD_REC, `${f}: no old Recording price`);
  assert.doesNotMatch(read("js/order-config.js"), /18989|189\.89/, "js/order-config.js: no old Recording price");
  assert.equal((read("js/order-config.js").match(/12989/g) || []).length, 1, "js/order-config.js: 12989 only as Mix + Master — Beat + Vocals");
  assert.match(read("js/order-config.js"), /"mixmaster-bv": \{[^}]*grossCents: 12989/);
  for (const f of ["js/whatsapp.js", "js/booking-core.js", "supabase/seed.sql"]) {
    assert.doesNotMatch(read(f), /12989|18989|129\.89|189\.89/, `${f}: no old Recording price`);
  }
  const recordingPage = read("recording.html");
  assert.match(recordingPage, /€119\.89/);
  assert.match(recordingPage, /€169\.89/);
  const m13 = read("supabase/migrations/20261222000000_recording_progressive_prices.sql");
  assert.match(m13, /\('pro', 11989\), \('legend', 16989\)/);
  assert.doesNotMatch(m13.slice(m13.indexOf("begin;")), /mix_services s|update public\.mix_services|rental/i, "only Recording rows change");
});

test("Contact: one decorative red speech bubble beside \"Let's talk.\", hidden from assistive technology", () => {
  const s = read("contact.html");
  const head = (s.match(/<div class="talk-head">([\s\S]*?)<\/div>/) || [])[1] || "";
  assert.match(head, /<h1>Let's <span class="accent">talk\.<\/span><\/h1>/);
  const icons = [...head.matchAll(/<svg\b[^>]*>/g)];
  assert.equal(icons.length, 1, "one icon");
  assert.match(icons[0][0], /class="talk-icon"[^>]*aria-hidden="true"[^>]*focusable="false"/);
  assert.match(head, /fill="currentColor"/);
  assert.ok(!/<a\b|<button|<text|role=|tabindex/.test(head), "no link, interaction or text");
  // A horizontal rounded rectangle with a small tail: wider than tall, one
  // solid shape, nothing inside it (no cut-out, outline or gradient).
  const [, , , w, h] = (icons[0][0].match(/viewBox="(\d+) (\d+) (\d+) (\d+)"/) || []).map(Number);
  assert.ok(w > h, "wider than tall");
  const paths = [...head.matchAll(/<path\b[^>]*\bd="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(paths.length, 1, "one shape");
  assert.equal((paths[0].match(/M/g) || []).length, 1, "a single outline: no symbol cut out of it");
  assert.match(paths[0], /A14 14 0 0 1/, "rounded corners");
  assert.ok(!/stroke|gradient|<circle|<ellipse|<text|<g\b/i.test(head), "no outline, gradient, circle or text");
  assert.match(read("css/mrkll.css"), /\.talk-icon \{[^}]*color: var\(--red\);/, "the same red as the accent word");
});

test("privacy notice: its own page, linked in every footer and from the forms; it describes the site as it works", () => {
  const privacy = read("privacy.html");
  const text = privacy.replace(/<!--[\s\S]*?-->/g, "");
  assert.match(privacy, /<h1>Privacy <span class="accent">notice\.<\/span><\/h1>/);
  assert.ok(privacy.includes("Last updated: 23 December 2026"));
  for (const topic of ["Who is responsible", "What we collect", "Why we use it", "Who can see it", "How long we keep it", "Your rights", "Cookies"]) {
    assert.ok(privacy.includes(topic), topic);
  }
  // The real channels: WhatsApp and the visitor's own e-mail app; nothing stored, no e-mail sent.
  assert.match(text, /does not store the details you type into its forms and does not send e-mails/);
  assert.match(text, /On WhatsApp<\/strong>[\s\S]*nothing is sent until you press Send in WhatsApp/);
  // The prefilled WhatsApp message carries the details entered, the e-mail address included, and the customer decides whether to send it.
  const onWhatsApp = text.slice(text.indexOf("On WhatsApp</strong>"), text.indexOf("By e-mail, from your own e-mail app"));
  assert.match(onWhatsApp, /the details you entered — for example your name, your e-mail address, phone number/);
  assert.match(onWhatsApp, /opens it as a prefilled message in the WhatsApp app\. You decide whether to send it/);
  assert.doesNotMatch(onWhatsApp, /never includes|without your e-mail|no e-mail/i, "the notice does not claim the e-mail is left out");
  assert.match(text, /By e-mail, from your own e-mail app<\/strong>[\s\S]*Nothing is sent until you press Send there/);
  assert.ok(text.includes(require("../../js/whatsapp").DISPLAY_NUMBER), "the official WhatsApp number");
  assert.match(text, /Art\. 6\(1\)\(b\) GDPR/);
  // Nothing the site no longer does, and no extra business details.
  assert.doesNotMatch(text, /Brevo|confirming that we received|one e-mail confirming|consent, given with the checkbox|coded value|NIF|CIF|S\.L\./);
  assert.match(text, /MRKLL, Barcelona, Spain\. For anything about your personal data/);
  assert.match(text, /no longer than 24 months after our last contact/);
  assert.match(privacy, /www\.aepd\.es/);
  assert.doesNotMatch(privacy.replace(/<!--[\s\S]*?-->/g, ""), /certified|certification|fully compliant|ISO 27001/i, "no compliance claims");
  for (const p of PAGES.filter((f) => read(f).includes('class="container footer-base"'))) {
    assert.match(read(p), /<div class="container footer-base">[\s\S]*?<a href="\/?privacy\.html">Privacy<\/a>/, `${p}: footer link`);
  }
  assert.match(read("contact.html"), /name="consent" required>[\s\S]{0,60}<a class="text-link" href="privacy\.html">privacy notice<\/a>/, "contact.html");
  assert.match(read("booking.html"), /nothing is sent until you press Send there\. <a class="inline-link" href="privacy\.html">Privacy notice<\/a>/, "booking.html");
  assert.ok(read("sitemap.xml").includes("<loc>https://mrkll.com/privacy.html</loc>"));
});

test("Mix & Master: the manual file process is stated, no automatic upload is promised", () => {
  for (const page of ["mixing.html", "mixing-beat-vocals.html", "mixing-full-stems.html", "mastering.html", "order.html"]) {
    const text = read(page).replace(/<!--[\s\S]*?-->/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    assert.match(text, /contacts you on WhatsApp and personally sends you a private link for your files|on WhatsApp and personally sends you a private link for your files/, page);
    assert.doesNotMatch(text, /upload page|upload your files|automatic(ally)? upload|Google Drive/i, page);
  }
  for (const page of ["mixing-beat-vocals.html", "mixing-full-stems.html", "mastering.html"]) {
    assert.match(read(page), /nothing is uploaded through this website/, page);
  }
});

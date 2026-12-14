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
  assert.match(mastering, /<strong>€49<\/strong>/, "mastering price (€49 + VAT, authorised)");
  const mixing = read("mixing.html");
  assert.match(mixing, /href="mailto:[^"]+@mrkll\.com" class="btn btn--secondary"/, "mixing e-mail CTA");
  for (const href of ["mixing-beat-vocals.html", "mixing-full-stems.html", "mixing-beat-vocals.html#buy", "mixing-full-stems.html#buy", "mastering.html"]) {
    assert.ok(mixing.includes(`href="${href}"`), `mixing → product page ${href}`);
  }
  assert.doesNotMatch(mixing + mastering, /booking\.html\?service=(mixing|mixmaster|mastering)/, "no enquiry flow for online services");
  for (const [page, services] of [["mixing-beat-vocals.html", ["mix-bv", "mixmaster-bv"]], ["mixing-full-stems.html", ["mix-stems", "mixmaster-stems"]], ["mastering.html", ["master"]]]) {
    const s = read(page);
    for (const id of services) assert.ok(s.includes(`href="order.html?service=${id}"`), `${page}: buy ${id}`);
    for (const part of ["Included", "Not included", "Estimated production time", "What to", "Formats and specs", "How to export", "+ VAT", "Total €"]) {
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
  const MOTTO = "Where frequencies becomes reality";
  for (const p of PAGES) {
    const s = read(p);
    assert.ok(s.includes(MOTTO), `${p}: motto`);
    assert.doesNotMatch(s, /Where Sound Becomes Frequencies|Where the frequencies become|frequencies become reality/i, `${p}: no other wording`);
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
  for (const p of prices) assert.ok(["39.90", "74.90", "109.90", "149.90"].includes(p), `studio-rental: unexpected price €${p}`);
  assert.ok(s.includes('data-rates="{&quot;2&quot;:3990,&quot;4&quot;:7490,&quot;6&quot;:10990,&quot;day&quot;:14990}"'), "rates (cents, VAT included) reach the request form");
  assert.match(s, /10:00 – 23:00/, "opening hours to 23:00");
  assert.match(s, /<span class="rate-time">Full day<\/span><span class="rate-price">€149\.90<\/span><span class="rate-note">8 hours<\/span>/, "full day = 8 hours");
  assert.match(s, /One fixed price per rental, VAT included/);
  assert.match(s, /Registered[\s\S]*Sent[\s\S]*Confirmed[\s\S]*Declined/, "the request → confirmation states are explained");
  assert.ok(s.includes('<script src="js/rental.js" defer></script>') || /<script src="js\/rental\.js"/.test(s), "rental script");
  const config = read("js/site-config.js");
  assert.doesNotMatch(config, /assistedSessionsFrom/, "no public limit on session hours");
  const rental = read("js/rental.js");
  assert.match(rental, /register\(\{ kind: "rental", serviceId: state\.duration, date: when\.date, time: when\.time, summary: summary, compose: compose \}\)/,
    "only duration, date and time are registered; the rest goes only into the customer's WhatsApp message");
  assert.match(rental, /\/api\/availability\?package=/, "availability is read-only");
  assert.doesNotMatch(rental, /method: "POST"[\s\S]*\/api\/checkout|\/api\/checkout/, "no checkout call");
  assert.ok(read("sitemap.xml").includes("https://mrkll.com/studio-rental.html"));
});

test("phase 3 prices: only the approved prices, the same everywhere, and no 'Quote' placeholders", () => {
  // Final prices, VAT included (December 2026): Recording and Studio Rental.
  const APPROVED = new Set(["69.90", "129.90", "189.90", "39.90", "74.90", "109.90", "149.90", "89", "119", "49", "138", "168"]);
  // Mixing & Mastering are VAT-exclusive: net, 21 % VAT and total, to the cent.
  const { PRICE_CENTS, MIX_VAT_BPS, MIX_ITEMS } = require("../../scripts/site/build.js");
  assert.equal(MIX_VAT_BPS, 2100);
  for (const k of MIX_ITEMS) {
    const vat = Math.round(PRICE_CENTS[k] * MIX_VAT_BPS / 10000);
    for (const c of [PRICE_CENTS[k], vat, PRICE_CENTS[k] + vat]) APPROVED.add((c / 100).toFixed(2));
  }
  assert.ok(APPROVED.has("107.69") && APPROVED.has("18.69") && APPROVED.has("59.29") && APPROVED.has("203.28"));
  for (const p of PAGES) {
    const s = read(p).replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>/g, "");
    assert.doesNotMatch(s, /\bQuote\b|Price on request|On confirmation/, `${p}: no price placeholder`);
    for (const m of s.matchAll(/€\s?(\d+(?:\.\d{2})?)/g)) assert.ok(APPROVED.has(m[1]), `${p}: unexpected price €${m[1]}`);
  }
  const mixing = read("mixing.html");
  for (const [id, prices] of [["mixing-only", ["€89", "€119"]], ["mix-master", ["€138", "€168"]], ["mastering-only", ["€49"]]]) {
    const block = (mixing.match(new RegExp(`id="${id}"[\\s\\S]*?</article>`)) || [""])[0];
    assert.ok(block, `mixing: ${id} plan`);
    for (const pr of prices) assert.ok(block.includes(pr), `mixing ${id}: ${pr}`);
  }
  assert.match(mixing, /Recommended upgrade/, "mixing + mastering is an upgrade, not the only offer");
  for (const page of ["mixing-beat-vocals.html", "mixing-full-stems.html"]) {
    assert.ok(mixing.includes(`href="${page}"`), `mixing only can be ordered: ${page}`);
  }
  assert.match(mixing, /id="workflow"/, "the workflow is explained");
  const recording = read("recording.html");
  for (const pr of ["€69.90", "€129.90", "€189.90"]) assert.ok(recording.includes(pr), `recording package ${pr}`);
  assert.equal((recording.match(/<span class="meta"><strong>\d hours<\/strong>VAT included<\/span>/g) || []).length, 3, "recording prices labelled VAT included");
  const studios = read("studios.html");
  for (const pr of ["€39.90", "€74.90", "€109.90", "€149.90", "€69.90", "€129.90", "€189.90", "€89", "€119", "€49"]) assert.ok(studios.includes(pr), `studios: ${pr}`);
  for (const [page, net, vat, total] of [["mixing-beat-vocals.html", "€89", "€18.69", "€107.69"], ["mixing-full-stems.html", "€119", "€24.99", "€143.99"],
    ["mastering.html", "€49", "€10.29", "€59.29"]]) {
    const s = read(page);
    for (const v of [net, vat, total]) assert.ok(s.includes(v), `${page}: ${v}`);
  }
  assert.match(read("mixing-beat-vocals.html"), /€138<\/strong> \+ VAT[\s\S]*€28\.98[\s\S]*€166\.98/);
  assert.match(read("mixing-full-stems.html"), /€168<\/strong> \+ VAT[\s\S]*€35\.28[\s\S]*€203\.28/);
  for (const p of ["mixing.html", "studios.html", "recording.html"]) {
    const n = (read(p).match(/€(89|119|49|138|168)\b/g) || []).length;
    const vat = (read(p).match(/\+ VAT|plus VAT/g) || []).length;
    assert.ok(n > 0 && vat > 0, `${p}: Mixing & Mastering prices are labelled as VAT-exclusive (${n} prices, ${vat} labels)`);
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
  for (const n of [23, 24, 25, 26, 27, 28, 29, 30]) assert.ok(clothing.includes(`IMG-${n}`), `clothing shows numbered slot IMG-${n}`);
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
  for (const [pkg, price] of [["starter", "€69\\.90"], ["pro", "€129\\.90"], ["legend", "€189\\.90"]]) {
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

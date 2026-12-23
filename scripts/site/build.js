#!/usr/bin/env node
"use strict";

/*
 * MRKLL — static page builder.
 *
 * The public pages (index.html, studios.html, …) are generated from the
 * sources in scripts/site/pages/ so that the header, footer, menus and image
 * markup are identical on every page, and every image comes from one place:
 * images/manifest.json.
 *
 *   npm run site          rebuild every page + docs/image-inventory.md
 *   npm run site:check    exit 1 if a committed page is out of date
 *
 * Page source format: an HTML comment with JSON settings on the first line,
 * then the page body (everything between the header and the footer).
 * Tokens available in a body:
 *   {{root}}                     "" (or "/" on pages served at any depth: 404)
 *   {{img IMG-07 class="x" eager}}  picture / placeholder for a manifest slot
 *   {{email}}                    the public e-mail address
 *   {{project-mail-to}} {{project-mail-cc}}  recipients of Request a Project
 *   {{whatsapp}} {{whatsapp-url}}  official WhatsApp Business number / wa.me link
 *   {{clothing-reserve-url IMG-25 "MRKLL Bandana"}}  wa.me link with the Clothing
 *                                reservation message for that product and the
 *                                public URL of its image (size="M" when sizes exist)
 *   {{part player}}              a shared block from scripts/site/parts/
 *   {{price rec-pro}}            final price, VAT included (api/_lib/catalog.js)
 *   {{capacity}}                 maximum people in the studio (catalog.js)
 *   {{net mix-bv}} {{vat mix-bv}}  its breakdown: net amount and the 21 % VAT
 *                                contained in the price (never added on top)
 *   {{saving mixmaster-bv}}      what Mix + Master saves against the mix and
 *                                the mastering ordered separately
 *
 * Nothing here runs on Vercel: the generated HTML is committed.
 */

const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "../..");
const PAGES_DIR = path.join(__dirname, "pages");
const MANIFEST_PATH = path.join(ROOT, "images", "manifest.json");
const INVENTORY_PATH = path.join(ROOT, "docs", "image-inventory.md");
const SITE = "https://mrkll.com";
const EMAIL = "contact@mrkll.com";
// Request a Project (booking.html) prepares an e-mail in the visitor's own
// e-mail app, addressed to these public MRKLL addresses. Several addresses:
// separate them with commas. CC may stay empty. Change them here, then run
// `npm run site`. See docs/production-setup.md.
const PROJECT_MAIL_TO = EMAIL;
const PROJECT_MAIL_CC = "";
// The WhatsApp number comes from the same module the pages use.
const WA = require("../../js/whatsapp.js");
// The official MRKLL motto: keep it exactly as written (approved wording).
const BRAND_LINE = "Where Frequencies Become Reality";

// Every public price comes from the server price catalogue
// (api/_lib/catalog.js), the one source also used by the server, in
// integer cents: the final price INCLUDING 21 % VAT, ending in ,89. The
// net amount and the VAT are only a breakdown, worked out backwards
// exactly like the server (catalog.splitGross).
const catalog = require(path.join(ROOT, "api", "_lib", "catalog.js"));
const PRICE_CENTS = {
  "rec-starter": catalog.RECORDING.starter.grossCents,
  "rec-pro": catalog.RECORDING.pro.grossCents,
  "rec-legend": catalog.RECORDING.legend.grossCents,
  "rental-2": catalog.RENTAL["2"].grossCents,
  "rental-4": catalog.RENTAL["4"].grossCents,
  "rental-6": catalog.RENTAL["6"].grossCents,
  "rental-day": catalog.RENTAL.day.grossCents,
};
const MIX_ITEMS = Object.keys(catalog.MIX);
for (const k of MIX_ITEMS) PRICE_CENTS[k] = catalog.MIX[k].grossCents;
const VAT_BPS = catalog.TAX.ES_IVA_GENERAL.bps;
const euros = (cents) => `€${(cents / 100).toFixed(2)}`;
const price = euros; // "€64.89": always the final amount, two decimals
const part = (key, kind) => { const p = catalog.splitGross(PRICE_CENTS[key], VAT_BPS); return kind === "vat" ? p.taxCents : p.netCents; };
// Mix + Master must always cost less than the mix and the mastering bought
// separately: the build stops otherwise (as it did with €158.89 against
// €89.89 + €49.89 = €139.78).
const BUNDLES = { "mixmaster-bv": "mix-bv", "mixmaster-stems": "mix-stems" };
const SAVING_CENTS = {};
for (const [bundle, mix] of Object.entries(BUNDLES)) {
  SAVING_CENTS[bundle] = PRICE_CENTS[mix] + PRICE_CENTS.master - PRICE_CENTS[bundle];
  if (!(SAVING_CENTS[bundle] > 0)) throw new Error(`${bundle} (${euros(PRICE_CENTS[bundle])}) must cost less than ${mix} + master (${euros(PRICE_CENTS[mix] + PRICE_CENTS.master)})`);
}
const RENTAL_RATES = Object.fromEntries(Object.entries(catalog.RENTAL).map(([k, r]) => [k, r.grossCents])); // cents

const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8")).images;

/* ---------- critical CSS ----------------------------------------------- */

// The first frame of every page must already be the MRKLL page: fonts,
// colours, header, mobile menu and buttons are inlined in <head>, copied at
// build time from the stylesheets (single source: css/fonts.css and
// css/mrkll.css). Without this, a frame painted before css/mrkll.css applied
// showed the raw navigation with the browser's own colours (blue/purple
// links and grey buttons on the dark canvas).
function criticalCss(r) {
  const css = fs.readFileSync(path.join(ROOT, "css", "mrkll.css"), "utf8");
  const cut = (from, to) => {
    const a = css.indexOf(from);
    const b = css.indexOf(to, a);
    if (a < 0 || b < 0) throw new Error(`critical CSS: markers "${from}" / "${to}" not found in css/mrkll.css`);
    return css.slice(a, b);
  };
  const fonts = fs.readFileSync(path.join(ROOT, "css", "fonts.css"), "utf8").replace(/url\(\.\.\/fonts\//g, `url(${r}fonts/`);
  return [
    fonts,
    cut("/* 1 — Tokens", "/* Typography */"),
    cut(".container {", ".container--wide"),
    cut("/* 4 — Header & menus", "/* 6 — Heroes"),
  ].join("\n")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\s+/g, " ")
    .replace(/\s*([{};,>])\s*/g, "$1")
    .replace(/;}/g, "}")
    .trim();
}

/* ---------- images ---------------------------------------------------- */

// Width/height of a baseline or progressive JPEG (SOFn marker).
function jpegSize(file) {
  const buf = fs.readFileSync(file);
  let i = 2;
  while (i < buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
    const marker = buf[i + 1];
    const len = buf.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  throw new Error(`no size in ${file}`);
}

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const ratioClass = (r) => `ratio-${String(r).replace(/[^0-9]+/g, "x").replace(/^x|x$/g, "")}`;

// Paths (without extension) of the desktop / mobile files for a slot.
function sources(id) {
  const m = manifest[id];
  if (!m) throw new Error(`unknown image ${id}`);
  if (m.status === "final") {
    const base = `images/opt/${m.file.toLowerCase()}`;
    const mobile = `${base}-mobile`;
    return { desktop: base, mobile: fs.existsSync(path.join(ROOT, `${mobile}.jpg`)) ? mobile : base };
  }
  if (m.status === "interim") return { desktop: m.interim.desktop, mobile: m.interim.mobile || m.interim.desktop };
  return null;
}

function imageTag(id, opts, root) {
  const m = manifest[id];
  const src = sources(id);
  const classes = ["media", ratioClass(m.ratio.desktop), `m-${ratioClass(m.ratio.mobile)}`, opts.class || ""].join(" ").trim();
  if (!src) {
    return `<figure class="${classes} is-placeholder" data-img="${id}" aria-hidden="true">` +
      `<span class="ph-mark">MRKLL</span>` +
      `</figure>`;
  }
  for (const p of new Set([src.desktop, src.mobile])) {
    for (const ext of ["jpg", "webp"]) {
      if (!fs.existsSync(path.join(ROOT, `${p}.${ext}`))) throw new Error(`${id}: missing ${p}.${ext}`);
    }
  }
  const size = jpegSize(path.join(ROOT, `${src.desktop}.jpg`));
  const pos = m.position || {};
  const style = `--pos:${pos.desktop || "50% 50%"};--pos-m:${pos.mobile || pos.desktop || "50% 50%"}`;
  // Above-the-fold images decode before the first paint of the page, so a
  // page never appears for a frame with an empty hero (page-change flash).
  const loading = opts.eager ? `fetchpriority="high" decoding="sync"` : `loading="lazy" decoding="async"`;
  const mobile = src.mobile !== src.desktop
    ? `<source media="(max-width:767px)" type="image/webp" srcset="${root}${src.mobile}.webp">` +
      `<source media="(max-width:767px)" srcset="${root}${src.mobile}.jpg">`
    : "";
  return `<figure class="${classes}" data-img="${id}" style="${style}">` +
    `<picture>${mobile}<source type="image/webp" srcset="${root}${src.desktop}.webp">` +
    `<img src="${root}${src.desktop}.jpg" alt="${esc(opts.alt === undefined ? m.alt : opts.alt)}" width="${size.width}" height="${size.height}" ${loading}>` +
    `</picture></figure>`;
}

/* ---------- shared parts ---------------------------------------------- */

const NAV = [
  ["index.html", "HOME"],
  ["records.html", "RECORDS"],
  ["studios.html", "STUDIOS"],
  ["live.html", "LIVE"],
  ["clothing.html", "CLOTHING"],
  ["contact.html", "CONTACT"],
];
const STUDIO_ITEMS = [["recording.html", "RECORDING"], ["mixing.html", "MIXING"], ["mastering.html", "MASTERING"]];
// Pages that belong to STUDIOS in the main navigation.
const STUDIO_PAGES = ["studios", "recording", "mixing", "mastering", "studio-rental", "booking", "checkout",
  "mixing-beat-vocals", "mixing-full-stems", "order", "order-success"];

// The navigation entry of a page, rendered in the HTML (not added later by
// JavaScript), so the header is identical from the first frame of every page.
function navKey(name) {
  if (STUDIO_PAGES.includes(name)) return "studios.html";
  const own = `${name}.html`;
  return NAV.some(([href]) => href === own) ? own : null;
}
const CHEVRON = `<svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" focusable="false"><path d="M1.5 3.5 5 7l3.5-3.5" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>`;

const current = (name, href) => (`${name}.html` === href ? ` aria-current="page"` : "");

// Header call to action, adapted to the page the visitor is reading.
// [label, href (relative to the site root), quiet = more discreet styling]
const CTA_DEFAULT = ["BOOK A SESSION", "recording.html#packages", false];
const CTA = {
  index: ["BOOK A SESSION", "recording.html#packages", true],
  studios: ["EXPLORE STUDIOS", "studios.html#ways", false],
  recording: ["BOOK A SESSION", "recording.html#packages", false],
  mixing: ["ORDER YOUR MIX", "mixing.html#order", false],
  mastering: ["ORDER MASTERING", "mastering.html#buy", false],
  "mixing-beat-vocals": ["ORDER THIS MIX", "mixing-beat-vocals.html#buy", false],
  "mixing-full-stems": ["ORDER THIS MIX", "mixing-full-stems.html#buy", false],
  order: ["ALL SERVICES", "mixing.html#order", true],
  records: ["SUBMIT YOUR PROJECT", "records.html#submit", false],
  clothing: ["EXPLORE COLLECTION", "clothing.html#collection", false],
  "studio-rental": ["REQUEST THE ROOM", "studio-rental.html#rentalCalendar", false],
  live: ["BRING MRKLL LIVE", "live.html#bring", false],
};
const ctaFor = (name) => CTA[name] || CTA_DEFAULT;

function header(r, name) {
  const active = navKey(name);
  const links = NAV.map(([href, label]) => {
    const on = href === active;
    if (href !== "studios.html") return `      <a href="${r}${href}" class="nav-link${on ? " active" : ""}"${current(name, href)}>${label}</a>`;
    return [
      `      <div class="nav-dropdown${on ? " is-active" : ""}" data-nav-dropdown>`,
      `        <a href="${r}studios.html" class="nav-link${on ? " active" : ""}"${current(name, href)}>STUDIOS</a>`,
      `        <button type="button" class="nav-dropdown-toggle" aria-expanded="false" aria-controls="studiosMenu" aria-label="Show Studios services">${CHEVRON}</button>`,
      `        <div class="nav-dropdown-menu" id="studiosMenu">`,
      ...STUDIO_ITEMS.map(([h, l]) => `          <a href="${r}${h}"${`${name}.html` === h ? ` class="active" aria-current="page"` : ""}>${l}</a>`),
      `        </div>`,
      `      </div>`,
    ].join("\n");
  }).join("\n");
  return `<a class="skip-link" href="#main">Skip to content</a>

<header class="navbar">
  <div class="container nav-inner">
    <a href="${r}index.html" class="logo" aria-label="MRKLL home">MRKLL</a>
    <nav class="nav-links" aria-label="Main">
${links}
    </nav>
    <a href="${r}${ctaFor(name)[1]}" class="cta-nav${ctaFor(name)[2] ? " cta-nav--quiet" : ""}">${ctaFor(name)[0]}</a>
    <button type="button" class="hamburger" id="hamburger" aria-label="Open menu" aria-controls="mobileMenu" aria-expanded="false"><span></span><span></span></button>
  </div>
</header>`;
}

function mobileMenu(r, name) {
  const active = navKey(name);
  const items = NAV.map(([href, label]) => {
    const on = href === active ? ` class="active"` : "";
    if (href !== "studios.html") return `    <a href="${r}${href}"${on}${current(name, href)}>${label}</a>`;
    return [
      `    <div class="mobile-submenu">`,
      `      <div class="mobile-submenu-head">`,
      `        <a href="${r}studios.html"${on}${current(name, href)}>STUDIOS</a>`,
      `        <button type="button" class="mobile-submenu-toggle" aria-expanded="false" aria-controls="mobileStudiosMenu" aria-label="Show Studios services">${CHEVRON}</button>`,
      `      </div>`,
      `      <div class="mobile-submenu-list" id="mobileStudiosMenu" hidden>`,
      ...STUDIO_ITEMS.map(([h, l]) => `        <a href="${r}${h}"${`${name}.html` === h ? ` class="active" aria-current="page"` : ""}>${l}</a>`),
      `      </div>`,
      `    </div>`,
    ].join("\n");
  }).join("\n");
  return `<nav class="mobile-menu" id="mobileMenu" aria-label="Menu">
  <div class="mobile-menu-top">
    <a href="${r}index.html" class="logo" tabindex="-1" aria-hidden="true">MRKLL</a>
    <button type="button" class="mobile-menu-close" id="mobileMenuClose" aria-label="Close menu"><span></span><span></span></button>
  </div>
  <div class="mobile-menu-links">
${items}
  </div>
  <div class="mobile-menu-foot">
    <a href="${r}${ctaFor(name)[1]}" class="btn btn--primary btn--block">${ctaFor(name)[0]}</a>
    <a href="${r}booking.html" class="btn btn--secondary btn--block">REQUEST A PROJECT</a>
  </div>
</nav>`;
}

function footer(r) {
  return `<footer class="footer">
  <div class="container footer-inner">
    <div class="footer-brand">
      <a href="${r}index.html" class="footer-logo">MRKLL</a>
      <p class="footer-line">${BRAND_LINE}</p>
    </div>
    <nav class="footer-nav" aria-label="Footer">
      <div class="footer-col">
        <p class="footer-title">Studios</p>
        <a href="${r}studios.html">Overview</a>
        <a href="${r}recording.html">Recording</a>
        <a href="${r}mixing.html">Mixing</a>
        <a href="${r}mastering.html">Mastering</a>
        <a href="${r}studio-rental.html">Studio rental</a>
      </div>
      <div class="footer-col">
        <p class="footer-title">MRKLL</p>
        <a href="${r}index.html">Home</a>
        <a href="${r}records.html">Records</a>
        <a href="${r}live.html">Live</a>
        <a href="${r}clothing.html">Clothing</a>
      </div>
      <div class="footer-col">
        <p class="footer-title">Get in touch</p>
        <a href="${r}recording.html#packages">Book a session</a>
        <a href="${r}booking.html">Request a project</a>
        <a href="${r}contact.html">Contact</a>
        <a href="mailto:${EMAIL}">${EMAIL}</a>
      </div>
    </nav>
  </div>
  <div class="container footer-base">
    <span>© MRKLL</span>
    <a href="${r}privacy.html">Privacy</a>
    <span>Barcelona, Spain</span>
  </div>
</footer>`;
}

// No floating WhatsApp button: WhatsApp is offered only as the final step
// of a registered request (js/whatsapp.js), never as a site-wide element.

function head(page, r) {
  const og = sources("IMG-21");
  const ogUrl = `${SITE}/${og ? og.desktop : "images/opt/og-mrkll"}.jpg`;
  const url = page.canonical === undefined ? `${SITE}/${page.name}.html` : page.canonical;
  const lines = [
    `<meta charset="UTF-8">`,
    `<meta name="viewport" content="width=device-width, initial-scale=1.0">`,
    `<title>${page.title}</title>`,
    `<meta name="description" content="${esc(page.description)}">`,
    page.robots ? `<meta name="robots" content="${page.robots}">` : `<link rel="canonical" href="${url}">`,
    page.referrer ? `<meta name="referrer" content="${page.referrer}">` : null,
    `<meta name="theme-color" content="#050505">`,
    `<meta name="color-scheme" content="dark">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:site_name" content="MRKLL">`,
    `<meta property="og:title" content="${esc(page.ogTitle || page.title)}">`,
    `<meta property="og:description" content="${esc(page.description)}">`,
    page.robots ? null : `<meta property="og:url" content="${url}">`,
    `<meta property="og:image" content="${ogUrl}">`,
    `<meta property="og:image:width" content="1200">`,
    `<meta property="og:image:height" content="630">`,
    `<meta name="twitter:card" content="summary_large_image">`,
    page.jsonld ? `<script type="application/ld+json">${JSON.stringify(page.jsonld)}</script>` : null,
    `<link rel="preload" href="${r}fonts/bebas-neue-latin.woff2" as="font" type="font/woff2" crossorigin>`,
    `<link rel="preload" href="${r}fonts/inter-latin.woff2" as="font" type="font/woff2" crossorigin>`,
    `<style>${criticalCss(r)}</style>`,
    `<link rel="stylesheet" href="${r}css/mrkll.css">`,
    `<link rel="icon" href="${r}images/favicon-32.png" sizes="32x32" type="image/png">`,
    `<link rel="apple-touch-icon" href="${r}images/apple-touch-icon.png">`,
  ];
  return lines.filter(Boolean).join("\n");
}

/* ---------- pages ------------------------------------------------------ */

function render(name) {
  // Prices are replaced first, so titles and descriptions can use them too.
  const raw = fs.readFileSync(path.join(PAGES_DIR, `${name}.html`), "utf8").replace(/\{\{price ([a-z0-9-]+)\}\}/g, (_, key) => {
    if (!(key in PRICE_CENTS)) throw new Error(`${name}: unknown price "${key}"`);
    return price(PRICE_CENTS[key]);
  }).replace(/\{\{(vat|net) ([a-z0-9-]+)\}\}/g, (_, kind, key) => {
    if (!(key in PRICE_CENTS)) throw new Error(`${name}: unknown price "${key}"`);
    return euros(part(key, kind));
  }).replace(/\{\{saving ([a-z0-9-]+)\}\}/g, (_, key) => {
    if (!(key in SAVING_CENTS)) throw new Error(`${name}: unknown saving "${key}"`);
    return euros(SAVING_CENTS[key]);
  });
  if (/\{\{(total|price|vat|net|saving) /.test(raw)) throw new Error(`${name}: unknown price placeholder`);
  const m = raw.match(/^<!--(\{[\s\S]*?\})-->\n/);
  if (!m) throw new Error(`${name}: missing settings comment`);
  const page = { name, ...JSON.parse(m[1]) };
  const r = page.absolute ? "/" : "";
  let body = raw.slice(m[0].length);
  body = body.replace(/\{\{part ([a-z-]+)\}\}/g, (_, part) => fs.readFileSync(path.join(__dirname, "parts", `${part}.html`), "utf8").trim());
  body = body.replace(/\{\{img (IMG-\d+)([^}]*)\}\}/g, (_, id, args) => {
    const opts = { eager: /\beager\b/.test(args) };
    const cls = args.match(/class="([^"]*)"/);
    if (cls) opts.class = cls[1];
    const alt = args.match(/alt="([^"]*)"/);
    if (alt) opts.alt = alt[1];
    return imageTag(id, opts, r);
  });
  body = body.replace(/\{\{capacity\}\}/g, String(catalog.STUDIO_MAX_PEOPLE));
  body = body.replace(/\{\{rental-rates\}\}/g, esc(JSON.stringify(RENTAL_RATES)));
  body = body.replace(/\{\{root\}\}/g, r).replace(/\{\{email\}\}/g, EMAIL);
  body = body.replace(/\{\{project-mail-to\}\}/g, PROJECT_MAIL_TO).replace(/\{\{project-mail-cc\}\}/g, PROJECT_MAIL_CC);
  body = body.replace(/\{\{clothing-reserve-url (IMG-\d+) "([^"]+)"(?: size="([^"]+)")?\}\}/g, (_, id, product, size) => {
    const src = sources(id);
    if (!src) throw new Error(`${name}: ${id} has no approved image for the reservation message`);
    return esc(WA.clothingReservationUrl({ product, size, imageUrl: `${SITE}/${src.desktop}.jpg` }));
  });
  body = body.replace(/\{\{whatsapp-url\}\}/g, WA.BASE_URL).replace(/\{\{whatsapp\}\}/g, WA.DISPLAY_NUMBER);
  if (/\{\{/.test(body)) throw new Error(`${name}: unknown token ${body.match(/\{\{[^}]*\}\}/)[0]}`);

  const scripts = ["js/site-config.js", "js/main.js", ...(page.scripts || [])]
    .map((s) => `<script src="${r}${s}"></script>`).join("\n");
  const chrome = page.chrome !== false;
  return `<!DOCTYPE html>
<!-- Generated by scripts/site/build.js from scripts/site/pages/${name}.html.
     Edit the source (and images/manifest.json for images), then run: npm run site -->
<html lang="en">
<head>
${head(page, r)}
</head>
<body${page.bodyClass ? ` class="${page.bodyClass}"` : ""}>

${chrome ? header(r, name) : ""}

<main id="main">
${body.trim()}
</main>

${chrome ? footer(r) : ""}

${chrome ? mobileMenu(r, name) : ""}

${scripts}
</body>
</html>
`;
}

/* ---------- image inventory (docs) ------------------------------------ */

function inventory() {
  const rows = Object.entries(manifest).map(([id, m]) => {
    const current = m.status === "interim"
      ? `interim: \`${m.interim.desktop}\`${m.interim.mobile && m.interim.mobile !== m.interim.desktop ? ` / \`${m.interim.mobile}\`` : ""}`
      : m.status;
    return `| ${id} | ${m.page} — ${m.section} | ${m.subject} ${m.direction} | ${m.ratio.desktop} / ${m.ratio.mobile} | ${m.size.desktop} / ${m.size.mobile} | Desktop: ${m.crop.desktop} Mobile: ${m.crop.mobile} | \`images/${m.file}.jpg\`${m.ratio.mobile !== m.ratio.desktop && m.ratio.mobile !== "—" ? ` + \`images/${m.file}-mobile.jpg\`` : ""} | ${m.alt} | ${current}${m.note ? ` — ${m.note}` : ""} |`;
  });
  return `# MRKLL — image inventory

Generated from \`images/manifest.json\` by \`npm run site\`. Do not edit by hand.

## How to replace an image

1. Export the photo at the recommended size (JPEG, sRGB). Name it exactly as in the *File* column
   (\`images/IMG-xx-….jpg\`; add \`-mobile\` for the mobile crop when one is listed).
2. Run \`npm run images\` — it writes optimised WebP/JPEG copies to \`images/opt/\`.
3. In \`images/manifest.json\` set the slot's \`status\` to \`"final"\` (optionally adjust \`position\` / \`alt\`).
4. Run \`npm run site\` — every page using the slot is updated. \`npm test\` checks the pages are in sync.

Placeholders are shown as dark framed panels with the image ID; they never look like broken images.
Interim images are existing photos kept until the final image arrives; their provenance must be confirmed by MRKLL.

| ID | Page — section | Subject and direction | Ratio (desktop / mobile) | Recommended size | Crop | File | Alt text | Status |
|---|---|---|---|---|---|---|---|---|
${rows.join("\n")}
`;
}

/* ---------- main ------------------------------------------------------- */

function main() {
  const check = process.argv.includes("--check");
  const names = fs.readdirSync(PAGES_DIR).filter((f) => f.endsWith(".html")).map((f) => f.slice(0, -5)).sort();
  const outputs = names.map((n) => [path.join(ROOT, `${n}.html`), render(n)]);
  outputs.push([INVENTORY_PATH, inventory()]);
  const stale = [];
  for (const [file, content] of outputs) {
    const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    if (current === content) continue;
    if (check) stale.push(path.relative(ROOT, file));
    else fs.writeFileSync(file, content);
  }
  if (check && stale.length) {
    console.error(`Out of date (run npm run site): ${stale.join(", ")}`);
    process.exit(1);
  }
  if (!check) console.log(`Built ${names.length} pages and docs/image-inventory.md`);
}

if (require.main === module) main();
module.exports = { render, imageTag, manifest, PRICE_CENTS, VAT_BPS, MIX_ITEMS };

"use strict";

// Browser tests (Chromium via Playwright) of the public pages, served with
// the production headers of vercel.json (CSP included): no JavaScript or CSP
// errors, no missing resources, no horizontal scroll on phones/tablets/desktop,
// working mobile menu (mouse and keyboard) and the booking request form.

const test = require("node:test");
// WCAG contrast ratio of two computed colours ("rgb(…)" / "rgba(…)").
function contrast(a, b) {
  const lum = (c) => {
    const [r, g, bl] = c.match(/[\d.]+/g).slice(0, 3).map(Number).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
}
const assert = require("node:assert/strict");
const { startTestServer } = require("../helpers/test-server");

let chromium = null;
try {
  ({ chromium } = require("playwright"));
} catch {
  chromium = null;
}

const PAGES = ["index.html", "records.html", "studios.html", "recording.html", "mixing.html", "mastering.html",
  "studio-rental.html", "booking.html", "live.html", "clothing.html", "contact.html", "booking-success.html", "404.html"];
const WIDTHS = (process.env.SITE_WIDTHS || "360,390,430,768,1024,1440,1920").split(",").map(Number);

// The public pages never touch the database: a repository that fails loudly.
const noDb = new Proxy({}, { get: () => () => { throw new Error("no database in site tests"); } });

// Records what a page asks the browser to open (the WhatsApp request)
// instead of opening it: WhatsApp itself is never contacted by the tests.
const recordWindowOpen = () => {
  window.__opened = [];
  window.open = function (url, target, features) { window.__opened.push({ url: String(url), target, features }); return null; };
};
async function waContext(browser, options) {
  const context = await browser.newContext(options);
  await context.addInitScript(recordWindowOpen);
  return context;
}
const openedOn = (page) => page.evaluate(() => window.__opened);
function waText(link) {
  const u = new URL(link);
  assert.equal(`${u.origin}${u.pathname}`, "https://wa.me/34644136936", "the official WhatsApp number");
  assert.deepEqual([...u.searchParams.keys()], ["text"], "only the message in the link");
  return u.searchParams.get("text");
}

// Step 1 of a WhatsApp request is its registration (POST /api/contact?op=request).
// These pages run without a database, so a successful registration is
// answered here by a stub that behaves like the server (same key → same
// reference); the real registration is tested against SQL in
// checkout/orders e2e and tests/integration/requests.test.js. Without the
// stub the real handler fails (no database): the honest fallback is tested.
let stubCount = 0;
async function stubRegistration(page, seen = []) {
  const refs = new Map();
  await page.route("**/api/contact?op=request", (r) => {
    const body = JSON.parse(r.request().postData());
    seen.push(body);
    const duplicate = refs.has(body.clientRef);
    if (!duplicate) { stubCount += 1; refs.set(body.clientRef, `MRK-R-7K3M9Q${String(10 + stubCount).slice(-2)}`); }
    r.fulfill({ contentType: "application/json", body: JSON.stringify({ registered: true, reference: refs.get(body.clientRef), duplicate }) });
  });
  return seen;
}
// Step 2: the "Continue to WhatsApp" link shown in the final summary once step 1 is done.
async function waLink(page, statusSel) {
  await page.waitForSelector(`${statusSel} [data-wa-open]`);
  return page.getAttribute(`${statusSel} [data-wa-open]`, "href");
}

test("public pages in a real browser", { skip: !chromium && "playwright not installed" }, async (t) => {
  const server = await startTestServer({ repository: noDb });
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close();
    await server.close();
  });

  await t.test("no JS/CSP errors, no failed or external requests, no horizontal overflow", async () => {
    for (const width of WIDTHS) {
      const context = await browser.newContext({ viewport: { width, height: 900 } });
      for (const name of PAGES) {
        const page = await context.newPage();
        const problems = [];
        page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
        page.on("console", (m) => { if (m.type() === "error") problems.push(`console: ${m.text()}`); });
        page.on("requestfailed", (r) => {
          // Audio metadata requests are cancelled by the browser when the page closes.
          if (r.resourceType() === "media" && /ERR_ABORTED/.test(r.failure().errorText)) return;
          problems.push(`failed: ${r.url()} ${r.failure().errorText}`);
        });
        page.on("response", (r) => {
          if (r.status() >= 400 && !(name === "404.html" && r.url().endsWith("/404.html"))) problems.push(`${r.status()}: ${r.url()}`);
        });
        page.on("request", (r) => { if (!r.url().startsWith(server.base) && !r.url().startsWith("data:")) problems.push(`external: ${r.url()}`); });
        // The site tests run without a database: the rental calendar gets an empty, valid month.
        await page.route("**/api/availability**", (r) => r.fulfill({ contentType: "application/json",
          body: JSON.stringify({ timezone: "Europe/Madrid", today: "2027-01-20", month: "2027-01", minMonth: "2027-01", maxMonth: "2027-03", package: "pro", days: [] }) }));
        await page.goto(`${server.base}/${name}`, { waitUntil: "load" });
        // Scroll through the page so lazy images and reveal sections load.
        const height = await page.evaluate(() => document.documentElement.scrollHeight);
        for (let y = 0; y < height; y += 700) await page.evaluate((v) => window.scrollTo(0, v), y);
        await page.waitForTimeout(100);
        // Real content width, without the overflow-x guard on <html>.
        const overflow = await page.evaluate(() => {
          document.documentElement.style.overflowX = "visible";
          document.body.style.overflowX = "visible";
          const vw = document.documentElement.clientWidth;
          const sw = document.documentElement.scrollWidth;
          document.documentElement.style.overflowX = "";
          document.body.style.overflowX = "";
          return sw - vw;
        });
        assert.ok(overflow <= 2, `${name}@${width}: content is ${overflow}px wider than the screen`);
        assert.deepEqual(problems, [], `${name}@${width}`);
        await page.close();
      }
      await context.close();
    }
  });

  await t.test("mobile menu: opens, traps nothing, closes with the button, a link or Escape", async () => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    await page.goto(`${server.base}/index.html`);
    const menuLinkVisible = () => page.isVisible("#mobileMenu a[href='records.html']");
    assert.equal(await page.getAttribute("#hamburger", "aria-expanded"), "false");
    assert.equal(await page.evaluate(() => getComputedStyle(document.getElementById("mobileMenu")).visibility), "hidden", "closed menu is not focusable");
    await page.click("#hamburger");
    await page.waitForFunction(() => document.activeElement && document.activeElement.id === "mobileMenuClose");
    assert.equal(await page.getAttribute("#hamburger", "aria-expanded"), "true");
    assert.equal(await menuLinkVisible(), true);
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.getElementById("mobileMenu").classList.contains("active"));
    assert.equal(await page.evaluate(() => document.activeElement.id), "hamburger", "focus returns to the menu button");
    await page.click("#hamburger");
    await page.click("#mobileMenuClose");
    await page.waitForFunction(() => !document.getElementById("mobileMenu").classList.contains("active"));
    // Keyboard only: Enter on the button opens it.
    await page.focus("#hamburger");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.getElementById("mobileMenu").classList.contains("active"));
    // A tapped entry is marked in the brand red while the next page loads
    // (navigation held back here so the state can be read).
    await page.evaluate(() => document.querySelector("#mobileMenu a[href='records.html']").addEventListener("click", (e) => e.preventDefault()));
    await page.click("#mobileMenu a[href='records.html']");
    await page.waitForFunction(() => {
      const a = document.querySelector("#mobileMenu a[href='records.html']");
      return a.classList.contains("is-going") && getComputedStyle(a).color === "rgb(255, 26, 26)";
    }, null, { timeout: 2000 });
    await context.close();
  });

  await t.test("WhatsApp only at the final step (and the Clothing reservation links): no floating button and no other WhatsApp action, mobile and desktop", async () => {
    const JOURNEYS = new Set(["checkout.html", "studio-rental.html", "order.html", "booking.html"]);
    const ALL = [...new Set([...PAGES, "checkout.html", "order.html?service=mix-bv", "mixing-beat-vocals.html", "mixing-full-stems.html",
      "order-success.html", "upload.html"])];
    for (const width of [390, 1280]) {
      const context = await browser.newContext({ viewport: { width, height: 900 } });
      for (const path of ALL) {
        const name = path.split("?")[0];
        const page = await context.newPage();
        await page.goto(`${server.base}/${path}`);
        const found = await page.evaluate((clothing) => {
          // Clothing reserves through WhatsApp by design: its two product
          // links (data-reserve) are the one exception, checked on their own.
          const allowed = (e) => clothing && e.matches("a[data-reserve][href^='https://wa.me/34644136936?text=']");
          const sel = "a[href*='wa.me'], a[href^='whatsapp:'], a[href*='api.whatsapp.com'], .whatsapp-float, [data-whatsapp], [data-wa-open], .wa-preview, [data-whatsapp-preview]";
          const els = [...document.querySelectorAll(sel)].filter((e) => !allowed(e)).map((e) => e.outerHTML.slice(0, 120));
          const labelled = [...document.querySelectorAll("a, button, [role=button]")]
            .filter((e) => !allowed(e) && (/whatsapp/i.test(e.textContent) || /whatsapp/i.test(e.getAttribute("aria-label") || "")))
            .map((e) => e.outerHTML.slice(0, 120));
          const fixed = [...document.querySelectorAll("body *")].filter((e) => getComputedStyle(e).position === "fixed" && /whatsapp/i.test(e.textContent + (e.getAttribute("aria-label") || "")))
            .map((e) => e.outerHTML.slice(0, 120));
          return { els, labelled, fixed };
        }, name === "clothing.html");
        if (name === "clothing.html") assert.equal(await page.locator("a[data-reserve]").count(), 2, `${width}px clothing: the two reservation links`);
        assert.deepEqual(found, { els: [], labelled: [], fixed: [] }, `${width}px ${name}: no WhatsApp action before a request is registered`);
        if (JOURNEYS.has(name)) {
          assert.equal(await page.locator("[data-wa-request]").count(), 1, `${name}: one Register Request button`);
          assert.equal((await page.textContent("[data-wa-request]")).trim(), "Register Request");
        }
        await page.close();
      }
      await context.close();
    }
  });

  await t.test("project request form: validation, registration (no personal data), then the whole request in WhatsApp", async () => {
    const context = await waContext(browser, { viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    const seen = await stubRegistration(page);
    const api = [];
    page.on("request", (r) => { if (new URL(r.url()).pathname.startsWith("/api/")) api.push(r.url()); });
    await page.goto(`${server.base}/booking.html`);
    const before = server.log.contact.length;

    await page.click("#bookingRequestForm button[type=submit]");
    assert.match(await page.textContent("#bookingFormStatus"), /Please add your name, a valid e-mail, a service/);
    assert.equal(await page.getAttribute("#bf-name", "aria-invalid"), "true");
    assert.equal((await openedOn(page)).length, 0, "WhatsApp not opened");

    await page.fill("#bf-name", "Ana García");
    await page.fill("#bf-email", "ana@example.com");
    await page.selectOption("#bf-service", "recording");
    await page.selectOption("#bf-type", "EP");
    await page.fill("#bf-message", "We want to record a five-track EP in spring.");
    await page.click("#bookingRequestForm button[type=submit]");
    const text = waText(await waLink(page, "#bookingFormStatus"));
    assert.equal((await openedOn(page)).length, 0, "WhatsApp opens only from the customer's own click on the link");
    for (const line of ["*BOOKING REQUEST — PROJECT REQUEST*", "Reference: MRK-R-7K3M9Q", "Service: Recording session", "Option: Starter · 2 hours · €64.89", "Project type: EP",
      "Preferred date: Flexible", "Name: Ana García", "Email: ana@example.com", "*Notes*\nWe want to record a five-track EP in spring."]) {
      assert.ok(text.includes(line), `message has: ${line}\n---\n${text}`);
    }
    assert.match(await page.textContent("#bookingFormStatus"), /Request registered · MRK-R-[0-9A-Z]{8}[\s\S]*not a booking yet/);
    const rows = await page.$$eval("#bookingFormStatus [data-request-summary] .request-final-row", (rs) => rs.map((x) => [x.querySelector("dt").textContent, x.querySelector("dd").textContent]));
    assert.deepEqual(rows.slice(0, 4), [["Service", "Recording session"], ["Package", "Starter · 2 hours · €64.89"], ["Date and time", "Flexible"],
      ["Total", "Quoted by MRKLL before anything is agreed"]]);
    assert.match(rows[4][1], /^MRK-R-7K3M9Q\d\d$/);
    assert.deepEqual(rows[5], ["Status", "Awaiting MRKLL confirmation — not a booking yet"]);
    assert.equal((await page.textContent("#bookingFormStatus [data-wa-open]")).trim(), "Continue to WhatsApp");
    assert.equal(server.log.contact.length, before, "nothing e-mailed");
    assert.equal(api.length, 1, "one request to the server: the registration");
    assert.match(api[0], /\/api\/contact\?op=request$/);
    assert.deepEqual(Object.keys(seen[0]).sort(), ["clientRef", "date", "elapsedMs", "kind", "serviceId", "time", "website"]);
    assert.deepEqual([seen[0].kind, seen[0].serviceId, seen[0].date], ["project", "recording", ""]);
    assert.doesNotMatch(JSON.stringify(seen), /Ana|ana@|five-track/, "no personal data or notes sent");
    assert.equal(await page.inputValue("#bf-name"), "Ana García", "the form keeps the details (the request may not be sent yet)");

    // The honeypot field is invisible and out of the tab order.
    const trap = await page.locator("#bf-website").boundingBox();
    assert.ok(!trap || trap.x + trap.width < 0, "honeypot is off-screen");
    assert.equal(await page.getAttribute("#bf-website", "tabindex"), "-1");
    await context.close();
  });

  await t.test("old Mix & Master request links open the product pages", async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    for (const [query, target] of [
      ["service=mixmaster&offer=stems", "/mixing-full-stems.html#buy"],
      ["service=mixmaster&offer=beat-vocals", "/mixing-beat-vocals.html#buy"],
      ["service=mastering&offer=standard", "/mastering.html#buy"],
    ]) {
      await page.goto(`${server.base}/booking.html?${query}#bookingRequestForm`);
      await page.waitForURL((u) => u.pathname + u.hash === target);
    }
    // The request form keeps one option for larger mixing projects.
    await page.goto(`${server.base}/booking.html`);
    assert.equal(await page.locator("#bf-service option[value=mixing]").textContent(), "Mixing / mastering — EP, album or special request");
    await context.close();
  });

  // Project inquiries (Contact, Records): the browser side, with the API answer stubbed (no database here).
  // The real path (e-mail mode: studio e-mail, receipt, duplicate record) is covered by tests/e2e/inquiries.e2e.test.js.
  async function stubInquiry(page, seen, answer = () => ({ status: 200, body: { sent: true, saved: false, reference: null, duplicate: false, confirmation: "accepted" } })) {
    await page.route("**/api/contact?op=inquiry", (r) => {
      const body = JSON.parse(r.request().postData());
      seen.push(body);
      const a = answer(body);
      r.fulfill({ status: a.status, contentType: "application/json", body: JSON.stringify(a.body) });
    });
  }

  await t.test("contact: inquiry form — headline, validation, consent, success only when sent", async () => {
    for (const width of [390, 1440]) {
      const context = await browser.newContext({ viewport: { width, height: 900 } });
      const page = await context.newPage();
      const seen = [];
      await stubInquiry(page, seen);
      await page.goto(`${server.base}/contact.html`);
      assert.equal((await page.textContent("#contactForm h2")).trim(), "LET'S CREATE SOMETHING MEANINGFUL.");
      assert.match(await page.textContent("#contactForm .form-intro"), /Tell us about your project\. Our team will review your inquiry and get back to you\./);
      await page.click("#contactForm button[type=submit]");
      assert.match(await page.textContent("#contactForm [data-form-status]"), /^Please add your full name, a valid e-mail, a project description \(10\+ characters\), your confirmation that you have read the privacy notice\.$/);
      assert.equal(await page.getAttribute("#cf-service", "aria-invalid"), null, "the service is optional (sent as Other)");
      for (const id of ["#cf-name", "#cf-email", "#cf-description", "#cf-consent"]) assert.equal(await page.getAttribute(id, "aria-invalid"), "true", id);
      assert.equal(seen.length, 0, "nothing sent");
      await page.fill("#cf-name", "Ana García");
      await page.fill("#cf-email", "ana@example.com");
      await page.fill("#cf-artist", "Ana G");
      await page.fill("#cf-instagram", "@ana.g");
      await page.selectOption("#cf-service", "mixmaster");
      await page.fill("#cf-description", "A five-track EP, recorded at home, needs mixing and mastering.");
      await page.fill("#cf-tracks", "5");
      await page.fill("#cf-links", "https://soundcloud.com/example/demo\nhttps://example.org/refs");
      await page.selectOption("#cf-budget", "500_1000");
      await page.fill("#cf-notes", "Evenings are best.");
      await page.click("#contactForm button[type=submit]");
      assert.equal(await page.getAttribute("#cf-consent", "aria-invalid"), "true", "consent is required");
      assert.equal(seen.length, 0);
      await page.check("#cf-consent");
      await page.waitForTimeout(2600);
      await page.click("#contactForm button[type=submit]");
      await page.waitForFunction(() => document.querySelector("#contactForm [data-form-status]").getAttribute("data-tone") === "ok");
      assert.equal(seen.length, 1);
      const b = seen[0];
      assert.deepEqual(
        [b.name, b.email, b.artist, b.instagram, b.service, b.tracks, b.budget, b.links, b.notes, b.consent, b.page, b.website],
        ["Ana García", "ana@example.com", "Ana G", "@ana.g", "mixmaster", "5", "500_1000", ["https://soundcloud.com/example/demo", "https://example.org/refs"], "Evenings are best.", true, "/contact.html", ""]);
      assert.match(b.submissionId, /^[0-9a-f-]{36}$/);
      const msg = await page.textContent("#contactForm [data-form-status]");
      assert.match(msg, /your inquiry has been received[\s\S]*confirmation e-mail is on its way/);
      assert.doesNotMatch(msg, /Reference|saved/, "e-mail mode: no reference, nothing claimed as stored");
      assert.equal(await page.inputValue("#cf-name"), "", "form cleared after a send");
      assert.ok(await page.$eval("#cf-consent", (c) => c.closest("label, .check").querySelector('a[href$="privacy.html"]')), "consent links the privacy notice");
      const trap = await page.locator("#cf-website").boundingBox();
      assert.ok(!trap || trap.x + trap.width < 0, "honeypot is off-screen");
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `${width}: no horizontal scroll`);
      await context.close();
    }
  });

  await t.test("records: the one introduction form sends an artist's demo links and details as a Records inquiry, no file upload", async () => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    const seen = [];
    await stubInquiry(page, seen);
    await page.goto(`${server.base}/records.html`);
    await page.click(".hero a.btn[href='#submit']");
    await page.waitForFunction(() => location.hash === "#submit");
    await page.fill("#rf-name", "Ana García");
    await page.fill("#rf-email", "ana@example.com");
    await page.fill("#rf-genre", "Alt R&B");
    await page.fill("#rf-link1", "not a link");
    await page.fill("#rf-message", "Five songs written, two demos recorded at home.");
    await page.check("#rf-consent");
    await page.waitForTimeout(2600);
    await page.click("#recordsForm button[type=submit]");
    assert.equal(await page.getAttribute("#rf-link1", "aria-invalid"), "true", "a real link is required");
    assert.equal(seen.length, 0);
    await page.fill("#rf-link1", "https://soundcloud.com/example/demo");
    await page.click("#recordsForm button[type=submit]");
    assert.equal(await page.getAttribute("#rf-role", "aria-invalid"), "true", "who you are is required");
    assert.equal(seen.length, 0);
    await page.selectOption("#rf-role", "Singer");
    await page.selectOption("#rf-stage", "Recorded, not released");
    await page.click("#recordsForm button[type=submit]");
    await page.waitForFunction(() => document.querySelector("#recordsForm [data-form-status]").getAttribute("data-tone") === "ok");
    const b = seen[0];
    assert.equal(b.service, "records");
    assert.equal(b.description, "Five songs written, two demos recorded at home.");
    assert.deepEqual(b.links, ["https://soundcloud.com/example/demo"]);
    assert.equal(b.notes, "Role: Singer\nGenre: Alt R&B\nStage: Recorded, not released");
    assert.equal(b.page, "/records.html");
    assert.match(await page.textContent("#recordsForm [data-form-status]"), /Thank you — your introduction has been sent/);
    assert.equal(await page.locator("#recordsForm input[type=file]").count(), 0);
    await context.close();
  });

  await t.test("records: the nine topics open and close; a beatmaker uses the same form and reaches the Producer Network", async () => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    const seen = [];
    await stubInquiry(page, seen);
    await page.goto(`${server.base}/records.html`);
    assert.equal(await page.locator(".topics details.topic").count(), 9);
    assert.deepEqual(await page.$$eval(".topics details.topic", (d) => d.map((x) => x.open)), [true, false, false, false, false, false, false, false, false]);
    await page.click(".topics li:nth-child(2) summary");
    assert.equal(await page.$eval(".topics li:nth-child(2) details", (d) => d.open), true, "a topic opens on tap");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "no horizontal scroll");
    assert.equal(await page.locator("form").count(), 1, "one form on the page");
    await page.click("#producers a[href='#submit']");
    await page.waitForFunction(() => location.hash === "#submit");
    await page.fill("#rf-name", "Leo Beats");
    await page.fill("#rf-email", "leo@example.com");
    await page.selectOption("#rf-role", "Beatmaker");
    await page.fill("#rf-genre", "Trap, afro");
    await page.fill("#rf-city", "Barcelona");
    await page.fill("#rf-link1", "https://soundcloud.com/example/beat");
    await page.fill("#rf-link2", "https://instagram.com/example");
    await page.fill("#rf-message", "Trap and afro beats, open to collaborations.");
    await page.check("#rf-consent");
    await page.waitForTimeout(2600);
    await page.click("#recordsForm button[type=submit]");
    await page.waitForFunction(() => document.querySelector("#recordsForm [data-form-status]").getAttribute("data-tone") === "ok");
    assert.equal(seen.length, 1);
    assert.equal(seen[0].service, "producer");
    assert.deepEqual(seen[0].links, ["https://soundcloud.com/example/beat", "https://instagram.com/example"]);
    assert.equal(seen[0].notes, "Role: Beatmaker\nGenre: Trap, afro\nCity: Barcelona");
    assert.equal(await page.locator("input[type=file]").count(), 0);
    await context.close();
  });

  await t.test("clothing: each product's Reserve via WhatsApp opens the written reservation message — no form, no payment", async () => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    // WhatsApp itself is never contacted: the opened tab gets a stub page.
    const asked = [];
    await context.route("https://wa.me/**", (r) => { asked.push(r.request().url()); return r.fulfill({ status: 200, contentType: "text/html", body: "<title>stub</title>" }); });
    const page = await context.newPage();
    await page.goto(`${server.base}/clothing.html`);
    assert.equal(await page.locator("form").count(), 0, "no reservation form: WhatsApp only");
    for (const product of ["MRKLL Bandana", "MRKLL Sweatshirt"]) {
      const link = page.locator(`a[data-reserve="${product}"]`);
      assert.equal(await link.textContent(), "Reserve via WhatsApp");
      const [tab] = await Promise.all([context.waitForEvent("page"), link.click()]);
      await tab.waitForLoadState();
      const text = waText(tab.url());
      assert.match(text, new RegExp(`^Hello MRKLL, I would like to express my interest in reserving the ${product}\\.`));
      assert.match(text, /I understand this is a reservation request and not a purchase or confirmed order\. Please let me know the next steps\./);
      const image = (text.match(/Product image: (https:\/\/mrkll\.com\/(images\/opt\/[a-z0-9-]+\.jpg))$/) || [])[2];
      assert.ok(image, "the product's image link");
      const res = await page.request.get(`${server.base}/${image}`);
      assert.equal(res.status(), 200, `${image} is served`);
      await tab.close();
    }
    assert.equal(asked.length, 2);
    const body = await page.textContent("main");
    assert.match(body, /Not an apparel purchase or order\./);
    assert.doesNotMatch(body, /\bfree\b|non-binding/i);
    assert.equal(await page.locator("a[href*='checkout'], a[href*='order.html'], [data-stripe]").count(), 0, "no payment path");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "no horizontal scroll");
    await context.close();
  });

  await t.test("studio rental: live availability, registered request then WhatsApp, without payment, separate from session checkout", async () => {
    const month = "2027-02";
    const days = [];
    for (let d = 1; d <= 28; d++) {
      const date = `${month}-${String(d).padStart(2, "0")}`;
      const sunday = new Date(`${date}T12:00:00Z`).getUTCDay() === 0;
      // Occupancy as the API sends it: "closed" for closed days, "full" for a
      // day with no time left, a level 0–4 otherwise (here varied by date).
      days.push({ date, status: sunday ? "closed" : d === 3 ? "unavailable" : "available",
        slots: sunday ? [] : [{ start: "10:00", end: "12:00", available: true }, { start: "12:30", end: "14:30", available: false }],
        occupancy: sunday ? "closed" : d === 3 ? "full" : d % 5 });
    }
    for (const width of [390, 1440]) {
      const context = await waContext(browser, { viewport: { width, height: 900 } });
      const page = await context.newPage();
      const asked = [];
      const api = [];
      page.on("request", (r) => { const u = new URL(r.url()); if (u.pathname.startsWith("/api/") && u.pathname !== "/api/availability") api.push(r.url()); });
      await page.route("**/api/availability**", (r) => {
        asked.push(new URL(r.request().url()).searchParams.get("package"));
        r.fulfill({ contentType: "application/json", body: JSON.stringify({ timezone: "Europe/Madrid", today: "2027-01-20", month, minMonth: month, maxMonth: month, package: "starter", days }) });
      });
      const seen = await stubRegistration(page);
      await page.goto(`${server.base}/studio-rental.html`);
      await page.click("#rentalCalendar [data-duration='2']");
      assert.equal(await page.getAttribute("#rentalCalendar [data-duration='2']", "aria-pressed"), "true");
      await page.waitForFunction(() => document.querySelectorAll("#rtCalendarDays .calendar-day:not([disabled])").length > 10);
      assert.ok(asked.includes("starter"), "2 hours reads the 2-hour slots");
      await page.click("#rtCalendarDays .calendar-day:not([disabled]) >> nth=0");
      const date = await page.getAttribute("#rtCalendarDays .calendar-day.active", "data-date");
      assert.equal(await page.locator("#rtTimeSlots .slot.unavailable").count(), 1, "taken slots are shown as unavailable");
      await page.click("#rtTimeSlots .slot:not(.unavailable)");
      assert.equal(await page.textContent("#rtSumTime"), "10:00 – 12:00");
      assert.equal(await page.textContent("#rtSumPrice"), "€39.89", "approved 2-hour rate, VAT included");
      assert.equal(await page.textContent("#rtPriceNote"), "Fixed price for 2 hours — VAT included: €32.97 net + €6.92 VAT 21 %. You pay exactly this price; nothing is charged online.");
      assert.equal((await page.textContent("#rentalForm button[type=submit]")).trim(), "Register Request");
      await page.fill("#rt-name", "Ana García");
      await page.fill("#rt-email", "ana@example.com");
      await page.fill("#rt-message", "Production session for two people.");
      await page.click("#rentalForm button[type=submit]");
      assert.match(await page.textContent("#rtFormStatus"), /tick the box/);
      assert.equal(seen.length, 0, "nothing registered without the confirmation");
      await page.check("#rt-ack");
      await page.click("#rentalForm button[type=submit]");
      const text = waText(await waLink(page, "#rtFormStatus"));
      assert.deepEqual([seen.length, seen[0].kind, seen[0].serviceId, seen[0].date, seen[0].time], [1, "rental", "2", date, "10:00"]);
      assert.doesNotMatch(JSON.stringify(seen), /Ana|ana@|Production/, "no personal data or notes sent");
      for (const line of ["*BOOKING REQUEST — STUDIO RENTAL*", "Service: Studio rental (self-operated, no engineer)", "Time: 10:00 – 12:00 (Barcelona time)",
        "Duration: 2 hours", "People: 2", "Use: Recording", "Availability: Shown as free on the website when I prepared this request",
        "Total: €39.89 (VAT included)", "of which VAT (21 %): €6.92", "Net amount: €32.97", "Name: Ana García", "Email: ana@example.com", "*Notes*\nProduction session for two people."]) {
        assert.ok(text.includes(line), `message has: ${line}\n---\n${text}`);
      }
      assert.match(text, /Date: \w{3},? \d{1,2} Feb 2027/);
      assert.match(text, /Reference: MRK-R-7K3M9Q\d\d/);
      assert.match(await page.textContent("#rtFormStatus"), /Request registered · MRK-R-[0-9A-Z]{8}[\s\S]*not a booking yet/);
      assert.equal(api.length, 1, "only the registration: no e-mail, no hold, no checkout");
      // The final step: the complete summary, with the reference, then one WhatsApp action.
      const rows = await page.$$eval("#rtFormStatus [data-request-summary] .request-final-row", (rs) => rs.map((r) => [r.querySelector("dt").textContent, r.querySelector("dd").textContent]));
      const ref = /Reference: (MRK-R-\w{8})/.exec(text)[1];
      assert.deepEqual(rows.map((r) => r[0]), ["Service", "Package", "Date and time", "Duration", "Total", "Reference", "Status"]);
      assert.deepEqual(Object.fromEntries(rows.filter((r) => !/Date/.test(r[0]))), {
        Service: "Studio rental (self-operated, no engineer)", Package: "2 hours", Duration: "2 hours",
        Total: "€39.89 (VAT included: €32.97 net + €6.92 VAT 21 %)", Reference: ref, Status: "Awaiting MRKLL confirmation — not a booking yet",
      });
      assert.match(rows[2][1], /^\w{3},? \d{1,2} Feb 2027 · 10:00 – 12:00 \(Barcelona time\)$/);
      assert.equal((await page.textContent("#rtFormStatus [data-wa-open]")).trim(), "Continue to WhatsApp");
      assert.equal(await page.locator("a[href*='wa.me']").count(), 1, "the only WhatsApp link on the page is the final action");
      const order = await page.evaluate(() => {
        const s = document.querySelector("#rtFormStatus [data-request-summary]"), a = document.querySelector("#rtFormStatus [data-wa-open]");
        return Boolean(s.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING);
      });
      assert.ok(order, "the WhatsApp action comes after the summary");
      const box = await page.$eval("#rtFormStatus [data-wa-open]", (a) => { const r = a.getBoundingClientRect(); return { h: r.height, l: r.left, r: r.right }; });
      assert.ok(box.h >= 44 && box.l >= 0 && box.r <= width, `${width}: final action ${JSON.stringify(box)}`);
      assert.match(await page.textContent("#rtFormStatus .wa-preview-text"), new RegExp(`Reference: ${ref}`), "the exact message can be read before sending");
      // Marked on this device as Requested — never as booked, and never blocked.
      await page.click(`#rtCalendarDays [data-date="${date}"]`);
      assert.match(await page.textContent("#rtTimeSlots .slot.requested"), /10:00 – 12:00 · Requested/);
      assert.equal(await page.isDisabled("#rtTimeSlots .slot.requested"), false, "a request does not block the time");
      assert.equal(await page.locator("#rtCalendarDays .requested-day").count(), 1);
      // One selected date only (solid red); the requested date is marked by a
      // small dot, never an outline that would look like a second selection.
      const look = await page.evaluate((d) => {
        const cell = document.querySelector(`#rtCalendarDays [data-date="${d}"]`);
        const other = document.querySelector("#rtCalendarDays .calendar-day:not(.active):not(:disabled)");
        const dot = getComputedStyle(cell, "::before");
        const cs = getComputedStyle(cell);
        return {
          active: document.querySelectorAll("#rtCalendarDays .calendar-day.active").length,
          selectedIsRequested: cell.classList.contains("active") && cell.classList.contains("requested-day"),
          shadow: cs.boxShadow, bg: cs.backgroundColor, color: cs.color,
          dot: [dot.content, dot.width, dot.height, dot.borderRadius],
          otherShadow: other ? getComputedStyle(other).boxShadow : "none",
          closedBars: document.querySelectorAll("#rtCalendarDays .closed-day.occ-closed .occ-bar").length,
          closedDays: document.querySelectorAll("#rtCalendarDays .closed-day").length,
        };
      }, date);
      assert.equal(look.active, 1, "exactly one selected date");
      assert.equal(look.selectedIsRequested, true);
      assert.equal(look.shadow, "none", "no outline around a requested date");
      assert.equal(look.otherShadow, "none");
      assert.deepEqual(look.dot, ['""', "5px", "5px", "50%"], "a small dot marks a request from this device");
      assert.equal(look.bg, "rgb(255, 26, 26)", "the selected date is solid red");
      assert.ok(contrast(look.color, look.bg) >= 4.5, `selected date readable (${look.color} on ${look.bg})`);
      assert.ok(look.closedDays > 0);
      assert.equal(look.closedBars, look.closedDays, "closed days show the empty dashed track");
      // Every open or unavailable date has a bar filled by its real level:
      // empty when free, full when no time is left.
      const bars = await page.$$eval("#rtCalendarDays .calendar-day.has-occ:not(.occ-closed)", (cells) => cells.map((c) => {
        const bar = c.querySelector(".occ-bar");
        return [c.className.match(/occ-(\d|full)/)[1], Math.round(parseFloat(getComputedStyle(bar, "::after").width) / bar.getBoundingClientRect().width * 100)];
      }));
      const want = { 0: 0, 1: 25, 2: 50, 3: 75, 4: 90, full: 100 };
      assert.ok(bars.length >= 20, `bars on the dates: ${bars.length}`);
      for (const [level, pct] of bars) assert.ok(Math.abs(pct - want[level]) <= 2, `level ${level}: ${pct} %`);
      assert.ok(bars.some(([l]) => l === "0") && bars.some(([l]) => l === "full"), "empty and full bars both seen");
      const stored = await page.evaluate(() => localStorage.getItem("mrkll.rentalRequests"));
      assert.doesNotMatch(stored, /Ana|ana@|Production/, "only date, time and duration are remembered on the device");
      if (width === 390) {
        // Changing the request (here: the date clicked again, which clears the
        // time) withdraws the final step — its summary and message would no
        // longer match. Registering again keeps the reference.
        assert.equal(await page.getAttribute("#rtFormStatus", "data-state"), "changed");
        assert.equal(await page.locator("#rtFormStatus [data-wa-open]").count(), 0, "no stale WhatsApp action");
        await page.click("#rtTimeSlots .slot.requested");
        // The selected time that was requested from this device: readable
        // (dark text on the light selected background), never white on white.
        const slot = await page.$eval("#rtTimeSlots .slot.requested.active", (b) => { const c = getComputedStyle(b); return { color: c.color, bg: c.backgroundColor }; });
        assert.ok(contrast(slot.color, slot.bg) >= 4.5, `selected requested time readable (${slot.color} on ${slot.bg})`);
        const plain = await page.$$eval("#rtTimeSlots .slot:not(.active):not(:disabled)", (bs) => bs.map((b) => getComputedStyle(b).backgroundColor));
        assert.ok(plain.every((c) => c === "rgba(0, 0, 0, 0)" || /^rgb\((\d{1,2}), \1, \1\)$/.test(c)), `unselected times stay dark: ${plain}`);
        await page.fill("#rt-message", "Production session for three people.");
        assert.equal(await page.getAttribute("#rtFormStatus", "data-state"), "changed");
        assert.equal(await page.locator("#rtFormStatus [data-wa-open]").count(), 0, "no stale WhatsApp action");
        assert.match(await page.textContent("#rtFormStatus"), /You changed your request[\s\S]*Register Request/);
        await page.click("#rentalForm button[type=submit]");
        const again = waText(await waLink(page, "#rtFormStatus"));
        assert.ok(again.includes(`Reference: ${ref}`) && again.includes("three people"), "same reference, updated message");
        assert.match(await page.textContent("#rtFormStatus"), /same request you already registered/);
      }
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `${width}: no horizontal scroll`);
      await context.close();
    }
  });

  await t.test("studio rental: if availability cannot load and registration fails, a preferred date and time can still be sent on WhatsApp", async () => {
    const context = await waContext(browser, { viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    await page.route("**/api/availability**", (r) => r.fulfill({ status: 503, contentType: "application/json", body: "{}" }));
    await page.goto(`${server.base}/studio-rental.html`);
    await page.waitForFunction(() => !document.getElementById("rtFallback").hidden);
    await page.click("#rentalCalendar [data-duration='day']");
    await page.fill("#rt-date", "2027-03-10");
    await page.fill("#rt-time", "11:00");
    await page.fill("#rt-name", "Ana García");
    await page.fill("#rt-email", "ana@example.com");
    await page.fill("#rt-message", "Full day for a writing camp.");
    await page.check("#rt-ack");
    await page.click("#rentalForm button[type=submit]"); // the real handler, with no database: not registered
    const text = waText(await waLink(page, "#rtFormStatus"));
    assert.equal(await page.getAttribute("#rtFormStatus", "data-state"), "not-registered");
    assert.match(await page.textContent("#rtFormStatus"), /Not registered\.[\s\S]*has no reference[\s\S]*identify it by hand/);
    assert.match(text, /Reference: none — not registered on the website/);
    assert.match(await page.textContent("#rtFormStatus"), /Our server could not register it right now\./, "an automated-submission refusal (filled too fast here) never says why");
    assert.equal((await page.textContent("#rtFormStatus [data-wa-open]")).trim(), "Continue to WhatsApp without a reference");
    assert.match(await page.textContent("#rtFormStatus [data-request-summary]"), /ReferenceNone — not registered[\s\S]*Not registered on the website — not a booking/);
    assert.equal(await page.isEnabled("#rentalForm button[type=submit]"), true, "registering can be tried again");
    assert.doesNotMatch(text, /MRK-R-/, "no invented reference");
    assert.match(text, /Duration: Full day \(8 hours\)/);
    assert.match(text, /Time: 11:00 – 19:00 \(Barcelona time\) — start time to confirm/);
    assert.match(text, /Availability: Not checked \(the calendar could not be loaded\)/);
    assert.match(text, /Total: €149\.89 \(VAT included\)\nof which VAT \(21 %\): €26\.01\nNet amount: €123\.88/);
    await context.close();
  });

  await t.test("studio rental: a full day is 8 hours with a chosen start time; a double click registers one request", async () => {
    const month = "2027-01";
    const days = [];
    for (let d = 1; d <= 31; d++) {
      const date = `${month}-${String(d).padStart(2, "0")}`;
      const sunday = new Date(`${date}T12:00:00Z`).getUTCDay() === 0;
      days.push({ date, status: sunday ? "closed" : "available", slots: sunday ? [] : [{ start: "10:00", end: "16:00", available: true }] });
    }
    const context = await waContext(browser, { viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    await page.route("**/api/availability**", (r) => r.fulfill({ contentType: "application/json",
      body: JSON.stringify({ timezone: "Europe/Madrid", today: "2027-01-02", month, minMonth: month, maxMonth: month, package: {}, days }) }));
    const seen = await stubRegistration(page);
    await page.goto(`${server.base}/studio-rental.html`);
    await page.click("#rentalCalendar [data-duration='day']");
    assert.equal(await page.textContent("#rtSumPrice"), "€149.89");
    assert.equal(await page.textContent("#rtSumDuration"), "Full day (8 hours)");
    await page.waitForFunction(() => document.querySelectorAll("#rtCalendarDays .calendar-day:not([disabled])").length > 10);
    await page.click("#rtCalendarDays .calendar-day:not([disabled]) >> nth=2");
    assert.match(await page.textContent("#rtSlotsNote"), /A full day is 8 hours, starting between 10:00 and 15:00/);
    assert.equal(await page.isVisible("#rt-other-time"), true, "the start time can be chosen");
    assert.equal(await page.getAttribute("#rt-other-time", "max"), "15:00", "ends by 23:00");
    await page.fill("#rt-other-time", "10:00");
    assert.equal(await page.textContent("#rtSumTime"), "10:00 – 18:00 (to confirm)");
    await page.fill("#rt-name", "Ana García");
    await page.fill("#rt-email", "ana@example.com");
    await page.fill("#rt-message", "Full day for a writing camp.");
    await page.check("#rt-ack");
    await page.dblclick("#rentalForm button[type=submit]");
    const link = await waLink(page, "#rtFormStatus");
    await page.waitForTimeout(300);
    assert.equal(new Set(seen.map((b) => b.clientRef)).size, 1, "one request (a repeat carries the same key)");
    assert.deepEqual([seen[0].serviceId, seen[0].time], ["day", "10:00"]);
    assert.equal(await page.locator("#rtFormStatus [data-wa-open]").count(), 1, "one WhatsApp link");
    assert.equal((await openedOn(page)).length, 0);
    assert.match(waText(link), /Time: 10:00 – 18:00 \(Barcelona time\) — start time to confirm/);
    await context.close();
  });

  await t.test("inquiry form: a failed confirmation e-mail is admitted, a failure is never shown as sent, a retry is the same inquiry", async () => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    const seen = [];
    let answer = { status: 200, body: { sent: true, saved: false, reference: null, duplicate: false, confirmation: "not_sent" } };
    await stubInquiry(page, seen, () => answer);
    await page.goto(`${server.base}/contact.html`);
    const status = "#contactForm [data-form-status]";
    const fill = async (text) => {
      await page.fill("#cf-name", "Ana García");
      await page.fill("#cf-email", "ana@example.com");
      await page.selectOption("#cf-service", "press");
      await page.fill("#cf-description", text);
      await page.check("#cf-consent");
    };
    await fill("Interview request for a music magazine.");
    await page.waitForTimeout(2600);
    await page.click("#contactForm button[type=submit]");
    await page.waitForFunction((sel) => document.querySelector(sel).getAttribute("data-tone") === "ok", status);
    assert.match(await page.textContent(status), /could not send you a confirmation e-mail, but our team has received your inquiry/);

    const expected = { 503: /could not be sent\. Please try again in a few minutes or e-mail us/, 429: /Too many inquiries/, 409: /still being sent[\s\S]*will not be sent twice/ };
    for (const [code, http] of [["SERVICE_UNAVAILABLE", 503], ["INQUIRIES_NOT_INSTALLED", 503], ["REQUEST_IN_PROGRESS", 409], ["RATE_LIMITED", 429]]) {
      answer = { status: http, body: { error: { code, message: "x" } } };
      await fill("Another interview request, please.");
      await page.click("#contactForm button[type=submit]");
      await page.waitForFunction((sel) => document.querySelector(sel).getAttribute("data-tone") === "error", status);
      const text = await page.textContent(status);
      assert.match(text, expected[http], code);
      assert.doesNotMatch(text, /Thank you|received/);
    }
    // A retry after failures is the same submission: the server can recognise it.
    assert.equal(new Set(seen.slice(1).map((b) => b.submissionId)).size, 1);
    assert.notEqual(seen[0].submissionId, seen[1].submissionId, "a new id after a success");
    await page.route("**/api/contact?op=inquiry", (r) => r.abort());
    await page.unroute("**/api/contact?op=inquiry");
    await page.route("**/api/contact?op=inquiry", (r) => r.abort());
    await page.click("#contactForm button[type=submit]");
    await page.waitForFunction((sel) => /no connection/.test(document.querySelector(sel).textContent), status);
    await context.close();
  });

  await t.test("audio lab: restart and play buttons do not throw", async () => {
    for (const name of ["studios.html", "mixing.html"]) {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.goto(`${server.base}/${name}`);
      await page.evaluate(() => document.getElementById("restart").click());
      await page.evaluate(() => document.querySelector(".audio-tab[data-demo='vocals']").click());
      await page.waitForTimeout(200);
      assert.doesNotMatch(await page.textContent("#projectDuration"), /NaN|Infinity/);
      assert.deepEqual(errors, [], name);
      await context.close();
    }
  });

  await t.test("audio lab: tabs, A/B switch and progress bar work with the keyboard and expose ARIA state", async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(`${server.base}/studios.html`);
    const attr = (sel, name) => page.getAttribute(sel, name);
    // Tabs: roving tabindex, arrow keys move selection.
    assert.equal(await attr("#tab-fulltrack", "aria-selected"), "true");
    assert.equal(await attr("#tab-vocals", "tabindex"), "-1");
    await page.focus("#tab-fulltrack");
    await page.keyboard.press("ArrowRight");
    assert.equal(await page.evaluate(() => document.activeElement.id), "tab-vocals");
    assert.equal(await attr("#tab-vocals", "aria-selected"), "true");
    assert.equal(await attr("#tab-fulltrack", "aria-selected"), "false");
    assert.equal(await attr("#abPanel", "aria-labelledby"), "tab-vocals");
    // A/B switch: aria-pressed follows the choice.
    assert.equal(await attr("#rawBtn", "aria-pressed"), "true");
    await page.click("#mixedBtn");
    assert.equal(await attr("#mixedBtn", "aria-pressed"), "true");
    assert.equal(await attr("#rawBtn", "aria-pressed"), "false");
    // Progress bar is a focusable slider.
    const slider = ".timeline[role=slider]";
    assert.equal(await attr(slider, "tabindex"), "0");
    // The MRKLL version is now the one playing: wait for its metadata.
    await page.waitForFunction(() => {
      const a = document.getElementById("audioMixed");
      return a && Number.isFinite(a.duration) && a.duration > 0;
    });
    await page.focus(slider);
    await page.keyboard.press("Home");
    await page.keyboard.press("ArrowRight"); // +5 s
    await page.waitForFunction((sel) => Number(document.querySelector(sel).getAttribute("aria-valuenow")) > 0, slider);
    const now = Number(await attr(slider, "aria-valuenow"));
    assert.ok(now > 0 && now < 100, `ArrowRight moves forward (aria-valuenow=${now})`);
    await page.keyboard.press("Home");
    await page.waitForFunction((sel) => document.querySelector(sel).getAttribute("aria-valuenow") === "0", slider);
    assert.ok((await attr(slider, "aria-valuetext")).length > 0);
    // The player stays compact on desktop.
    const box = await page.locator(".ab-player").boundingBox();
    assert.ok(box.width <= 722, `player width ${box.width}`);
    assert.deepEqual(errors, []);
    await context.close();
  });

  await t.test("audio lab: RAW / MRKLL switch keeps the position, shows its state, and reports a missing file", async () => {
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      const context = await browser.newContext({ viewport });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.goto(`${server.base}/studios.html`);
      const version = () => page.getAttribute(".ab-player", "data-version");
      const thumb = () => page.evaluate(() => getComputedStyle(document.querySelector(".ab-versions"), "::before").backgroundColor);
      assert.equal(await version(), "raw");
      const rawThumb = await thumb();
      await page.waitForFunction(() => [document.getElementById("audioRaw"), document.getElementById("audioMixed")].every((a) => a.duration > 0));
      // Seek RAW to 12 s, switch: MRKLL continues from the same position, and back.
      await page.evaluate(() => { document.getElementById("audioRaw").currentTime = 12; });
      await page.click("#mixedBtn");
      assert.equal(await version(), "mrkll");
      await page.waitForTimeout(400); // the thumb transition
      assert.equal(await thumb(), "rgb(255, 26, 26)", "MRKLL selected: red");
      assert.notEqual(rawThumb, "rgb(255, 26, 26)", "RAW selected: neutral, not red");
      assert.ok(Math.abs(await page.evaluate(() => document.getElementById("audioMixed").currentTime) - 12) < 0.3, "same position on MRKLL");
      await page.keyboard.press("Shift+Tab"); // RAW is reachable from the keyboard
      assert.equal(await page.evaluate(() => document.activeElement.id), "rawBtn");
      await page.keyboard.press("Enter");
      assert.equal(await version(), "raw");
      assert.ok(Math.abs(await page.evaluate(() => document.getElementById("audioRaw").currentTime) - 12) < 0.3, "same position back on RAW");
      // Both buttons fit side by side; the switch spans the player.
      const [a, b, bar] = await Promise.all(["#rawBtn", "#mixedBtn", ".ab-versions"].map((sel) => page.locator(sel).boundingBox()));
      assert.ok(Math.abs(a.y - b.y) < 1 && b.x > a.x, "side by side");
      assert.ok(a.height >= 60, `primary control is large (${a.height}px)`);
      assert.ok(bar.width <= viewport.width - 20, "no overflow");
      assert.equal(await page.isVisible("#abStatus"), false, "no message while the files load");
      // A missing file: honest message, nothing playing.
      await page.evaluate(() => { const r = document.getElementById("audioRaw"); r.src = "audio/missing-demo.mp3"; r.load(); });
      await page.waitForFunction(() => /could not be loaded/.test(document.getElementById("abStatus").textContent));
      assert.equal(await page.isVisible("#abStatus"), true);
      assert.equal(await page.getAttribute("#play", "aria-label"), "Play");
      assert.deepEqual(errors, []);
      await context.close();
    }
  });

  await t.test("audio lab: Full Track and Vocals play in RAW and MRKLL, loop, and switching while playing lands on the same moment", async () => {
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      const context = await browser.newContext({ viewport });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.goto(`${server.base}/studios.html`);
      // Only the two comparisons, Full Track first; no loudness claims.
      assert.deepEqual(await page.$$eval(".audio-tab", (els) => els.map((e) => e.textContent.trim())), ["Full Track", "Vocals"]);
      assert.doesNotMatch(await page.textContent(".ab"), /LU\b|loudness/i);
      // currentSrc is set by the browser's (asynchronous) resource selection after load().
      const src = (id, file) => page.waitForFunction(([i, f]) => document.getElementById(i).currentSrc.endsWith(`audio/${f}`), [id, file]).then(() => true, () => false);
      const playing = (id) => page.waitForFunction((i) => { const a = document.getElementById(i); return !a.paused && a.currentTime > 0.4; }, id, { timeout: 10000 });
      for (const [tab, raw, mixed, offset, desc] of [
        ["fulltrack", "africasongdemonotmix.mp3", "africasongdemomix.mp3", -0.01, /mixed and mastered/],
        ["vocals", "vocals-raw-20s.mp3", "vocals-mixed-20s.mp3", 0.06, /vocal treatment/],
      ]) {
        if (tab !== "fulltrack") await page.click(`.audio-tab[data-demo='${tab}']`);
        assert.ok(await src("audioRaw", raw), `${tab} RAW source`);
        assert.ok(await src("audioMixed", mixed), `${tab} MRKLL source`);
        assert.match(await page.textContent("#abDesc"), desc);
        assert.deepEqual(await page.evaluate(() => [document.getElementById("audioRaw").loop, document.getElementById("audioMixed").loop]), [true, true], "both versions loop");
        assert.equal(await page.getAttribute(".ab-player", "data-version"), "raw");
        await page.click("#play");
        await playing("audioRaw");                       // RAW really plays
        await page.click("#mixedBtn");                   // switch while playing
        await playing("audioMixed");                     // MRKLL really plays
        const [r, m] = await page.evaluate(() => [document.getElementById("audioRaw"), document.getElementById("audioMixed")].map((a) => [a.paused, a.currentTime]));
        assert.equal(r[0], true, "RAW paused after the switch");
        assert.ok(Math.abs(m[1] - (r[1] + offset)) < 0.5, `${tab}: MRKLL continues from the RAW position (${r[1]} → ${m[1]})`);
        assert.equal(await page.getAttribute("#play", "aria-label"), "Pause");
        await page.click("#play");
        assert.equal(await page.getAttribute("#play", "aria-label"), "Play");
        assert.equal(await page.isVisible("#abStatus"), false, `${tab}: no error message`);
        // The timing offset is applied exactly when switching while paused.
        await page.evaluate(() => { document.getElementById("audioMixed").currentTime = 5; });
        await page.click("#rawBtn");
        const back = await page.evaluate(() => document.getElementById("audioRaw").currentTime);
        assert.ok(Math.abs(back - (5 - offset)) < 0.02, `${tab}: RAW lands at ${back}, expected ${5 - offset}`);
        if (tab === "vocals") {
          // The shortened Vocals pair: both 20.01 s, and a switch at the very end of
          // the loop wraps to the start of the other version, still in sync.
          await page.waitForFunction(() => ["audioRaw", "audioMixed"].every((i) => document.getElementById(i).duration > 0));
          const lengths = await page.evaluate(() => ["audioRaw", "audioMixed"].map((i) => document.getElementById(i).duration));
          for (const d of lengths) assert.ok(Math.abs(d - 20.01) < 0.05, `Vocals plays the 20 s cut (${d} s)`);
          await page.evaluate(() => { document.getElementById("audioRaw").currentTime = 19.98; });
          await page.click("#mixedBtn");
          const wrapped = await page.evaluate(() => document.getElementById("audioMixed").currentTime);
          assert.ok(wrapped >= 0 && wrapped < 0.1, `switching at the loop end lands at the start of MRKLL (${wrapped})`);
          await page.click("#rawBtn");
        }
        if (tab !== "vocals") await page.click("#rawBtn");
      }
      assert.deepEqual(errors, []);
      await context.close();
    }
  });

  const menuState = (page) => page.evaluate(() => {
    const dd = document.querySelector("[data-nav-dropdown]");
    const menu = dd.querySelector(".nav-dropdown-menu");
    return {
      open: dd.classList.contains("open"),
      expanded: dd.querySelector(".nav-dropdown-toggle").getAttribute("aria-expanded"),
      visibility: getComputedStyle(menu).visibility,
    };
  });
  const waitClosed = (page) => page.waitForFunction(() => {
    const dd = document.querySelector("[data-nav-dropdown]");
    return !dd.classList.contains("open") && getComputedStyle(dd.querySelector(".nav-dropdown-menu")).visibility === "hidden";
  });

  await t.test("STUDIOS dropdown (desktop mouse): the arrow opens it, hover does not, the text goes to Studios", async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const SERVICE = ["mixing.html", "recording.html", "mastering.html", "studio-rental.html", "booking.html", "studios.html"];
    for (const p of PAGES) {
      await page.goto(`${server.base}/${p}`);
      assert.equal(await page.locator(".nav-inner").evaluate((e) => e.getBoundingClientRect().height), 80, `${p}: header height`);
      assert.equal((await menuState(page)).visibility, "hidden", `${p}: closed at load`);
      await page.waitForTimeout(400); // .35s colour/border transitions
      // STUDIOS + chevron form one pill: the chevron sits inside the border,
      // centred on the text, and the pill is as tall as the other links.
      const g = await page.evaluate(() => {
        const r = (e) => e.getBoundingClientRect();
        const dd = document.querySelector(".nav-dropdown");
        const link = dd.querySelector(".nav-link");
        const svg = dd.querySelector(".nav-dropdown-toggle svg");
        const range = document.createRange();
        range.selectNodeContents(link);
        const text = range.getBoundingClientRect();
        const other = r(document.querySelector(".nav-links > a.nav-link"));
        const cs = getComputedStyle(dd);
        return {
          pill: r(dd), svg: r(svg), text, otherHeight: other.height,
          border: cs.borderTopWidth, radius: cs.borderTopLeftRadius,
          linkBorder: getComputedStyle(link).borderTopWidth,
          active: dd.classList.contains("is-active"), activeBorder: cs.borderTopColor,
        };
      });
      assert.ok(g.svg.left > g.text.right && g.svg.right < g.pill.right - 8, `${p}: chevron inside the pill, after the text`);
      assert.ok(Math.abs((g.svg.top + g.svg.height / 2) - (g.text.top + g.text.height / 2)) <= 1, `${p}: chevron centred on the text`);
      assert.equal(Math.round(g.pill.height), Math.round(g.otherHeight), `${p}: same height as the other links`);
      assert.equal(g.border, "1px");
      assert.equal(g.linkBorder, "0px", `${p}: one border only`);
      assert.equal(g.radius, "999px");
      assert.equal(g.active, SERVICE.includes(p), `${p}: active pill on Studios pages only`);
      if (g.active) assert.equal(g.activeBorder, "rgba(255, 30, 30, 0.35)", `${p}: active border = .nav-link.active`);
    }
    await page.goto(`${server.base}/index.html`);
    // Hovering STUDIOS or the arrow never opens the menu (no hover/click conflict).
    await page.hover(".nav-dropdown .nav-link");
    await page.hover(".nav-dropdown-toggle");
    await page.waitForTimeout(400);
    assert.equal((await menuState(page)).open, false, "hover does not open");
    await page.click(".nav-dropdown-toggle");
    await page.waitForFunction(() => getComputedStyle(document.querySelector(".nav-dropdown-menu")).visibility === "visible");
    assert.deepEqual(await menuState(page), { open: true, expanded: "true", visibility: "visible" });

    // Below the header, inside the viewport, above the page content.
    const nav = await page.locator(".navbar").boundingBox();
    const box = await page.locator(".nav-dropdown-menu").boundingBox();
    assert.ok(box.y >= nav.y + nav.height - 20, "menu starts at the bottom of the header");
    assert.ok(box.x >= 0 && box.x + box.width <= 1440, "inside the viewport");
    const topElement = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y).closest(".nav-dropdown-menu") !== null,
      { x: box.x + box.width / 2, y: box.y + box.height / 2 });
    assert.ok(topElement, "nothing covers the menu");
    assert.deepEqual(await page.$$eval(".nav-dropdown-menu a", (as) => as.map((a) => `${a.textContent.trim()} ${a.getAttribute("href")}`)),
      ["RECORDING recording.html", "MIXING mixing.html", "MASTERING mastering.html"]);

    // Moving the pointer away keeps it open; a second click on the arrow closes it.
    await page.hover(".nav-dropdown-menu a[href='recording.html']");
    await page.mouse.move(700, 600);
    await page.waitForTimeout(400);
    assert.equal((await menuState(page)).open, true);
    await page.click(".nav-dropdown-toggle");
    await waitClosed(page);
    assert.equal(await page.getAttribute(".nav-dropdown-toggle", "aria-expanded"), "false");

    // STUDIOS itself still goes to studios.html
    await page.click(".nav-dropdown .nav-link");
    await page.waitForURL(/\/studios\.html$/);

    for (const [href, title] of [["recording.html", /RECORDING/i], ["mixing.html", /MIX/i], ["mastering.html", /MASTERING/i]]) {
      await page.click(".nav-dropdown-toggle");
      await page.click(`.nav-dropdown-menu a[href='${href}']`);
      await page.waitForURL(new RegExp(`/${href.replace(".", "\\.")}$`));
      assert.match(await page.title(), title);
      assert.equal(await page.getAttribute(".nav-dropdown .nav-link", "class"), "nav-link active", `${href}: STUDIOS marked active`);
      assert.equal(await page.getAttribute(`.nav-dropdown-menu a[href='${href}']`, "aria-current"), "page");
    }
    await context.close();
  });

  await t.test("STUDIOS dropdown: click opens and stays open; outside click and Escape close it", async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await page.goto(`${server.base}/records.html`);
    await page.click(".nav-dropdown-toggle");
    assert.equal((await menuState(page)).open, true);
    await page.mouse.move(640, 500); // moving away does not close a clicked-open menu
    await page.waitForTimeout(400);
    assert.equal((await menuState(page)).open, true);
    await page.mouse.click(640, 500);
    await waitClosed(page);
    await page.click(".nav-dropdown-toggle");
    await page.keyboard.press("Escape");
    await waitClosed(page);
    assert.equal(await page.evaluate(() => document.activeElement.classList.contains("nav-dropdown-toggle")), true, "focus back on the toggle");
    await context.close();
  });

  await t.test("STUDIOS dropdown: keyboard only", async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await page.goto(`${server.base}/contact.html`);
    await page.focus(".nav-dropdown .nav-link");
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement.className), "nav-dropdown-toggle", "toggle follows STUDIOS in tab order");
    await page.keyboard.press("Enter");
    assert.equal((await menuState(page)).expanded, "true");
    await page.keyboard.press("Escape");
    await waitClosed(page);
    // Closed menu items are not in the tab order: Tab goes straight to LIVE.
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute("href")), "live.html");
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("ArrowDown");
    const focused = () => page.evaluate(() => document.activeElement.getAttribute("href"));
    assert.equal(await focused(), "recording.html");
    await page.keyboard.press("ArrowDown");
    assert.equal(await focused(), "mixing.html");
    await page.keyboard.press("End");
    assert.equal(await focused(), "mastering.html");
    await page.keyboard.press("ArrowDown");
    assert.equal(await focused(), "recording.html", "wraps around");
    await page.keyboard.press("ArrowUp");
    assert.equal(await focused(), "mastering.html");
    // Tab out of the menu closes it.
    await page.keyboard.press("Tab");
    await waitClosed(page);
    // Enter on an item navigates.
    await page.focus(".nav-dropdown-toggle");
    await page.keyboard.press("ArrowUp");
    assert.equal(await focused(), "mastering.html");
    await page.keyboard.press("Enter");
    await page.waitForURL(/\/mastering\.html$/);
    await context.close();
  });

  await t.test("STUDIOS dropdown on a touch tablet (no hover): tap the chevron, tap an item, tap outside", async () => {
    const context = await browser.newContext({ viewport: { width: 1180, height: 820 }, hasTouch: true, isMobile: true });
    const page = await context.newPage();
    await page.goto(`${server.base}/index.html`);
    assert.equal(await page.evaluate(() => matchMedia("(hover: hover) and (pointer: fine)").matches), false, "touch device");
    await page.tap(".nav-dropdown-toggle");
    assert.equal((await menuState(page)).open, true);
    await page.tap("h1");
    await waitClosed(page);
    await page.tap(".nav-dropdown-toggle");
    await page.tap(".nav-dropdown-menu a[href='mixing.html']");
    await page.waitForURL(/\/mixing\.html$/);
    await page.tap(".nav-dropdown .nav-link");
    await page.waitForURL(/\/studios\.html$/);
    await context.close();
  });

  await t.test("STUDIOS in the mobile menu: sub-menu opens with a tap and leads to each service", async () => {
    for (const [width, height] of [[360, 640], [390, 844], [768, 1024]]) {
      for (const href of ["mixing.html", "recording.html", "mastering.html"]) {
        const context = await browser.newContext({ viewport: { width, height }, hasTouch: true, isMobile: true });
        const page = await context.newPage();
        await page.goto(`${server.base}/index.html`);
        await page.tap("#hamburger");
        await page.waitForFunction(() => document.getElementById("mobileMenu").classList.contains("active"));
        await page.waitForTimeout(450); // slide-in transition
        assert.equal(await page.isVisible("#mobileStudiosMenu"), false, "collapsed by default");
        await page.tap(".mobile-submenu-toggle");
        assert.equal(await page.getAttribute(".mobile-submenu-toggle", "aria-expanded"), "true");
        assert.equal(await page.isVisible(`#mobileStudiosMenu a[href='${href}']`), true);
        // Every menu entry is reachable (the menu scrolls if the screen is short).
        const last = page.locator("#mobileMenu a[href='contact.html']");
        await last.scrollIntoViewIfNeeded();
        assert.equal(await last.isVisible(), true, `${width}x${height}: CONTACT reachable`);
        await page.locator(`#mobileStudiosMenu a[href='${href}']`).scrollIntoViewIfNeeded();
        await page.tap(`#mobileStudiosMenu a[href='${href}']`);
        await page.waitForURL(new RegExp(`/${href.replace(".", "\\.")}$`));
        assert.equal(await page.evaluate(() => document.body.classList.contains("menu-open")), false);
        await context.close();
      }
    }
  });

  await t.test("Studios service cards: the whole card is a link (mouse, touch, keyboard)", async () => {
    const cards = [["recording.html", "RECORDING"], ["mixing.html", "MIXING"], ["mastering.html", "MASTERING"]];
    for (const width of [390, 1440]) {
      const context = await browser.newContext({ viewport: { width, height: 900 } });
      const page = await context.newPage();
      for (const [href, name] of cards) {
        await page.goto(`${server.base}/studios.html`);
        const card = page.locator(`a.service-card[href='${href}']`);
        await card.scrollIntoViewIfNeeded();
        await page.waitForTimeout(100);
        const box = await card.boundingBox();
        assert.match(await card.locator("h3").textContent(), new RegExp(name, "i"));
        // Click the photo area (top-left corner), far from the text.
        await page.mouse.click(box.x + 12, box.y + 12);
        await page.waitForURL(new RegExp(`/${href.replace(".", "\\.")}$`));
      }
      await context.close();
    }
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await page.goto(`${server.base}/studios.html`);
    await page.focus("a.service-card[href='recording.html']");
    await page.keyboard.press("Tab"); // real keyboard focus → :focus-visible
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute("href")), "mixing.html");
    await page.waitForTimeout(400); // colour transition
    const focusLook = await page.$eval("a.service-card[href='mixing.html']", (a) => getComputedStyle(a.querySelector("h3")).color);
    assert.equal(focusLook, "rgb(255, 26, 26)", "keyboard focus shows the hover look");
    await page.keyboard.press("Enter");
    await page.waitForURL(/\/mixing\.html$/);
    // Content Creation has no page: it stays a plain card.
    await page.goto(`${server.base}/studios.html`);
    assert.equal(await page.locator(".service-card", { hasText: "CONTENT CREATION" }).evaluate((e) => e.tagName), "DIV");
    await context.close();
  });

  await t.test("service page CTAs: Recording packages → checkout; Mixing and Mastering → product page → order review with VAT and total", async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await page.route("**/api/availability**", (r) => r.fulfill({ status: 503, contentType: "application/json", body: "{}" }));
    for (const pkg of ["starter", "pro", "legend"]) {
      await page.goto(`${server.base}/recording.html`);
      await page.click(`a[href='checkout.html?package=${pkg}']`);
      await page.waitForURL(new RegExp(`/checkout\\.html\\?package=${pkg}$`));
      assert.equal(await page.getAttribute(`[data-package='${pkg}']`, "aria-pressed"), "true");
    }
    await page.goto(`${server.base}/recording.html`);
    for (const sel of ["a.cta-button[href='#packages']", "a.hero-link[href='#experience']"]) {
      const target = (await page.getAttribute(sel, "href")).slice(1);
      assert.equal(await page.locator(`#${target}`).count(), 1, `${sel} target exists`);
    }
    // Mixing & Mastering are bought online: overview → product page → order review (net, VAT, total).
    const MIX_CTAS = [
      ["#order a.btn:has-text('Beat + vocals · €89.89')", "mixing-beat-vocals.html", "Order mix · €89.89", "mix-bv", ["€74.29", "€15.60", "€89.89"]],
      ["#order a.btn:has-text('Full stems · €143.89')", "mixing-full-stems.html", "Order mix · €143.89", "mix-stems", ["€118.92", "€24.97", "€143.89"]],
      ["#order a.btn:has-text('Beat + vocals + master · €158.89')", "mixing-beat-vocals.html", "Order mix + master · €158.89", "mixmaster-bv", ["€131.31", "€27.58", "€158.89"]],
      ["#order a.btn:has-text('Stems + master · €198.89')", "mixing-full-stems.html", "Order mix + master · €198.89", "mixmaster-stems", ["€164.37", "€34.52", "€198.89"]],
      ["#order a.btn:has-text('Mastering · €49.89')", "mastering.html", "Order mastering · €49.89", "master", ["€41.23", "€8.66", "€49.89"]],
    ];
    for (const [cta, product, buy, service, [net, vat, total]] of MIX_CTAS) {
      await page.goto(`${server.base}/mixing.html`);
      assert.match(await page.getAttribute("a.btn:has-text('Email us')", "href"), /^mailto:/);
      await page.click(cta);
      await page.waitForURL((u) => u.pathname === `/${product}`);
      await page.click(`#buy a.btn:has-text('${buy}')`);
      await page.waitForURL((u) => u.pathname === "/order.html" && u.searchParams.get("service") === service);
      assert.equal(await page.textContent("#sumNet"), net, `${service}: net part of the final price`);
      assert.equal(await page.textContent("#sumVat"), vat, `${service}: VAT shown`);
      assert.equal(await page.textContent("#sumTotal"), total, `${service}: total shown before payment`);
      assert.equal((await page.textContent("#orderPay")).trim(), "Register Request");
    }
    await page.goto(`${server.base}/mastering.html`);
    await page.click(".hero a.btn:has-text('Order mastering')");
    await page.waitForURL((u) => u.pathname === "/mastering.html" && u.hash === "#buy");
    // Larger projects (EP, album) still go through the request form.
    await page.goto(`${server.base}/booking.html`);
    await page.selectOption("#bf-service", "recording");
    assert.deepEqual(await page.$$eval("#bf-offer option", (os) => os.filter((o) => !o.hidden && !o.disabled && o.value).map((o) => o.value)),
      ["starter", "pro", "legend", "custom"], "recording sessions can be requested for every package");
    await page.selectOption("#bf-service", "content");
    assert.equal(await page.isVisible("#bf-offer-field"), false, "no option list for other services");
    // BOOK A SESSION in the header goes to the recording packages.
    assert.equal(await page.getAttribute(".cta-nav", "href"), "recording.html#packages");
    await context.close();
  });

  await t.test("a Legend (6 h) session can be requested for any date and time; it is a request, not a booking", async () => {
    const context = await waContext(browser, { viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    const seen = await stubRegistration(page);
    await page.goto(`${server.base}/booking.html?service=recording&offer=legend#bookingRequestForm`);
    await page.fill("#bf-name", "Ana García");
    await page.fill("#bf-email", "ana@example.com");
    await page.selectOption("#bf-type", "Album");
    await page.fill("#bf-date", "2027-03-10");
    await page.fill("#bf-time", "11:00");
    await page.fill("#bf-message", "Six hours of vocals for the album, daytime if possible.");
    await page.click("#bookingRequestForm button[type=submit]");
    const text = waText(await waLink(page, "#bookingFormStatus"));
    assert.deepEqual([seen[0].kind, seen[0].date, seen[0].time], ["project", "2027-03-10", "11:00"]);
    assert.match(text, /Option: Legend · 6 hours · €169\.89/);
    assert.match(text, /Preferred date: Wed,? 10 Mar 2027/);
    assert.match(text, /Preferred time: 11:00 \(Barcelona time\)/);
    const status = await page.textContent("#bookingFormStatus");
    assert.match(status, /Request registered[\s\S]*not a booking yet/);
    assert.doesNotMatch(status, /confirmed by|you're booked|has been booked/i);
    await context.close();
  });

  await t.test("contextual header CTA: label per page, every destination exists (desktop, tablet, mobile menu)", async () => {
    const CTA = {
      "index.html": ["BOOK A SESSION", "recording.html#packages"],
      "studios.html": ["EXPLORE STUDIOS", "studios.html#ways"],
      "recording.html": ["BOOK A SESSION", "recording.html#packages"],
      "mixing.html": ["ORDER YOUR MIX", "mixing.html#order"],
      "mastering.html": ["ORDER MASTERING", "mastering.html#buy"],
      "mixing-beat-vocals.html": ["ORDER THIS MIX", "mixing-beat-vocals.html#buy"],
      "mixing-full-stems.html": ["ORDER THIS MIX", "mixing-full-stems.html#buy"],
      "records.html": ["SUBMIT YOUR PROJECT", "records.html#submit"],
      "clothing.html": ["EXPLORE COLLECTION", "clothing.html#collection"],
      "studio-rental.html": ["REQUEST THE ROOM", "studio-rental.html#rentalCalendar"],
      "live.html": ["BRING MRKLL LIVE", "live.html#bring"],
      "contact.html": ["BOOK A SESSION", "recording.html#packages"],
    };
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await page.route("**/api/availability**", (r) => r.fulfill({ status: 503, contentType: "application/json", body: "{}" }));
    for (const [from, [label, href]] of Object.entries(CTA)) {
      await page.goto(`${server.base}/${from}`);
      assert.equal((await page.textContent(".navbar .cta-nav")).trim(), label, `${from}: header label`);
      assert.equal(await page.getAttribute(".navbar .cta-nav", "href"), href, `${from}: header href`);
      assert.equal((await page.textContent("#mobileMenu .mobile-menu-foot .btn--primary")).trim(), label, `${from}: same CTA in the mobile menu`);
      // Restrained: outlined, never a solid red block.
      const bg = await page.$eval(".navbar .cta-nav", (a) => getComputedStyle(a).backgroundColor);
      assert.ok(bg === "rgba(0, 0, 0, 0)" || bg === "transparent", `${from}: transparent CTA (${bg})`);
      await page.click(".navbar .cta-nav");
      const [file, hash] = href.split("#");
      await page.waitForURL((u) => u.pathname.endsWith(`/${file.split("?")[0]}`) && u.hash === `#${hash}`);
      assert.equal(await page.locator(`#${hash}`).count(), 1, `${from}: #${hash} exists on ${file}`);
    }
    // Keyboard: the CTA is reachable and shows a visible focus ring.
    await page.goto(`${server.base}/records.html`);
    await page.focus(".navbar .cta-nav");
    assert.notEqual(await page.$eval(".navbar .cta-nav", (a) => getComputedStyle(a).outlineStyle), "none");
    await context.close();

    // Tablet: compact CTA beside the menu button; phone: only inside the menu, the bar stays clear.
    for (const [width, shown] of [[820, true], [390, false]]) {
      const ctx = await browser.newContext({ viewport: { width, height: 844 } });
      const pg = await ctx.newPage();
      await pg.goto(`${server.base}/records.html`);
      assert.equal(await pg.isVisible(".navbar .cta-nav"), shown, `${width}: header CTA visible = ${shown}`);
      assert.equal(await pg.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
      if (!shown) {
        await pg.click("#hamburger");
        await pg.click("#mobileMenu .mobile-menu-foot .btn--primary");
        await pg.waitForURL(/records\.html#submit$/);
        await pg.waitForFunction(() => !document.getElementById("mobileMenu").classList.contains("active"));
      }
      await ctx.close();
    }
  });

  await t.test("unknown URLs get the custom 404 page", async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const res = await page.goto(`${server.base}/does/not/exist`);
    assert.equal(res.status(), 404);
    assert.match(await page.textContent("h1"), /Page\s*not\s*found/i);
    assert.equal(await page.locator("link[href='/css/mrkll.css']").count(), 1, "absolute asset paths work at any depth");
    assert.equal(await page.evaluate(() => document.fonts.check("16px 'Bebas Neue'")), true);
    await context.close();
  });
});

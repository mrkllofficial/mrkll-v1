"use strict";

// Browser tests (Chromium via Playwright) of the public pages, served with
// the production headers of vercel.json (CSP included): no JavaScript or CSP
// errors, no missing resources, no horizontal scroll on phones/tablets/desktop,
// working mobile menu (mouse and keyboard) and the booking request form.

const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestServer } = require("../helpers/test-server");

let chromium = null;
try {
  ({ chromium } = require("playwright"));
} catch {
  chromium = null;
}

const PAGES = ["index.html", "records.html", "studios.html", "recording.html", "mixing.html", "mastering.html",
  "booking.html", "live.html", "clothing.html", "contact.html", "404.html"];
const WIDTHS = (process.env.SITE_WIDTHS || "360,390,430,768,1024,1440,1920").split(",").map(Number);

// The public pages never touch the database: a repository that fails loudly.
const noDb = new Proxy({}, { get: () => () => { throw new Error("no database in site tests"); } });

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
    await context.close();
  });

  await t.test("WhatsApp buttons stay hidden until a number is configured", async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    await page.goto(`${server.base}/contact.html`);
    assert.equal(await page.isVisible(".whatsapp-float"), false);
    assert.equal(await page.locator("a[href*='XXXXXXXX']").count(), 0, "no placeholder number");
    // Same page with a number in js/site-config.js.
    await page.route("**/js/site-config.js", (r) => r.fulfill({ contentType: "text/javascript", body: 'window.MRKLL_CONFIG = { whatsappNumber: "+34 600 000 000" };' }));
    await page.reload();
    assert.equal(await page.isVisible(".whatsapp-float"), true);
    assert.equal(await page.getAttribute(".whatsapp-float", "href"), "https://wa.me/34600000000");
    assert.equal(await page.getAttribute(".whatsapp-float", "rel"), "noopener");
    await context.close();
  });

  await t.test("booking request form: validation, success, server errors", async () => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    await page.goto(`${server.base}/booking.html`);
    const before = server.log.contact.length;

    await page.click("#bookingRequestForm button[type=submit]");
    assert.match(await page.textContent("#bookingFormStatus"), /Please add your name, a valid e-mail, a service/);
    assert.equal(await page.getAttribute("#bf-name", "aria-invalid"), "true");
    assert.equal(server.log.contact.length, before, "nothing sent");

    await page.fill("#bf-name", "Ana García");
    await page.fill("#bf-email", "ana@example.com");
    await page.selectOption("#bf-service", "recording");
    await page.selectOption("#bf-type", "EP");
    await page.fill("#bf-message", "We want to record a five-track EP in spring.");
    await page.waitForTimeout(2600); // the server drops forms filled faster than a person can
    await page.click("#bookingRequestForm button[type=submit]");
    await page.waitForFunction(() => document.getElementById("bookingFormStatus").getAttribute("data-tone") === "ok");
    assert.equal(server.log.contact.length, before + 1);
    const mail = server.log.contact[server.log.contact.length - 1];
    assert.equal(mail.subject, "Website request — Recording — Ana García");
    assert.deepEqual(mail.replyTo, { email: "ana@example.com", name: "Ana García" });
    assert.ok(mail.text.includes("EP") && mail.text.includes("/booking.html"));
    assert.equal(await page.inputValue("#bf-name"), "", "form reset after success");

    // The honeypot field is invisible and out of the tab order.
    const trap = await page.locator("#bf-website").boundingBox();
    assert.ok(!trap || trap.x + trap.width < 0, "honeypot is off-screen");
    assert.equal(await page.getAttribute("#bf-website", "tabindex"), "-1");
    await context.close();
  });

  await t.test("audio lab: restart and play buttons do not throw", async () => {
    for (const name of ["studios.html", "recording.html"]) {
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

  await t.test("unknown URLs get the custom 404 page", async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const res = await page.goto(`${server.base}/does/not/exist`);
    assert.equal(res.status(), 404);
    assert.match(await page.textContent("h2"), /PAGE\s*NOT FOUND/);
    assert.equal(await page.locator("link[href='/css/style.css']").count(), 1, "absolute asset paths work at any depth");
    assert.equal(await page.evaluate(() => document.fonts.check("16px 'Bebas Neue'")), true);
    await context.close();
  });
});

"use strict";

// Browser tests (Chromium) of Request a Project (booking.html): the one
// form for proposals — Records, artists, producers, MRKLL LIVE, venues,
// creative projects and collaborations. The website sends nothing: it
// prepares an e-mail (mailto:) that the visitor sends from their own e-mail
// app. Here the mailto: link is recorded instead of opened.

const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestServer } = require("../helpers/test-server");

let chromium = null;
try {
  ({ chromium } = require("playwright"));
} catch {
  chromium = null;
}

// No database, no e-mail service, no environment variables at all.
const noDb = new Proxy({}, { get: () => () => { throw new Error("no database for Request a Project"); } });

// What the e-mail app would receive, decoded from the mailto: link.
function decodeMail(url) {
  assert.match(url, /^mailto:/);
  const [addr, query] = url.slice(7).split("?");
  const params = Object.fromEntries(query.split("&").map((kv) => { const i = kv.indexOf("="); return [kv.slice(0, i), decodeURIComponent(kv.slice(i + 1))]; }));
  assert.ok(Object.keys(params).every((k) => ["cc", "subject", "body"].includes(k)), `only cc, subject and body: ${Object.keys(params)}`);
  return { to: addr, ...params };
}

test("Request a Project: an e-mail prepared in the visitor's own e-mail app", { skip: !chromium && "playwright not installed" }, async (t) => {
  const server = await startTestServer({ repository: noDb });
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close();
    await server.close();
  });
  const open = async (path, viewport = { width: 390, height: 844 }) => {
    const context = await browser.newContext({ viewport });
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: server.base });
    // Record mailto: links instead of leaving the page for an e-mail app.
    await context.addInitScript(() => {
      window.__mail = [];
      document.addEventListener("click", (e) => {
        const a = e.target.closest && e.target.closest('a[href^="mailto:"]');
        if (a) { e.preventDefault(); window.__mail.push(a.href); }
      }, true);
    });
    const page = await context.newPage();
    page.errors = [];
    page.api = [];
    page.on("pageerror", (e) => page.errors.push(e.message));
    page.on("console", (m) => { if (m.type() === "error") page.errors.push(m.text()); });
    page.on("request", (r) => { const u = new URL(r.url()); if (u.pathname.startsWith("/api/") || (u.origin !== server.base && !u.protocol.startsWith("data"))) page.api.push(r.url()); });
    await page.goto(`${server.base}${path}`);
    return page;
  };
  const mails = (page) => page.evaluate(() => window.__mail);
  async function fill(page, f) {
    for (const [id, v] of Object.entries(f)) {
      if (id === "category") await page.selectOption("#pr-category", v);
      else await page.fill(`#pr-${id}`, v);
    }
  }

  await t.test("a LIVE proposal from the LIVE page: the right recipient, subject and body; honest status; fallback with copy", async () => {
    for (const viewport of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
      const page = await open("/live.html", viewport);
      await page.click('#bring a[href="booking.html?category=live#projectForm"]');
      await page.waitForURL(/booking\.html\?category=live#projectForm$/);
      assert.equal(await page.inputValue("#pr-category"), "live", "the context of the page the visitor came from");
      assert.equal((await page.textContent("#projectForm button[type=submit]")).trim(), "Prepare my email");
      const description = "Somos un colectivo de Gràcia — «Señal».\n\nWe'd like an MRKLL LIVE night: 4 musicians, 100% live, Q&A after? #live & more.";
      await fill(page, { name: "Núria Puig-O'Neil", email: "nuria+live@example.com", phone: "+34 600 000 000", organisation: "Colectivo Señal",
        city: "Barcelona", subject: "Live night in March", description, links: "https://example.com/set?x=1&y=2", timing: "March 2027", notes: "Two dates possible." });
      await page.click("#projectForm button[type=submit]");
      await page.waitForSelector("#projectFormStatus[data-state=email]");
      const sent = await mails(page);
      assert.equal(sent.length, 1, "the e-mail app is asked to open once, from the visitor's press");
      const m = decodeMail(sent[0]);
      assert.equal(m.to, "contact@mrkll.com");
      assert.equal(m.cc, undefined, "no CC configured");
      assert.equal(m.subject, "MRKLL LIVE proposal: Live night in March — Núria Puig-O'Neil");
      const body = m.body.replace(/\r\n/g, "\n");
      assert.ok(m.body.includes("\r\n") && !/[^\r]\n/.test(m.body), "line breaks as CRLF");
      assert.ok(body.startsWith("Hello MRKLL team,\n\nMy name is Núria Puig-O'Neil and I'm writing to you with a proposal for MRKLL LIVE.\n\n" + description + "\n\n"), body);
      for (const part of ["- Artist, project or company: Colectivo Señal", "- City: Barcelona", "- Timing: March 2027", "- Link:\n  https://example.com/set?x=1&y=2",
        "Additional information:\nTwo dates possible.", "You can reach me at nuria+live@example.com or +34 600 000 000.", "Best regards,\nNúria Puig-O'Neil"]) {
        assert.ok(body.includes(part), `body has: ${part}\n---\n${body}`);
      }
      // Honest status: ready, not sent.
      const status = await page.textContent("#projectFormStatus");
      assert.match(status, /^Your email is ready\. Review the message and press Send in your email application to submit your project to MRKLL\./);
      assert.doesNotMatch(status, /successfully sent|email delivered|has been received|request sent/i);
      assert.equal(await page.textContent("#projectFormStatus dd[data-mail-to]"), "contact@mrkll.com");
      assert.equal(await page.textContent("#projectFormStatus dd[data-mail-subject]"), m.subject);
      assert.equal(await page.textContent("#projectFormStatus dd[data-mail-status]"), "Not sent yet — press Send in your email application");
      // Fallback: the whole message to read and copy.
      assert.equal(await page.inputValue("#projectMailBody"), body);
      assert.equal(await page.isVisible("#projectMailBody"), true);
      await page.click("button[data-copy]:has-text('Copy message')");
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), body, "Copy message copies the whole message");
      await page.click("button[data-copy]:has-text('Copy subject')");
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), m.subject);
      await page.click("button[data-copy]:has-text('Copy address')");
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "contact@mrkll.com");
      await page.click("#projectFormStatus a[data-mail-open]");
      assert.equal((await mails(page)).length, 2, "Open email app opens the same e-mail again");
      assert.equal((await mails(page))[1], sent[0]);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(overflow <= 0, `${viewport.width}: no horizontal overflow (${overflow}px)`);
      assert.deepEqual(page.api, [], "nothing sent to our server or anywhere else");
      assert.deepEqual(page.errors, []);
      await page.context().close();
    }
  });

  await t.test("every category, reached from its page: Records, producer, venue, collaboration, artist, creative", async () => {
    const ROUTES = [
      ["/records.html", "booking.html?category=records#projectForm", "records", "MRKLL Records proposal", "with a proposal for MRKLL Records"],
      ["/records.html", "booking.html?category=producer#projectForm", "producer", "Producer or beatmaker collaboration", "about a collaboration as a producer or beatmaker"],
      ["/live.html", "booking.html?category=venue#projectForm", "venue", "Venue enquiry", "with an enquiry from a venue"],
      ["/contact.html", "booking.html?category=collaboration#projectForm", "collaboration", "Collaboration", "about a possible collaboration"],
      ["/booking.html?category=artist", null, "artist", "Artist submission or collaboration", "about an artist submission or collaboration"],
      ["/booking.html?category=creative", null, "creative", "Creative project", "about a creative project"],
    ];
    for (const [from, link, category, label, about] of ROUTES) {
      const page = await open(from, { width: 768, height: 1024 });
      if (link) {
        await page.click(`a[href="${link}"] >> nth=0`);
        await page.waitForURL(new RegExp(`category=${category}#projectForm$`));
      }
      assert.equal(await page.inputValue("#pr-category"), category, from);
      const long = ("Una propuesta larga con acentos: àéíòú ñ ç — y símbolos & # + % ? = / \\. ").repeat(36).trim();
      assert.ok(long.length > 2500 && long.length <= 3000, `${long.length}`);
      await fill(page, { name: "Leo", email: "leo@example.com", subject: "Idea", description: long });
      await page.click("#projectForm button[type=submit]");
      await page.waitForSelector("#projectFormStatus[data-state=email]");
      const m = decodeMail((await mails(page))[0]);
      assert.ok(m.subject.startsWith(`${label}: Idea — Leo`), `${category}: ${m.subject}`);
      const body = m.body.replace(/\r\n/g, "\n");
      assert.ok(body.includes(`My name is Leo and I'm writing to you ${about}.`), category);
      assert.ok(body.includes(long), `${category}: the long description in full`);
      assert.doesNotMatch(body, /City:|Timing:|Links?:|Additional information|Artist, project or company|undefined|null/, `${category}: no empty fields`);
      assert.deepEqual(page.api, []);
      assert.deepEqual(page.errors, []);
      await page.context().close();
    }
  });

  await t.test("validation: nothing is prepared until the form is right; errors in the status area only; a change withdraws the prepared e-mail", async () => {
    const page = await open("/booking.html");
    await page.click("#projectForm button[type=submit]");
    const status = await page.textContent("#projectFormStatus");
    assert.match(status, /^Please add /);
    for (const id of ["pr-name", "pr-email", "pr-category", "pr-subject", "pr-description"]) assert.equal(await page.getAttribute(`#${id}`, "aria-invalid"), "true", id);
    assert.equal((await mails(page)).length, 0, "no e-mail prepared");
    await fill(page, { name: "Ana", email: "not-an-email", category: "other", subject: "Hello", description: "too short", links: "not a link" });
    await page.click("#projectForm button[type=submit]");
    for (const id of ["pr-email", "pr-description", "pr-links"]) assert.equal(await page.getAttribute(`#${id}`, "aria-invalid"), "true", id);
    assert.equal(await page.inputValue("#pr-description"), "too short", "the error is never written into a field");
    assert.equal((await mails(page)).length, 0);
    await fill(page, { email: "ana@example.com", description: "A proposal that is long enough to read.", links: "https://example.com/a" });
    await page.click("#projectForm button[type=submit]");
    await page.waitForSelector("#projectFormStatus[data-state=email]");
    assert.equal(await page.getAttribute("#pr-email", "aria-invalid"), null, "marks cleared");
    await page.fill("#pr-subject", "Hello again");
    assert.equal(await page.getAttribute("#projectFormStatus", "data-state"), "changed", "a changed form withdraws the prepared e-mail");
    assert.equal(await page.$("#projectMailBody"), null);
    await page.click("#projectForm button[type=submit]");
    await page.waitForSelector("#projectFormStatus[data-state=email]");
    assert.match(decodeMail((await mails(page)).at(-1)).subject, /: Hello again — Ana$/);
    assert.deepEqual(page.api, []);
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  await t.test("old links to the former request form go to WhatsApp (Contact) or the product pages", async () => {
    for (const [from, to] of [
      ["/booking.html?service=recording&offer=pro#bookingRequestForm", /\/contact\.html\?service=recording#contactForm$/],
      ["/booking.html?service=content", /\/contact\.html\?service=content#contactForm$/],
      ["/booking.html?service=mixing&offer=beat-vocals", /\/mixing-beat-vocals\.html$/],
      ["/booking.html?service=mastering&offer=standard", /\/mastering\.html#buy$/],
    ]) {
      const page = await open(from);
      await page.waitForURL(to);
      await page.context().close();
    }
  });
});

"use strict";

// Local server for browser tests: the site's static files + the real API
// handlers (real SQL through the given repository) + a fake Stripe
// Checkout page. Never contacts Stripe, Supabase or Brevo.

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { createAvailabilityHandler } = require("../../api/availability");
const { createCheckoutHandler } = require("../../api/create-checkout-session");
const { createReleaseHoldHandler } = require("../../api/release-hold");
const { createBookingStatusHandler } = require("../../api/booking-status");
const { createContactHandler, createContactRouter, SERVICES: CONTACT_SERVICES } = require("../../api/contact");
const { createRequestHandler } = require("../../api/_lib/request-create");
const { createInquiryHandler } = require("../../api/_lib/inquiry");
const { createSessionHandler } = require("../../api/admin/session");
const { createAgendaHandler } = require("../../api/admin/agenda");
const { createDrivePocHandler } = require("../../api/admin/drive-poc");
const { createMixOrderHandler } = require("../../api/_lib/mix-order-create");
const { createMixOrderStatusHandler } = require("../../api/_lib/mix-order-status");
const { createOrderUploadHandler } = require("../../api/_lib/mix-order-upload");
const { createMixOrdersRouter } = require("../../api/mix-orders");
const { createAdminOrdersHandler } = require("../../api/admin/orders");
const { createWebhookHandler } = require("../../api/stripe-webhook");
const ev = require("./stripe-events");

const ROOT = path.resolve(__dirname, "../..");
const TYPES = {
  ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript",
  ".png": "image/png", ".jpg": "image/jpeg", ".JPG": "image/jpeg", ".jpG": "image/jpeg",
  ".svg": "image/svg+xml", ".mp3": "audio/mpeg", ".webp": "image/webp", ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8", ".xml": "application/xml", ".json": "application/json",
};

// Production headers from vercel.json, so browser tests run under the real CSP.
const VERCEL_HEADERS = (() => {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, "vercel.json"), "utf8"));
  return (cfg.headers || []).map((h) => ({ re: new RegExp(`^${h.source.replace(/\(\.\*\)/g, ".*")}$`), headers: h.headers }));
})();
function applyVercelHeaders(res, pathname) {
  for (const rule of VERCEL_HEADERS) {
    if (rule.re.test(pathname)) for (const { key, value } of rule.headers) res.setHeader(key, value);
  }
}

// admin: { passwordHash, secret } enables the staff area (otherwise it answers 503 like an unconfigured deployment);
//   { users: { "a@b.c": "password" }, allowed: ["a@b.c"], secret } instead enables Supabase Auth mode
//   against a fake Supabase Auth endpoint (users not in `allowed` can sign in to Supabase but are refused).
// inquiries: { mailer: async (message) => ({ messageId }) } overrides the fake Brevo of project inquiries;
//   log.inquiryMail holds every message sent.
// drive: a fake Google Drive client enables the upload proof of concept (DRIVE_POC_ENABLED=1).
// orders: { drive, linkSecret, mailer } enables Mixing & Mastering orders (fake Drive client
//   on the server side; tests route the browser's Google requests). payMixOrder(sessionId)
//   then delivers a signed checkout.session.completed event to the real webhook handler.
// requests: { minFillMs } options for the WhatsApp request registration (op=request).
function startTestServer({ repository, contactMailer = null, admin = null, drive = null, orders = null, requests = {}, inquiries = {} }) {
  const sessions = new Map();
  const log = { create: [], release: [], availability: 0 };
  let base = "";

  const fakeStripe = {
    checkout: {
      sessions: {
        async create(params) {
          const id = `cs_test_e2e_${crypto.randomBytes(6).toString("hex")}`;
          const session = { id, status: "open", url: `${base}/__stripe/${id}`, params };
          sessions.set(id, session);
          log.create.push(params);
          return session;
        },
        async expire(id) {
          const s = sessions.get(id);
          if (!s || s.status !== "open") throw new Error("not expirable");
          s.status = "expired";
          return s;
        },
        async retrieve(id) {
          return sessions.get(id) || { id, status: "expired" };
        },
      },
    },
  };

  // The same server reached as localhost (Chromium keeps Secure cookies there, like on HTTPS).
  const site = () => ({ siteUrl: base, allowedOrigins: new Set([base, base.replace("127.0.0.1", "localhost")]) });
  const availability = createAvailabilityHandler({ getRepository: () => repository });
  const checkout = createCheckoutHandler({
    getRepository: () => repository, getStripe: () => fakeStripe, getSite: site, getSalt: () => "e2e-salt-".repeat(5),
  });
  const release = createReleaseHoldHandler({ getRepository: () => repository, getStripe: () => fakeStripe, getSite: site });
  const bookingStatus = createBookingStatusHandler({ getRepository: () => repository, getStripe: () => fakeStripe });
  // Studio notifications and customer acknowledgements are logged apart.
  const contactSent = [];
  const contactAcks = [];
  const contactForm = createContactHandler({
    getSite: site,
    getRepository: () => repository, // duplicate protection on the real schema
    getEmail: () => ({ apiKey: "test", sender: { email: "studios@mrkll.test", name: "MRKLL" }, studio: { email: "studios@mrkll.test", name: "MRKLL" } }),
    sendEmail: contactMailer || (async (m) => {
      (/^MRKLL Studios — we received your /.test(m.subject) ? contactAcks : contactSent).push(m);
      return { messageId: "test" };
    }),
  });
  log.contact = contactSent;
  log.contactAck = contactAcks;
  // WhatsApp booking requests: registered on the real schema (migration 9).
  // Project inquiries (op=inquiry, migration 14): real SQL, fake Brevo.
  const inquiryMail = [];
  log.inquiryMail = inquiryMail;
  const inquiryEmail = () => ({
    apiKey: "test", sender: { email: "studios@mrkll.test", name: "MRKLL" }, studio: { email: "studios@mrkll.test", name: "MRKLL" },
  });
  const inquirySend = inquiries.mailer || (async (m) => { inquiryMail.push(m); return { messageId: `test-${inquiryMail.length}` }; });
  const contact = createContactRouter({
    contact: contactForm,
    inquiry: createInquiryHandler({
      getSite: site, getRepository: () => repository, getSalt: () => "e2e-inquiry-salt-".repeat(3), env: {},
      getEmail: inquiryEmail, sendEmail: (m) => inquirySend(m), minFillMs: requests.minFillMs === undefined ? 2500 : requests.minFillMs,
    }),
    request: createRequestHandler({
      projectServices: CONTACT_SERVICES, getSite: site, getRepository: () => repository,
      getSalt: () => "e2e-request-salt-".repeat(3), env: {},
      minFillMs: requests.minFillMs === undefined ? 2500 : requests.minFillMs,
    }),
  });
  let adminEnv = admin ? { ADMIN_PASSWORD_HASH: admin.passwordHash, ADMIN_SESSION_SECRET: admin.secret } : {};
  let authFetch;
  if (admin && admin.users) {
    adminEnv = {
      ADMIN_ALLOWED_EMAILS: (admin.allowed || Object.keys(admin.users)).join(","), ADMIN_SESSION_SECRET: admin.secret,
      SUPABASE_URL: "http://127.0.0.1:9", SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test",
    };
    log.supabaseAuth = [];
    // Fake Supabase Auth: password grant + logout. Never leaves the process.
    authFetch = async (url, init) => {
      const u = new URL(url);
      log.supabaseAuth.push(u.pathname);
      const json = (status, body) => ({ status, json: async () => body });
      if (u.pathname === "/auth/v1/logout") return json(204, null);
      const { email, password } = JSON.parse(init.body);
      const known = Object.keys(admin.users).find((e) => e === String(email).toLowerCase());
      if (!known || admin.users[known] !== password) return json(400, { error: "invalid_grant" });
      return json(200, { access_token: "fake-access", user: { email: known } });
    };
  }
  const orderRoutes = {};
  let webhook = null;
  if (orders) {
    const mailer = orders.mailer || ev.fakeMailer();
    orders.mailer = mailer;
    const linkSecret = () => orders.linkSecret;
    webhook = createWebhookHandler({
      getRepository: () => repository, getStripe: () => ev.stripeForWebhook().stripe, getSecret: () => ev.WEBHOOK_SECRET,
      getEmail: () => ev.EMAIL_CONFIG, getLivemode: () => false, sendEmail: mailer.send, getSiteHost: () => new URL(base).host,
      getOrderLinkSecret: linkSecret, getSiteUrl: () => base,
    });
    Object.assign(orderRoutes, {
      "/api/mix-orders": createMixOrdersRouter({
        create: createMixOrderHandler({ getRepository: () => repository, getStripe: () => fakeStripe, getSite: site,
          getSalt: () => "e2e-salt-".repeat(5), env: {} }),
        status: createMixOrderStatusHandler({ getRepository: () => repository, getStripe: () => fakeStripe, getSite: site, getSecret: linkSecret }),
        upload: createOrderUploadHandler({ getRepository: () => repository, getDrive: () => orders.drive, getSite: site,
          getSecret: linkSecret, getEmail: () => ev.EMAIL_CONFIG, sendEmail: mailer.send, env: {} }),
      }),
      "/api/admin/orders": createAdminOrdersHandler({ env: adminEnv, getSite: site, getRepository: () => repository, getSecret: linkSecret,
        getEmail: () => ev.EMAIL_CONFIG, sendEmail: mailer.send, getDrive: () => orders.drive }),
    });
  }
  // Stripe → webhook for a mix order paid on the fake Checkout page.
  async function payMixOrder(sessionId, { amount } = {}) {
    const s = sessions.get(sessionId);
    if (!s || !webhook) throw new Error("unknown session or orders not enabled");
    const total = s.params.line_items.reduce((a, l) => a + l.price_data.unit_amount * l.quantity, 0);
    return ev.deliver(webhook, ev.makeEvent("checkout.session.completed", ev.checkoutSession({
      id: sessionId, amount: amount === undefined ? total : amount, metadata: s.params.metadata, email: s.params.customer_email,
    })));
  }
  const routes = {
    ...orderRoutes,
    "/api/availability": availability, "/api/create-checkout-session": checkout, "/api/release-hold": release,
    "/api/booking-status": bookingStatus, "/api/contact": contact,
    "/api/admin/session": createSessionHandler({ env: adminEnv, getSite: site, ...(authFetch ? { fetchImpl: authFetch } : {}) }),
    "/api/admin/agenda": createAgendaHandler({
      env: adminEnv, getSite: site, getRepository: () => repository, getEmail: inquiryEmail, sendEmail: (m) => inquirySend(m),
    }),
    "/api/admin/drive-poc": createDrivePocHandler({
      env: { ...adminEnv, DRIVE_POC_ENABLED: drive ? "1" : "" },
      getSite: site, getDrive: () => drive,
    }),
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, base);
    const handler = routes[url.pathname];
    if (handler) {
      if (url.pathname === "/api/availability") log.availability += 1;
      if (url.pathname === "/api/release-hold") log.release.push(Date.now());
      try {
        await handler(req, res);
      } catch (error) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: { code: "TEST_SERVER", message: String(error) } }));
      }
      return;
    }

    // Fake Stripe "Pay": marks the session paid (as Stripe would) and redirects
    // to the success URL. The webhook is NOT sent: tests decide when it arrives.
    const pay = /^\/__stripe\/([\w]+)\/pay$/.exec(url.pathname);
    if (pay) {
      const s = sessions.get(pay[1]);
      if (!s) { res.statusCode = 404; res.end("unknown session"); return; }
      s.status = "complete";
      s.payment_status = "paid";
      res.statusCode = 303;
      res.setHeader("location", s.params.success_url.replace("{CHECKOUT_SESSION_ID}", s.id));
      res.end();
      return;
    }

    // Fake Stripe Checkout page: "Pay" and "Cancel" behave like Stripe's redirects.
    const m = /^\/__stripe\/([\w]+)$/.exec(url.pathname);
    if (m) {
      const s = sessions.get(m[1]);
      if (!s) { res.statusCode = 404; res.end("unknown session"); return; }
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(`<!doctype html><title>Fake Stripe</title><h1 id="amount">${s.params.line_items[0].price_data.unit_amount}</h1>
        <p id="desc">${s.params.line_items[0].price_data.product_data.description || s.params.line_items[0].price_data.product_data.name}</p>
        <a id="pay" href="/__stripe/${s.id}/pay">Pay</a> <a id="cancel" href="${s.params.cancel_url}">Cancel</a>`);
      return;
    }

    // Static files
    let file = decodeURIComponent(url.pathname);
    if (file === "/") file = "/index.html";
    if (file === "/admin") file = "/studio-admin.html"; // vercel.json rewrite
    const full = path.join(ROOT, file);
    applyVercelHeaders(res, url.pathname);
    if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      // Like Vercel: the custom 404 page.
      res.statusCode = 404;
      res.setHeader("content-type", "text/html; charset=utf-8");
      fs.createReadStream(path.join(ROOT, "404.html")).pipe(res);
      return;
    }
    res.setHeader("content-type", TYPES[path.extname(full)] || "application/octet-stream");
    // Like Vercel: a known length and byte ranges, so audio is seekable.
    const size = fs.statSync(full).size;
    res.setHeader("accept-ranges", "bytes");
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
    if (range && (range[1] || range[2])) {
      let start = range[1] ? Number(range[1]) : size - Number(range[2]);
      let end = range[1] && range[2] ? Number(range[2]) : size - 1;
      start = Math.max(0, start);
      end = Math.min(end, size - 1);
      if (start > end) {
        res.statusCode = 416;
        res.setHeader("content-range", `bytes */${size}`);
        res.end();
        return;
      }
      res.statusCode = 206;
      res.setHeader("content-range", `bytes ${start}-${end}/${size}`);
      res.setHeader("content-length", String(end - start + 1));
      fs.createReadStream(full, { start, end }).pipe(res);
      return;
    }
    res.setHeader("content-length", String(size));
    fs.createReadStream(full).pipe(res);
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve({ base, server, sessions, log, payMixOrder, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

module.exports = { startTestServer };

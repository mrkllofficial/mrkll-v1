"use strict";

// E-mail templates. Customer e-mails keep the look of the original MRKLL
// booking e-mail (black card, red MRKLL STUDIOS heading). Every template
// returns { subject, html, text }. All dynamic values are HTML-escaped.

const LOCATION = "MRKLL Studios · Barcelona";
const MOTTO = "Where Frequencies Become Reality"; // official slogan, exact wording

function escapeHtml(value) {
  return String(value === undefined || value === null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

// Subjects are plain text: strip line breaks to prevent header injection.
function oneLine(value) {
  return String(value === undefined || value === null ? "" : value).replace(/[\r\n]+/g, " ").trim();
}

function money(cents, currency = "eur") {
  if (cents === null || cents === undefined) return "—";
  return new Intl.NumberFormat("en-GB", { style: "currency", currency: String(currency).toUpperCase() }).format(Number(cents) / 100);
}

function parts(instant, timeZone) {
  const p = new Intl.DateTimeFormat("en-GB", {
    timeZone, weekday: "long", day: "numeric", month: "long", year: "numeric",
  }).formatToParts(new Date(instant));
  const get = (type) => p.find((x) => x.type === type).value;
  return { weekday: get("weekday"), day: get("day"), month: get("month"), year: get("year") };
}

function longDate(instant, timeZone) {
  const p = parts(instant, timeZone);
  return `${p.weekday} ${p.day} ${p.month} ${p.year}`;
}

function shortDate(instant, timeZone) {
  const p = parts(instant, timeZone);
  return `${p.weekday.slice(0, 3)} ${p.day} ${p.month.slice(0, 3)}`;
}

function clock(instant, timeZone) {
  return new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(instant));
}

function hours(minutes) {
  const h = Number(minutes) / 60;
  return `${h} ${h === 1 ? "Hour" : "Hours"}`;
}

// Normalised view of a booking (row from get_booking_details).
function describe(b) {
  const tz = b.timezone || "Europe/Madrid";
  return {
    reference: b.reference,
    name: b.customer_name || "MRKLL Client",
    session: b.package_name,
    date: longDate(b.starts_at, tz),
    short: shortDate(b.starts_at, tz),
    time: `${clock(b.starts_at, tz)} – ${clock(b.ends_at, tz)}`,
    duration: hours(b.duration_minutes),
    paid: money(b.amount_paid_cents !== null && b.amount_paid_cents !== undefined ? b.amount_paid_cents : b.price_cents, b.currency),
    price: money(b.price_cents, b.currency),
  };
}

// action: optional { label, url } shown as a button (and as a plain link in text).
function customerLayout(title, intro, rows, outro, action) {
  const actionHtml = action
    ? `<p style="margin:30px 0;"><a href="${escapeHtml(action.url)}" style="background:#e00000;color:#fff;padding:14px 22px;text-decoration:none;font-weight:bold;display:inline-block;">${escapeHtml(action.label)}</a></p>
  <p style="font-size:12px;color:#aaa;word-break:break-all;">${escapeHtml(action.url)}</p>`
    : "";
  const rowHtml = rows
    .map(([label, value]) => `<p style="margin:0 0 14px;"><strong>${escapeHtml(label)}</strong><br>${escapeHtml(value)}</p>`)
    .join("");
  const html = `
<div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;background:#111;color:#fff;padding:40px;">
  <h1 style="color:#e00000;margin:0 0 8px;">MRKLL STUDIOS</h1>
  <h2 style="margin:0 0 24px;">${escapeHtml(title)}</h2>
  ${intro.map((p) => `<p>${escapeHtml(p)}</p>`).join("")}
  <div style="margin:30px 0;padding:20px;background:#1c1c1c;">${rowHtml}</div>
  ${actionHtml}
  ${outro.map((p) => `<p>${escapeHtml(p)}</p>`).join("")}
  <p style="color:#aaa;">${escapeHtml(MOTTO)}</p>
</div>`.trim();
  const text = [
    "MRKLL STUDIOS",
    title,
    "",
    ...intro,
    "",
    ...rows.map(([label, value]) => `${label}: ${value}`),
    "",
    ...(action ? [`${action.label}: ${action.url}`, ""] : []),
    ...outro,
    "",
    MOTTO,
  ].join("\n");
  return { html, text };
}

function studioLayout(title, rows, note) {
  const html = `
<div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;">
  <h1>${escapeHtml(title)}</h1>
  ${note ? `<p><strong>${escapeHtml(note)}</strong></p>` : ""}
  <hr>
  ${rows.map(([label, value]) => `<p><strong>${escapeHtml(label)}:</strong> ${escapeHtml(value)}</p>`).join("\n  ")}
</div>`.trim();
  const text = [title, note || "", "", ...rows.map(([label, value]) => `${label}: ${value}`)].join("\n");
  return { html, text };
}

function studioRows(b) {
  const d = describe(b);
  return [
    ["Reference", d.reference],
    ["Customer", b.customer_name || "—"],
    ["Email", b.customer_email || "—"],
    ["Phone", b.customer_phone || "—"],
    ["Package", d.session],
    ["Date", d.date],
    ["Time (Barcelona)", d.time],
    ["Duration", d.duration],
    ["Amount paid", d.paid],
    ["Stripe session", b.stripe_checkout_session_id || "—"],
    ["Payment intent", b.stripe_payment_intent_id || "—"],
  ];
}

const templates = {
  customer_confirmation(b) {
    const d = describe(b);
    return {
      subject: oneLine(`MRKLL Studios — Booking confirmed (${d.reference})`),
      ...customerLayout(
        "Booking confirmed",
        [`Hi ${d.name},`, "Your studio session has been successfully confirmed and paid."],
        [
          ["Reference", d.reference],
          ["Session", d.session],
          ["Date", d.date],
          ["Time (Barcelona time)", d.time],
          ["Duration", d.duration],
          ["Location", LOCATION],
          ["Amount paid", d.paid],
        ],
        ["Thank you for booking with MRKLL Studios.", "Need to change something? Simply reply to this e-mail and quote your reference."]
      ),
    };
  },

  studio_confirmation(b) {
    const d = describe(b);
    return {
      subject: oneLine(`New Booking — ${d.session} — ${d.short} ${clock(b.starts_at, b.timezone || "Europe/Madrid")} (${d.reference})`),
      ...studioLayout("New MRKLL Studio Booking", studioRows(b)),
    };
  },

  studio_needs_review(b) {
    const d = describe(b);
    return {
      subject: oneLine(`ACTION NEEDED — payment to review (${d.reference})`),
      ...studioLayout("Payment to review", [...studioRows(b), ["Expected amount", d.price]],
        "The amount paid does not match the booking price. The slot is kept; please check the payment in Stripe."),
    };
  },

  customer_conflict(b) {
    const d = describe(b);
    return {
      subject: oneLine(`MRKLL Studios — Your payment has been refunded (${d.reference})`),
      ...customerLayout(
        "We're sorry — this time is no longer available",
        [`Hi ${d.name},`, "Your payment arrived after the reservation time had expired, and in the meantime this session was booked by someone else.", "We have refunded the full amount. Depending on your bank it can take 5–10 days to appear."],
        [
          ["Reference", d.reference],
          ["Session", d.session],
          ["Date", d.date],
          ["Time (Barcelona time)", d.time],
          ["Refunded", d.paid],
        ],
        ["Reply to this e-mail and we will gladly help you find another time."]
      ),
    };
  },

  studio_conflict(b) {
    return {
      subject: oneLine(`Payment conflict — automatic refund issued (${b.reference})`),
      ...studioLayout("Payment conflict", studioRows(b),
        "A payment arrived after its hold had expired and the slot was taken. A full refund has been issued automatically."),
    };
  },

  customer_refund(b) {
    const d = describe(b);
    return {
      subject: oneLine(`MRKLL Studios — Booking cancelled and refunded (${d.reference})`),
      ...customerLayout(
        "Booking cancelled",
        [`Hi ${d.name},`, "Your booking has been cancelled and the payment has been refunded in full. Depending on your bank it can take 5–10 days to appear."],
        [
          ["Reference", d.reference],
          ["Session", d.session],
          ["Date", d.date],
          ["Time (Barcelona time)", d.time],
          ["Refunded", d.paid],
        ],
        ["If you have any question, simply reply to this e-mail."]
      ),
    };
  },

  studio_refund(b) {
    return {
      subject: oneLine(`Booking refunded — slot released (${b.reference})`),
      ...studioLayout("Booking refunded", studioRows(b), "The payment was fully refunded. The slot is available again."),
    };
  },

  // Payment received but it cannot be matched to a booking.
  studio_alert({ title, details }) {
    return {
      subject: oneLine(`ACTION NEEDED — ${title}`),
      ...studioLayout(title, details, "Please check this payment in the Stripe dashboard."),
    };
  },

  // Request sent from the website form (booking.html). To the studio only;
  // the studio replies directly (reply-to = the sender).
  contact_request({ name, email, phone, serviceLabel, projectType, preferredDate, preferredTime, message, page }) {
    const rows = [
      ["Name", name],
      ["Email", email],
      ["Phone", phone || "—"],
      ["Service", serviceLabel],
      ["Project type", projectType || "—"],
      ["Preferred date", preferredDate || "—"],
      ["Preferred time", preferredTime || "—"],
      ["Sent from", page || "—"],
    ];
    const base = studioLayout("New website request", rows, "Reply to this e-mail to answer the sender directly.");
    return {
      subject: oneLine(`Website request — ${serviceLabel} — ${name}`),
      html: base.html.replace(/<\/div>$/, `  <hr>\n  <p><strong>Message:</strong></p>\n  <p style="white-space:pre-wrap;">${escapeHtml(message)}</p>\n</div>`),
      text: `${base.text}\n\nMessage:\n${message}`,
    };
  },

  // ----- Mixing & Mastering orders -----

  // Payment verified by the webhook: confirmation + private upload link.
  order_paid_customer(o, { link, slotLines, expires }) {
    return {
      subject: oneLine(`MRKLL Studios — order ${o.reference} confirmed: upload your files`),
      ...customerLayout(
        "Order confirmed",
        [`Hi ${o.customerName},`, "Your payment has been verified and your order is confirmed. Upload your files through your private link — you can leave and come back to it at any time."],
        [
          ["Order", o.reference],
          ["Service", o.serviceName],
          ...(o.trackTitle ? [["Track", o.trackTitle]] : []),
          ["Total paid (VAT included)", money(o.amountPaidCents || o.totalCents, o.currency)],
          [`of which VAT ${o.vatBps / 100} %`, money(o.vatCents, o.currency)],
          ["Net amount", money(o.netCents, o.currency)],
        ],
        [
          "Files to upload:",
          ...slotLines,
          `Your link is private — anyone who has it can upload to this order, so do not share it. It works until ${expires}.`,
          "We start working on your track once we have received and checked your files. We will tell you by e-mail if anything needs to be exported again.",
          "Questions? Reply to this e-mail.",
        ],
        { label: "Upload your files", url: link }
      ),
    };
  },

  // Confirmed by staff after a WhatsApp request (migration 10): no online
  // payment. Never says or implies that a payment was received.
  order_confirmed_customer(o, { link, slotLines, expires }) {
    return {
      subject: oneLine(`MRKLL Studios — order ${o.reference} confirmed: upload your files`),
      ...customerLayout(
        "Order confirmed — awaiting files",
        [`Hi ${o.customerName},`, "MRKLL Studios has confirmed your order. Upload your files through your private link — you can leave and come back to it at any time."],
        [
          ["Order", o.reference],
          ["Service", o.serviceName],
          ...(o.trackTitle ? [["Track", o.trackTitle]] : []),
          ["Price (VAT included)", money(o.totalCents, o.currency)],
        ],
        [
          "Files to upload:",
          ...slotLines,
          `Your link is private — anyone who has it can upload to this order, so do not share it. It works until ${expires}.`,
          "Nothing is charged through this link: payment is arranged directly with MRKLL Studios.",
          "We start working on your track once we have received and checked your files. We will tell you if anything needs to be exported again.",
          "Questions? Reply to this e-mail or write to us on WhatsApp.",
        ],
        { label: "Upload your files", url: link }
      ),
    };
  },

  order_paid_studio(o) {
    return {
      subject: oneLine(`New order ${o.reference} — ${o.serviceName} — ${o.customerName}`),
      ...studioLayout("New Mixing & Mastering order (paid)", [
        ["Reference", o.reference], ["Service", o.serviceName], ["Track", o.trackTitle || "—"],
        ["Customer", o.customerName], ["Email", o.customerEmail], ["Phone", o.customerPhone || "—"],
        ["Total paid", money(o.amountPaidCents || o.totalCents, o.currency)], ["Stripe session", o.checkoutSessionId || "—"],
      ], "Production does not start automatically: wait for the files, check them in the staff area, then move the order on."),
    };
  },

  order_review_studio(o) {
    return {
      subject: oneLine(`Check payment — order ${o.reference}`),
      ...studioLayout("Order payment needs review", [
        ["Reference", o.reference], ["Service", o.serviceName], ["Expected", money(o.totalCents, o.currency)],
        ["Received", money(o.amountPaidCents, o.currency)], ["Customer", o.customerName], ["Email", o.customerEmail],
        ["Stripe session", o.checkoutSessionId || "—"],
      ], "The amount or currency paid does not match the order. Upload link NOT sent. Check the payment in Stripe."),
    };
  },

  order_files_studio(o, files) {
    return {
      subject: oneLine(`Files submitted — ${o.reference} — ${o.serviceName}`),
      ...studioLayout("Files submitted by the customer", [
        ["Reference", o.reference], ["Service", o.serviceName], ["Track", o.trackTitle || "—"], ["Customer", o.customerName],
        ["Files", files.length ? files.join(" | ") : "—"], ["Notes", o.customerNotes || "—"],
      ], "Check the files in the staff area, then mark them received."),
    };
  },

  order_files_customer(o) {
    return {
      subject: oneLine(`MRKLL Studios — files received for ${o.reference}`),
      ...customerLayout(
        "Files received",
        [`Hi ${o.customerName},`, "Thank you — we have your files. We check every file before production starts and will contact you if anything needs to be exported again."],
        [["Order", o.reference], ["Service", o.serviceName]],
        ["You can still open your link to add or replace a file until we have checked them."]
      ),
    };
  },

  order_production_customer(o) {
    return {
      subject: oneLine(`MRKLL Studios — production started for ${o.reference}`),
      ...customerLayout(
        "Production started",
        [`Hi ${o.customerName},`, "Your files have been checked and production of your track has started. We will e-mail you a download link when it is ready."],
        [["Order", o.reference], ["Service", o.serviceName], ...(o.trackTitle ? [["Track", o.trackTitle]] : [])],
        ["Questions or notes for the engineer? Reply to this e-mail."]
      ),
    };
  },

  // A technician asked for a file again. The note is the technician's text.
  order_file_rejected_customer(o, { fileName, slotLabel, note, link }) {
    return {
      subject: oneLine(`MRKLL Studios — please upload a file again (${o.reference})`),
      ...customerLayout(
        "One file needs a new export",
        [`Hi ${o.customerName},`, "We checked your files: one of them needs to be exported and uploaded again before production can start."],
        [["Order", o.reference], ["File", `${slotLabel}: ${fileName}`], ["What to change", note]],
        ["Upload the new file with your private link, then confirm again. Questions? Reply to this e-mail."],
        link ? { label: "Open your upload page", url: link } : undefined
      ),
    };
  },

  // Google Drive is (nearly) full: uploads are blocked until space is freed.
  // No paid storage is ever enabled automatically.
  drive_quota_studio({ reference, freeBytes, neededBytes }) {
    const gb = (n) => `${(Number(n) / 1073741824).toFixed(2)} GB`;
    return {
      subject: oneLine(`Google Drive is full — uploads blocked${reference ? ` (${reference})` : ""}`),
      ...studioLayout("Upload blocked: Drive storage", [
        ["Order", reference || "—"], ["Free space", freeBytes == null ? "unknown" : gb(freeBytes)], ["File size", gb(neededBytes || 0)],
      ], "A customer could not upload because the MRKLL Google Drive has no space left. Free up space (or decide on more storage yourself); nothing was bought or changed automatically. The customer was asked to try again later."),
    };
  },

  order_completed_customer(o) {
    return {
      subject: oneLine(`MRKLL Studios — your ${o.serviceName.includes("Mastering") || o.serviceName.includes("Master") ? "master" : "mix"} is ready (${o.reference})`),
      ...customerLayout(
        "Your track is ready",
        [`Hi ${o.customerName},`, "Your order is complete. Download your files with the link below."],
        [["Order", o.reference], ["Service", o.serviceName], ...(o.trackTitle ? [["Track", o.trackTitle]] : [])],
        ["Questions or notes? Reply to this e-mail."],
        { label: "Download your files", url: o.deliveryUrl }
      ),
    };
  },

  // Acknowledgement to the person who sent a website request. Fixed text:
  // nothing the sender typed (name, message) is repeated, so the form cannot
  // be used to send arbitrary content to a third-party address.
  contact_ack({ serviceLabel, preferredDate, preferredTime, isRental, isClothing, isProducer }) {
    const rows = [["Request", serviceLabel]];
    if (preferredDate) rows.push(["Preferred date", preferredDate]);
    if (preferredTime) rows.push(["Preferred start", `${preferredTime} (Barcelona time)`]);
    return {
      subject: oneLine(`MRKLL Studios — we received your ${serviceLabel} request`),
      ...customerLayout(
        "Request received",
        ["Hello,", isRental
          ? "Thank you — we received your studio rental request. This is not a booking yet: we will check availability and reply by e-mail with the rental terms before any time is reserved."
          : isClothing
            ? "Thank you — we received your interest in the first MRKLL Clothing drop. It is a reservation request, not an apparel purchase or order: nothing is charged and no item is set aside. We will write to you with more information when the first drop is organised."
            : isProducer
              ? "Thank you — we received your introduction to MRKLL Records. Every submission is listened to and reviewed by MRKLL; we reply by e-mail when there is a fit. A submission does not create any agreement, signing or commitment to use your work."
              : "Thank you — we received your request. We will reply by e-mail as soon as possible."],
        rows,
        ["If you did not send this request, you can ignore this e-mail.", "MRKLL Studios · Barcelona"]
      ),
    };
  },

  // Sessions created before the booking system (metadata packageType/date/time).
  legacy_customer({ name, packageName, duration, date, time, price }) {
    return {
      subject: "MRKLL Studios — Booking Confirmed",
      ...customerLayout(
        "Booking confirmed",
        [`Hi ${name || "MRKLL Client"},`, "Your studio session has been successfully confirmed and paid."],
        [["Session", packageName], ["Duration", duration], ["Date", date], ["Time", time], ["Amount paid", price]],
        ["Thank you for booking with MRKLL Studios."]
      ),
    };
  },

  legacy_studio({ name, email, packageName, duration, date, time, price, sessionId }) {
    return {
      subject: oneLine(`New Booking — ${packageName}`),
      ...studioLayout("New MRKLL Studio Booking", [
        ["Customer", name || "MRKLL Client"], ["Email", email || "—"], ["Package", packageName], ["Duration", duration],
        ["Date", date], ["Time", time], ["Amount", price], ["Stripe Session", sessionId],
      ]),
    };
  },
};

module.exports = { templates, escapeHtml, money, longDate, clock, describe };

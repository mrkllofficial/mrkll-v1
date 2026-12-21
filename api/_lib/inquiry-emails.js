"use strict";

// The two e-mails of every request sent from a public form, in the one MRKLL
// layout (api/_lib/mail-layout.js):
//
//   customer confirmation   to the person who wrote: an acknowledgement in the
//                           voice of the part of MRKLL they wrote to (Studios,
//                           Mixing & Mastering, Records, LIVE, partnerships,
//                           press), a structured summary of what they sent,
//                           that the team will review it and contact them
//                           personally, and — always — that it is NOT a
//                           booking, an order or an agreement.
//   team notification       to the studio inbox: everything that was sent,
//                           the date and time, reply-to set to the sender so
//                           the team answers with "Reply".
//
// Used by the Contact and Records forms (api/_lib/inquiry.js) and the
// Recording, Studio Rental, Mix & Master and project requests
// (api/_lib/request-create.js).
//
// Relay safety: the customer confirmation repeats the structured choices and
// a short excerpt of the free text with every web address replaced by
// "[link]", so the form cannot be used to send someone else clickable links.

const L = require("./mail-layout");

// Which voice answers which service.
const GROUP_OF = {
  recording: "studio", rental: "studio", content: "studio",
  mixing: "mix", mastering: "mix", mixmaster: "mix", mix: "mix",
  records: "records", producer: "producer",
  live: "live", clothing: "partnership", partnership: "partnership",
  press: "press", other: "other",
};

const RECEIPT_ONLY = "This e-mail confirms that we have received your message. It does not confirm a booking, an order or an agreement.";

const COPY = {
  studio: {
    brand: "MRKLL Studios",
    subject: "Your request to MRKLL Studios has been received",
    heading: "Your request has been received.",
    lead: "Thank you for contacting MRKLL Studios. Your request has reached our team.",
    next: "We will review the information you provided and contact you personally as soon as possible to confirm availability and the next steps.",
    summary: "Your request",
    note: "This e-mail confirms that we have received your request. It is not a booking confirmation: no date or time is reserved and nothing is charged until our team confirms it with you.",
  },
  mix: {
    brand: "MRKLL Studios · Mixing & Mastering",
    subject: "Your mixing and mastering request has been received",
    heading: "Your request has been received.",
    lead: "Thank you for your request. It has reached the MRKLL team.",
    next: "We will review it and contact you personally to confirm the service, the total and how to send us your files.",
    summary: "Your request",
    note: "This e-mail confirms that we have received your request. It is not an order confirmation: nothing is charged and no work starts until our team confirms it with you.",
  },
  records: {
    brand: "MRKLL Records",
    subject: "Your submission to MRKLL Records has been received",
    heading: "Your submission has been received.",
    lead: "Thank you for sending your project to MRKLL Records. It has reached our team.",
    next: "We will listen carefully, evaluate the information you shared and respond to you personally.",
    summary: "Your submission",
    note: "This e-mail confirms that we have received your submission. It is not an offer or an agreement.",
  },
  producer: {
    brand: "MRKLL Records · Producer Network",
    subject: "Your proposal to MRKLL Records has been received",
    heading: "Your proposal has been received.",
    lead: "Thank you for introducing your work to MRKLL. Your proposal has reached our team.",
    next: "We will evaluate your proposal and your work carefully before responding to you personally.",
    summary: "Your proposal",
    note: "This e-mail confirms that we have received your proposal. It is not an offer or an agreement.",
  },
  live: {
    brand: "MRKLL LIVE",
    subject: "Your MRKLL LIVE request has been received",
    heading: "Your request has been received.",
    lead: "Thank you for contacting MRKLL LIVE. Your request has reached our team.",
    next: "We will review the details of your event and contact you personally to discuss dates, format and the next steps.",
    summary: "Your request",
    note: "This e-mail confirms that we have received your request. No date or performance is confirmed until our team agrees it with you.",
  },
  partnership: {
    brand: "MRKLL · Partnerships",
    subject: "Your proposal to MRKLL has been received",
    heading: "Your proposal has been received.",
    lead: "Thank you for your interest in working with MRKLL. Your proposal has reached our team.",
    next: "We will evaluate it carefully before responding to you personally.",
    summary: "Your proposal",
    note: "This e-mail confirms that we have received your proposal. It is not an agreement.",
  },
  press: {
    brand: "MRKLL · Press",
    subject: "Your message to MRKLL has been received",
    heading: "Your message has been received.",
    lead: "Thank you for contacting MRKLL. Your message has reached our team.",
    next: "We will review your request and reply to you personally as soon as possible.",
    summary: "Your message",
    note: RECEIPT_ONLY,
  },
  other: {
    brand: "MRKLL",
    subject: "Your message to MRKLL has been received",
    heading: "Your message has been received.",
    lead: "Thank you for contacting MRKLL. Your message has reached our team.",
    next: "We will review the information you provided and contact you personally as soon as possible.",
    summary: "Your message",
    note: RECEIPT_ONLY,
  },
};

const CLOSING = "Thank you for considering MRKLL.";
const ADD_MORE = "If you would like to add anything, simply reply to this e-mail.";

const groupOf = (service) => GROUP_OF[service] || "other";

// "Ana María López" -> "Ana"; anything odd -> "" (then "Hello,").
function firstName(name) {
  const first = L.oneLine(name).split(" ")[0] || "";
  return /^[\p{L}][\p{L}'’.-]{0,39}$/u.test(first) ? first : "";
}

// Free text repeated to the customer: no web addresses, at most `max` characters.
function excerpt(value, max = 600) {
  const t = String(value || "")
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, "[link]")
    .replace(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|io|es|cat|me|co|app|link|ly|info|biz|xyz|ru|cn)\b\S*/gi, "[link]")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

// "2027-03-01" -> "Monday 1 March 2027"; anything else unchanged.
function longDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ""));
  if (!m) return String(iso || "");
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]))
    .toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}

// ---------------------------------------------------------------------
// Customer confirmation
// ---------------------------------------------------------------------
// { group, name, rows: [[label, value]], message, messageTitle, siteUrl }
function customerConfirmation({ group = "other", name, rows = [], message, messageTitle = "Your message", siteUrl } = {}) {
  const c = COPY[group] || COPY.other;
  const first = firstName(name);
  const hello = first ? `Hello ${first},` : "Hello,";
  const shortMessage = excerpt(message);
  const summaryHtml = rows.some((r) => r && L.oneLine(r[1])) || shortMessage
    ? `${L.label(c.summary)}<div style="height:10px;line-height:10px;font-size:10px;">&nbsp;</div>${L.rows(rows)}${L.textBlock(messageTitle, shortMessage)}`
    : "";
  const body = [
    L.pad(`${L.eyebrow(c.brand)}${L.heading(c.heading)}${L.para(hello)}${L.para(c.lead)}${L.para(c.next, { bottom: 0 })}`, 34, 30),
    summaryHtml ? L.pad(summaryHtml, 0, 0) : "",
    L.pad(`${L.notice(c.note)}${L.para(ADD_MORE, { size: 14, color: L.MUTED, bottom: 0, top: 22 })}`, 0, 30),
    L.pad(L.signature(CLOSING), 0, 32),
  ].join("\n");
  const textOut = [
    c.brand.toUpperCase(),
    "",
    c.heading,
    "",
    hello,
    "",
    c.lead,
    c.next,
    ...(summaryHtml ? ["", `${c.summary.toUpperCase()}`, ...L.textRows(rows), ...(shortMessage ? ["", `${messageTitle}:`, shortMessage] : [])] : []),
    "",
    c.note,
    "",
    ADD_MORE,
    "",
    CLOSING,
    "MRKLL",
    L.SLOGAN,
    "",
    "—",
    ...L.customerFooterText(siteUrl),
  ].join("\n");
  return {
    subject: c.subject,
    html: L.shell({ preheader: `${c.lead} ${c.next}`, body, footer: L.customerFooter(siteUrl), siteUrl }),
    text: textOut,
  };
}

// ---------------------------------------------------------------------
// Team notification (studio inbox only)
// ---------------------------------------------------------------------
// { category, title, subject, reference, contact: [[l, v, {href}]], rows,
//   blocks: [[title, text]], submittedAt, status, action: { href, label }, siteUrl }
function teamNotification({ category, title, subject, reference, contact = [], rows = [], blocks = [], submittedAt, status, action, siteUrl }) {
  const meta = [`Received ${submittedAt}`, reference ? `Reference ${reference}` : ""].filter(Boolean).join("  ·  ");
  const replyName = (contact.find((r) => r[0] === "Name") || [])[1];
  const replyLine = replyName ? `Reply to this e-mail to answer ${L.oneLine(replyName)} directly.` : "Reply to this e-mail to answer directly.";
  const button = action
    ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin-top:26px;"><tr><td style="background-color:${L.RED};"><a href="${L.escapeHtml(L.oneLine(action.href))}" style="display:inline-block;padding:12px 20px;font-family:${L.FONT};font-size:13px;font-weight:bold;letter-spacing:1px;color:${L.WHITE};text-decoration:none;">${L.escapeHtml(L.oneLine(action.label))}</a></td></tr></table>`
    : "";
  const body = [
    L.pad(`${L.eyebrow(category)}${L.heading(title)}${L.para(meta, { size: 13, color: L.MUTED, bottom: 6 })}${L.para(replyLine, { size: 13, color: L.MUTED, bottom: 0 })}`, 32, 26),
    L.pad(`${L.label("Contact")}<div style="height:10px;line-height:10px;font-size:10px;">&nbsp;</div>${L.rows(contact)}`, 0, 26),
    rows.length ? L.pad(`${L.label("Request")}<div style="height:10px;line-height:10px;font-size:10px;">&nbsp;</div>${L.rows(rows)}`, 0, 0) : "",
    L.pad(`${blocks.map(([t, v]) => L.textBlock(t, v)).join("")}${status ? L.notice(status) : ""}${button}`, 0, 34),
  ].join("\n");
  const textOut = [
    title,
    category,
    meta,
    replyLine,
    "",
    "CONTACT",
    ...L.textRows(contact),
    ...(rows.length ? ["", "REQUEST", ...L.textRows(rows)] : []),
    ...blocks.filter(([, v]) => String(v || "").trim()).flatMap(([t, v]) => ["", `${t}:`, String(v).trim()]),
    ...(status ? ["", status] : []),
    ...(action ? ["", `${action.label}: ${action.href}`] : []),
  ].join("\n");
  return {
    subject: L.oneLine(subject).slice(0, 180),
    html: L.shell({ preheader: `${category} · ${replyName || ""}`, tag: "Internal", body, siteUrl }),
    text: textOut,
  };
}

const mailto = (email) => (email ? { href: `mailto:${email}` } : undefined);
const tel = (phone) => (phone ? { href: `tel:${String(phone).replace(/[^\d+]/g, "")}` } : undefined);

// ---------------------------------------------------------------------
// Contact and Records forms (api/_lib/inquiry.js)
// ---------------------------------------------------------------------

function inquiryRows(i, serviceLabel, budgetLabel) {
  return [
    ["Service", serviceLabel],
    ["Artist / Company", i.artist],
    ["Instagram", i.instagram],
    ["Number of tracks", i.tracks ? String(i.tracks) : ""],
    ["Expected deadline", i.deadline ? longDate(i.deadline) : ""],
    ["Budget range", budgetLabel],
  ];
}

// The customer confirmation of an inquiry. Without an inquiry (older calls)
// it is the plain acknowledgement, without a summary.
function clientConfirmation({ siteUrl, inquiry, serviceLabel, budgetLabel } = {}) {
  if (!inquiry) return customerConfirmation({ group: "other", siteUrl });
  const links = inquiry.links && inquiry.links.length;
  const rows = [
    ...inquiryRows(inquiry, serviceLabel, budgetLabel),
    ["Links", links ? `${links} link${links === 1 ? "" : "s"} received` : ""],
  ];
  const message = [inquiry.description, inquiry.notes ? `\n${inquiry.notes}` : ""].join("");
  return customerConfirmation({
    group: groupOf(inquiry.service), name: inquiry.name, rows, message,
    messageTitle: groupOf(inquiry.service) === "records" || groupOf(inquiry.service) === "producer" ? "About you and your music" : "Your message",
    siteUrl,
  });
}

function internalNotification({ inquiry, serviceLabel, budgetLabel, submittedAt, adminUrl, siteUrl }) {
  const i = inquiry;
  const group = groupOf(i.service);
  const collaboration = group === "records" || group === "producer" || group === "partnership";
  const kind = collaboration ? "proposal" : "inquiry";
  return teamNotification({
    category: `${(COPY[group] || COPY.other).brand} · New ${kind}`,
    title: serviceLabel,
    subject: `New ${kind}${i.reference ? ` ${i.reference}` : ""} — ${serviceLabel} — ${i.name}`,
    reference: i.reference ? `${i.reference} (${i.id})` : null,
    contact: [["Name", i.name], ["Email", i.email, mailto(i.email)]],
    rows: [
      ...inquiryRows(i, serviceLabel, budgetLabel),
      ["Reference links", i.links && i.links.length ? i.links.join("\n") : ""],
      ["Sent from", i.page],
    ],
    blocks: [[collaboration ? "About the artist and the project" : "Project description", i.description], ["Additional notes", i.notes]],
    submittedAt,
    status: i.reference
      ? "Pending review. Nothing is booked or confirmed until the team does it in the staff area."
      : "Nothing is booked or agreed until the team confirms it personally.",
    action: adminUrl ? { href: adminUrl, label: "Open in the staff area" } : null,
    siteUrl,
  });
}

// ---------------------------------------------------------------------
// Recording, Studio Rental, Mix & Master and project requests
// (api/_lib/request-create.js)
// ---------------------------------------------------------------------
// r = { group, title, reference, name, email, phone, rows, details, notes, submittedAt, whenText }
function requestEmails(r, siteUrl) {
  const contact = [["Name", r.name], ["Email", r.email, mailto(r.email)], ["Phone", r.phone, tel(r.phone)]];
  const all = [...r.rows, ...(r.details || [])];
  const team = teamNotification({
    category: `${(COPY[r.group] || COPY.other).brand} · New request`,
    title: r.title,
    subject: `New request${r.reference ? ` ${r.reference}` : ""} — ${r.title}${r.whenText ? ` — ${r.whenText}` : ""} — ${r.name}`,
    reference: r.reference,
    contact,
    rows: all,
    blocks: [["Notes", r.notes]],
    submittedAt: r.submittedAt,
    status: "A request, not a booking: nothing is reserved or charged until the team confirms it with the customer.",
    siteUrl,
  });
  const customer = customerConfirmation({
    group: r.group,
    name: r.name,
    // The availability line is the team's note, not a promise to the customer.
    rows: [...(r.reference ? [["Reference", r.reference]] : []), ...all.filter((row) => row[0] !== "Availability"),
      ["Your contact", [r.email, r.phone].filter(Boolean).join(" · ")]],
    message: r.notes,
    messageTitle: "Your notes",
    siteUrl,
  });
  return { team, customer };
}

module.exports = {
  clientConfirmation, internalNotification, customerConfirmation, teamNotification, requestEmails,
  groupOf, excerpt, firstName, longDate, COPY, GROUP_OF, CLOSING, SLOGAN: L.SLOGAN, RED: L.RED,
};

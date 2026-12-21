"use strict";

// E-mails of a project inquiry (/api/contact?op=inquiry, migration 14):
//   clientConfirmation    to the person who wrote: receipt only, exact
//                         wording approved by MRKLL, no booking promise,
//                         no internal data.
//   internalNotification  to the studio inbox: every field of the inquiry,
//                         and (CRM mode only) its reference and a link to
//                         the staff area. In e-mail mode the team answers by
//                         replying (reply-to is the sender).
// Both: real HTML with inline styles and a table layout (Gmail, Apple
// Mail, Outlook), no JavaScript, no web fonts (safe fallback fonts), images
// only from a public HTTPS address, plus a plain-text version. Every
// dynamic value is HTML-escaped.

const { escapeHtml } = require("./emails");

const RED = "#ff1a1a";        // the MRKLL red (css/mrkll.css --red)
const BLACK = "#050505";
const CHARCOAL = "#111111";
const WHITE = "#ffffff";
const SOFT = "#d9d9d9";
const MUTED = "#8c8c8c";
const FONT = "Arial, 'Helvetica Neue', Helvetica, sans-serif";
const SLOGAN = "Where Frequencies Become Reality."; // official slogan, exact wording

const SUBJECT = "We've received your request — MRKLL";
const HEADING = "YOUR REQUEST HAS BEEN RECEIVED.";
const BODY = [
  "Thank you for reaching out to MRKLL.",
  "We've successfully received your request and our team will review the information you've provided.",
  "We'll get back to you as soon as possible to discuss the next steps.",
  "Please note that this email confirms receipt of your inquiry only. Any booking, session or project will be confirmed separately by our team.",
];
const CLOSING = ["Thank you for considering MRKLL.", "MRKLL", SLOGAN];

const oneLine = (v) => String(v === undefined || v === null ? "" : v).replace(/[\r\n]+/g, " ").trim();

// Public HTTPS address of the official logo (the site's icon), or null when
// the site address is not HTTPS (local tests): the e-mail then shows the
// MRKLL wordmark in text only.
function logoUrl(siteUrl) {
  try {
    const u = new URL("/images/icon-192.png", siteUrl);
    return u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

function shell({ preheader, inner, siteUrl, label }) {
  const logo = logoUrl(siteUrl);
  const mark = logo
    ? `<img src="${escapeHtml(logo)}" width="56" height="56" alt="MRKLL" style="display:block;width:56px;height:56px;border:0;outline:none;text-decoration:none;color:${RED};font-family:${FONT};font-size:20px;font-weight:bold;">`
    : `<span style="font-family:${FONT};font-size:26px;font-weight:bold;letter-spacing:4px;color:${WHITE};">MRKLL</span>`;
  const tag = label
    ? `<td align="right" valign="middle" style="font-family:${FONT};font-size:11px;letter-spacing:2px;text-transform:uppercase;color:${MUTED};">${escapeHtml(label)}</td>`
    : "";
  return `<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="supported-color-schemes" content="dark">
<title>MRKLL</title>
</head>
<body style="margin:0;padding:0;background-color:${BLACK};-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%;">
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;color:${BLACK};">${escapeHtml(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${BLACK};">
<tr><td align="center" style="padding:32px 12px;">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background-color:${CHARCOAL};">
<tr><td style="padding:32px 36px 24px 36px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
<td align="left" valign="middle">${mark}</td>${tag}
</tr></table>
</td></tr>
<tr><td style="padding:0 36px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td height="2" style="height:2px;line-height:2px;font-size:2px;background-color:${RED};">&nbsp;</td></tr></table></td></tr>
${inner}
</table>
</td></tr>
</table>
</body>
</html>`;
}

const p = (text, extra = "") =>
  `<p style="margin:0 0 18px 0;font-family:${FONT};font-size:16px;line-height:26px;color:${SOFT};${extra}">${escapeHtml(text)}</p>`;

// ---------------------------------------------------------------------
// Client confirmation
// ---------------------------------------------------------------------

function clientConfirmation({ siteUrl } = {}) {
  const inner = `<tr><td style="padding:32px 36px 8px 36px;">
<h1 style="margin:0 0 26px 0;font-family:${FONT};font-size:26px;line-height:32px;font-weight:bold;letter-spacing:1px;color:${WHITE};">${escapeHtml(HEADING)}</h1>
${BODY.map((t) => p(t)).join("\n")}
</td></tr>
<tr><td style="padding:8px 36px 36px 36px;">
<table role="presentation" width="64" cellpadding="0" cellspacing="0" border="0"><tr><td height="2" style="height:2px;line-height:2px;font-size:2px;background-color:${RED};">&nbsp;</td></tr></table>
<p style="margin:22px 0 6px 0;font-family:${FONT};font-size:16px;line-height:24px;color:${SOFT};">${escapeHtml(CLOSING[0])}</p>
<p style="margin:0 0 4px 0;font-family:${FONT};font-size:16px;line-height:24px;font-weight:bold;letter-spacing:3px;color:${WHITE};">${escapeHtml(CLOSING[1])}</p>
<p style="margin:0;font-family:${FONT};font-size:14px;line-height:22px;color:${RED};">${escapeHtml(CLOSING[2])}</p>
</td></tr>`;
  const text = [HEADING, "", ...BODY.flatMap((t) => [t, ""]), ...CLOSING].join("\n");
  return {
    subject: SUBJECT,
    html: shell({ preheader: "Thank you for reaching out to MRKLL.", inner, siteUrl }),
    text,
  };
}

// ---------------------------------------------------------------------
// Internal notification (studio inbox only)
// ---------------------------------------------------------------------

function internalNotification({ inquiry, serviceLabel, budgetLabel, submittedAt, adminUrl, siteUrl }) {
  const i = inquiry;
  const rows = [
    ["Name", i.name],
    ["Email", i.email],
    ["Artist / Company", i.artist || "—"],
    ["Instagram", i.instagram || "—"],
    ["Service", serviceLabel],
    ["Number of tracks", i.tracks ? String(i.tracks) : "—"],
    ["Expected deadline", i.deadline || "—"],
    ["Budget range", budgetLabel || "—"],
    ["Reference links", i.links && i.links.length ? i.links.join("\n") : "—"],
    ["Submitted", submittedAt],
    ...(i.reference ? [["Inquiry", `${i.reference} (${i.id})`]] : []),
    ["Page", i.page || "—"],
  ];
  // Without a reference the inquiry was e-mailed only (nothing stored): the
  // team answers by replying to this e-mail.
  const heading = i.reference ? `New project inquiry · ${i.reference}` : "New project inquiry";
  const status = i.reference
    ? "Pending review. Nothing is booked or confirmed until the team does it in the staff area."
    : "Reply to this e-mail to answer the client. Nothing is booked or confirmed until the team confirms it.";
  const cell = (label, value) => `<tr>
<td valign="top" style="padding:10px 12px 10px 0;width:150px;font-family:${FONT};font-size:12px;line-height:18px;letter-spacing:1px;text-transform:uppercase;color:${MUTED};border-bottom:1px solid #262626;">${escapeHtml(label)}</td>
<td valign="top" style="padding:10px 0;font-family:${FONT};font-size:15px;line-height:22px;color:${WHITE};border-bottom:1px solid #262626;word-break:break-word;">${escapeHtml(value).replace(/\n/g, "<br>")}</td>
</tr>`;
  const block = (title, value) => value
    ? `<p style="margin:24px 0 8px 0;font-family:${FONT};font-size:12px;letter-spacing:1px;text-transform:uppercase;color:${MUTED};">${escapeHtml(title)}</p>
<p style="margin:0;font-family:${FONT};font-size:15px;line-height:23px;color:${SOFT};white-space:pre-wrap;">${escapeHtml(value).replace(/\n/g, "<br>")}</p>`
    : "";
  const button = adminUrl
    ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin-top:28px;"><tr><td style="background-color:${RED};"><a href="${escapeHtml(adminUrl)}" style="display:inline-block;padding:12px 20px;font-family:${FONT};font-size:14px;font-weight:bold;color:${WHITE};text-decoration:none;">Open in the staff area</a></td></tr></table>
<p style="margin:10px 0 0 0;font-family:${FONT};font-size:12px;line-height:18px;color:${MUTED};word-break:break-all;">${escapeHtml(adminUrl)}</p>`
    : "";
  const inner = `<tr><td style="padding:28px 36px 36px 36px;">
<h1 style="margin:0 0 6px 0;font-family:${FONT};font-size:22px;line-height:28px;font-weight:bold;color:${WHITE};">${escapeHtml(heading)}</h1>
<p style="margin:0 0 20px 0;font-family:${FONT};font-size:13px;line-height:20px;color:${MUTED};">${escapeHtml(status)}</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${rows.map(([l, v]) => cell(l, v)).join("")}</table>
${block("Project description", i.description)}
${block("Additional notes", i.notes)}
${button}
</td></tr>`;
  const text = [
    heading.replace(" · ", " "),
    status,
    "",
    ...rows.map(([l, v]) => `${l}: ${String(v).replace(/\n/g, ", ")}`),
    "",
    "Project description:",
    i.description,
    ...(i.notes ? ["", "Additional notes:", i.notes] : []),
    ...(adminUrl ? ["", `Staff area: ${adminUrl}`] : []),
  ].join("\n");
  return {
    subject: oneLine(`New inquiry${i.reference ? ` ${i.reference}` : ""} — ${serviceLabel} — ${i.name}`).slice(0, 180),
    html: shell({ preheader: `${serviceLabel} · ${i.name}`, inner, siteUrl, label: "Internal" }),
    text,
  };
}

module.exports = { clientConfirmation, internalNotification, SUBJECT, HEADING, BODY, CLOSING, SLOGAN, RED };

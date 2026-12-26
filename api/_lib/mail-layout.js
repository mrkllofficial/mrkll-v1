"use strict";

// The one visual identity of every MRKLL e-mail sent from a public form
// (team notification and customer confirmation): black, white and the
// MRKLL red, one column, generous spacing, no decoration.
//
// E-mail safe on purpose: table layout with inline styles (Gmail, Apple
// Mail, Outlook), no <style>, no classes, no JavaScript, no web fonts
// (Arial / Helvetica), the only image is the official logo from the public
// HTTPS site (left out when the site address is not HTTPS). Every dynamic
// value is HTML-escaped here; callers pass plain text.
//
// Used by api/_lib/inquiry-emails.js (the e-mails of the Contact and
// Records forms and of the Recording, Studio Rental, Mix & Master and
// project requests).

const { escapeHtml } = require("./emails");

const RED = "#ff1a1a"; // the MRKLL red (css/mrkll.css --red)
const BLACK = "#000000";
const CARD = "#0b0b0b";
const LINE = "#232323";
const WHITE = "#ffffff";
const SOFT = "#d6d6d6";
const MUTED = "#8a8a8a";
const FONT = "Arial, 'Helvetica Neue', Helvetica, sans-serif";

const SLOGAN = "Where Frequencies Become Reality."; // official slogan, exact wording
const PUBLIC_EMAIL = "contact@mrkll.com"; // the public address of the website (scripts/site/build.js)
const WHATSAPP = require("../../js/whatsapp.js").DISPLAY_NUMBER; // one source: js/whatsapp.js
const LOCATION = "Barcelona, Spain";

const text = (v) => String(v === undefined || v === null ? "" : v);
const oneLine = (v) => text(v).replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
const html = (v) => escapeHtml(text(v)).replace(/\r?\n/g, "<br>");

function logoUrl(siteUrl) {
  try {
    const u = new URL("/images/icon-192.png", siteUrl);
    return u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

function siteHost(siteUrl) {
  try {
    const u = new URL(siteUrl);
    return u.protocol === "https:" ? u.host : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- blocks

const pad = (inner, top = 0, bottom = 0) =>
  `<tr><td style="padding:${top}px 40px ${bottom}px 40px;">${inner}</td></tr>`;

const eyebrow = (value) =>
  `<p style="margin:0 0 14px 0;font-family:${FONT};font-size:11px;line-height:16px;font-weight:bold;letter-spacing:3px;text-transform:uppercase;color:${RED};">${html(value)}</p>`;

const heading = (value) =>
  `<h1 style="margin:0 0 24px 0;font-family:${FONT};font-size:28px;line-height:34px;font-weight:bold;letter-spacing:0.5px;color:${WHITE};">${html(value)}</h1>`;

const para = (value, { color = SOFT, size = 16, bottom = 16, top = 0 } = {}) =>
  `<p style="margin:${top}px 0 ${bottom}px 0;font-family:${FONT};font-size:${size}px;line-height:${Math.round(size * 1.6)}px;color:${color};">${html(value)}</p>`;

const label = (value) =>
  `<p style="margin:0 0 4px 0;font-family:${FONT};font-size:11px;line-height:16px;font-weight:bold;letter-spacing:2px;text-transform:uppercase;color:${MUTED};">${html(value)}</p>`;

const rule = (width = "100%", color = LINE, h = 1) =>
  `<table role="presentation" width="${width}" cellpadding="0" cellspacing="0" border="0"><tr><td height="${h}" style="height:${h}px;line-height:${h}px;font-size:${h}px;background-color:${color};">&nbsp;</td></tr></table>`;

// A list of [label, value] rows (empty values are left out). A row may carry
// { href } to make its value a link (mailto:/tel: in the team e-mail only).
function rows(list) {
  const kept = (list || []).filter((r) => r && oneLine(r[1]));
  if (!kept.length) return "";
  const cells = kept.map(([l, v, opts]) => {
    const value = opts && opts.href
      ? `<a href="${escapeHtml(opts.href)}" style="color:${WHITE};text-decoration:underline;">${html(v)}</a>`
      : html(v);
    return `<tr>
<td valign="top" width="128" style="width:128px;padding:12px 14px 12px 0;border-top:1px solid ${LINE};font-family:${FONT};font-size:11px;line-height:18px;font-weight:bold;letter-spacing:1.5px;text-transform:uppercase;color:${MUTED};">${html(l)}</td>
<td valign="top" style="padding:12px 0;border-top:1px solid ${LINE};font-family:${FONT};font-size:15px;line-height:22px;color:${WHITE};word-break:break-word;">${value}</td>
</tr>`;
  }).join("");
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-bottom:1px solid ${LINE};">${cells}</table>`;
}

// A titled block of free text (the visitor's message).
function textBlock(title, value) {
  if (!text(value).trim()) return "";
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:24px;"><tr>
<td width="2" style="width:2px;background-color:${RED};font-size:1px;line-height:1px;">&nbsp;</td>
<td style="padding:2px 0 2px 16px;">${label(title)}<p style="margin:6px 0 0 0;font-family:${FONT};font-size:15px;line-height:24px;color:${SOFT};">${html(value)}</p></td>
</tr></table>`;
}

// A short highlighted statement (what this e-mail is, and is not).
function notice(value) {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:28px;background-color:#141414;"><tr>
<td style="padding:16px 18px;font-family:${FONT};font-size:13px;line-height:21px;color:${SOFT};">${html(value)}</td>
</tr></table>`;
}

function signature(closing) {
  return `${rule("48", RED, 2)}
<p style="margin:22px 0 4px 0;font-family:${FONT};font-size:15px;line-height:24px;color:${SOFT};">${html(closing)}</p>
<p style="margin:0 0 4px 0;font-family:${FONT};font-size:15px;line-height:22px;font-weight:bold;letter-spacing:4px;color:${WHITE};">MRKLL</p>
<p style="margin:0;font-family:${FONT};font-size:13px;line-height:20px;color:${RED};">${html(SLOGAN)}</p>`;
}

// ---------------------------------------------------------------- shell

function shell({ preheader, tag, body, footer, siteUrl }) {
  const logo = logoUrl(siteUrl);
  const mark = logo
    ? `<img src="${escapeHtml(logo)}" width="44" height="44" alt="MRKLL" style="display:block;width:44px;height:44px;border:0;outline:none;text-decoration:none;color:${WHITE};font-family:${FONT};font-size:18px;font-weight:bold;">`
    : `<span style="font-family:${FONT};font-size:22px;line-height:28px;font-weight:bold;letter-spacing:6px;color:${WHITE};">MRKLL</span>`;
  const right = tag
    ? `<td align="right" valign="middle" style="font-family:${FONT};font-size:10px;line-height:14px;font-weight:bold;letter-spacing:2.5px;text-transform:uppercase;color:${MUTED};">${html(tag)}</td>`
    : "";
  const foot = footer
    ? `<tr><td style="padding:0 40px;">${rule()}</td></tr>
<tr><td style="padding:22px 40px 34px 40px;font-family:${FONT};font-size:12px;line-height:19px;color:${MUTED};">${footer}</td></tr>`
    : `<tr><td style="padding:0 0 12px 0;font-size:1px;line-height:1px;">&nbsp;</td></tr>`;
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
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;color:${BLACK};">${escapeHtml(oneLine(preheader))}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${BLACK};">
<tr><td align="center" style="padding:28px 10px;">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background-color:${CARD};border:1px solid #1a1a1a;">
<tr><td style="padding:30px 40px 22px 40px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
<td align="left" valign="middle">${mark}</td>${right}
</tr></table>
</td></tr>
<tr><td style="padding:0 40px;">${rule("100%", RED, 2)}</td></tr>
${body}
${foot}
</table>
</td></tr>
</table>
</body>
</html>`;
}

// The footer of every customer e-mail: how to reach MRKLL, and why the
// e-mail was received (a request typed with this address on the website).
function customerFooter(siteUrl) {
  const host = siteHost(siteUrl) || "mrkll.com";
  return [
    `<span style="font-weight:bold;letter-spacing:2px;color:${SOFT};">MRKLL</span> &nbsp;·&nbsp; ${escapeHtml(LOCATION)}<br>`,
    `${escapeHtml(PUBLIC_EMAIL)} &nbsp;·&nbsp; WhatsApp Business ${escapeHtml(WHATSAPP)} &nbsp;·&nbsp; ${escapeHtml(host)}<br><br>`,
    "You received this e-mail because a request was sent with this address on the MRKLL website. If it was not you, you can ignore it.",
  ].join("");
}

function customerFooterText(siteUrl) {
  const host = siteHost(siteUrl) || "mrkll.com";
  return [
    `MRKLL · ${LOCATION}`,
    `${PUBLIC_EMAIL} · WhatsApp Business ${WHATSAPP} · ${host}`,
    "",
    "You received this e-mail because a request was sent with this address on the MRKLL website. If it was not you, you can ignore it.",
  ];
}

// Plain-text rows: "Label: value" (multi-line values indented).
function textRows(list) {
  return (list || []).filter((r) => r && oneLine(r[1]))
    .map(([l, v]) => `${l}: ${text(v).trim().replace(/\r?\n/g, "\n  ")}`);
}

module.exports = {
  escapeHtml, shell, pad, eyebrow, heading, para, label, rule, rows, textBlock, notice, signature,
  customerFooter, customerFooterText, textRows, oneLine, logoUrl,
  RED, WHITE, SOFT, MUTED, FONT, SLOGAN, PUBLIC_EMAIL, WHATSAPP, LOCATION,
};

"use strict";

// js/project-request.js — Request a Project: an e-mail prepared in the
// visitor's own e-mail app (mailto:). The website sends nothing.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const pr = require("../../js/project-request.js");

const TO = { to: "contact@mrkll.com", cc: "" };
const base = {
  name: "Ana López", email: "ana@example.com", phone: "+34 600 000 000", category: "live",
  organisation: "Sala Àurea", city: "Barcelona", subject: "Live showcase in May",
  description: "We run a 300-capacity room in Gràcia.\n\nWe'd love an MRKLL LIVE night — «Señal» edition, 100% live.",
  links: "https://example.com/venue\nhttps://example.com/video?a=1&b=2", timing: "May 2027", notes: "Two dates possible.",
};

// What the e-mail app receives: the mailto: link decoded back.
function decode(url) {
  assert.match(url, /^mailto:/);
  const [addr, query] = url.slice(7).split("?");
  const params = Object.fromEntries(query.split("&").map((kv) => {
    const i = kv.indexOf("=");
    return [kv.slice(0, i), decodeURIComponent(kv.slice(i + 1))];
  }));
  return { to: addr.split(","), ...params };
}

test("the e-mail: to MRKLL, a professional subject with the context, a natural body with every detail", () => {
  const mail = pr.compose(base, TO);
  assert.deepEqual(mail.to, ["contact@mrkll.com"]);
  assert.deepEqual(mail.cc, []);
  assert.equal(mail.subject, "MRKLL LIVE proposal: Live showcase in May — Ana López");
  assert.equal(mail.body, [
    "Hello MRKLL team,",
    "",
    "My name is Ana López and I'm writing to you with a proposal for MRKLL LIVE.",
    "",
    "We run a 300-capacity room in Gràcia.",
    "",
    "We'd love an MRKLL LIVE night — «Señal» edition, 100% live.",
    "",
    "A few more details:",
    "- Category: MRKLL LIVE proposal",
    "- Artist, project or company: Sala Àurea",
    "- City: Barcelona",
    "- Timing: May 2027",
    "- Links:",
    "  https://example.com/venue",
    "  https://example.com/video?a=1&b=2",
    "",
    "Additional information:",
    "Two dates possible.",
    "",
    "You can reach me at ana@example.com or +34 600 000 000.",
    "",
    "Best regards,",
    "Ana López",
  ].join("\n"));
  assert.doesNotMatch(mail.body, /MRK-|reference|sent from the website/i, "no internal codes");
});

test("every category has its own wording; empty fields are left out; nothing is invented", () => {
  const expected = {
    records: "with a proposal for MRKLL Records", artist: "about an artist submission or collaboration",
    producer: "about a collaboration as a producer or beatmaker", live: "with a proposal for MRKLL LIVE",
    venue: "with an enquiry from a venue", creative: "about a creative project",
    collaboration: "about a possible collaboration", other: "with a proposal for MRKLL",
  };
  assert.deepEqual(Object.keys(pr.CATEGORIES).sort(), Object.keys(expected).sort());
  for (const [cat, about] of Object.entries(expected)) {
    const mail = pr.compose({ name: "Leo", email: "leo@example.com", category: cat, subject: "Hello", description: "x".repeat(30) }, TO);
    assert.ok(mail.body.includes(`My name is Leo and I'm writing to you ${about}.`), cat);
    assert.ok(mail.subject.startsWith(pr.CATEGORIES[cat].label + ": Hello — Leo"), cat);
    assert.doesNotMatch(mail.body, /Artist, project or company|City:|Timing:|Links?:|Additional information|undefined|null/, `${cat}: no empty fields`);
    assert.ok(mail.body.includes("You can reach me at leo@example.com."), `${cat}: the customer's address is contact information`);
  }
  assert.equal(pr.compose({ ...base, category: "nonsense" }, TO).subject.split(":")[0], "Proposal", "an unknown category is never guessed");
});

test("the mailto: link: correctly encoded (accents, emoji, & # + ? =, line breaks as CRLF) and decodes back exactly", () => {
  const mail = pr.compose({ ...base, notes: "100% + tax = ok? #1 & more 🎤\nñ ü é à ç" }, { to: "contact@mrkll.com", cc: "team@mrkll.test, contact@mrkll.com" });
  const url = pr.mailtoUrl(mail);
  assert.ok(url.startsWith("mailto:contact@mrkll.com?cc=team@mrkll.test&subject="), "recipient, then CC (the To address is not repeated in CC)");
  assert.doesNotMatch(url.split("?")[1], /[ \n]/, "no raw space or line break in the link");
  assert.ok(url.includes("%0D%0A") && !/%0A(?<!%0D%0A)/.test(url.replace(/%0D%0A/g, "")), "line breaks as CRLF");
  assert.ok(url.includes("%2B") && url.includes("%26") && url.includes("%23"), "+ & # are encoded");
  const d = decode(url);
  assert.deepEqual(d.to, ["contact@mrkll.com"]);
  assert.equal(d.cc, "team@mrkll.test");
  assert.equal(d.subject, mail.subject);
  assert.equal(d.body, mail.body.replace(/\n/g, "\r\n"));
  assert.ok(d.body.includes("100% + tax = ok? #1 & more 🎤\r\nñ ü é à ç"));
});

test("long descriptions are kept in full; control and direction characters are removed", () => {
  const description = ("Una descripción larga, con acentos y ñ. ").repeat(70).trim(); // ~2800 characters, under the 3000 field limit
  const mail = pr.compose({ ...base, description, name: "Ana\u202e López\u0000" }, TO);
  assert.ok(mail.body.includes(description), "the customer's description is never shortened");
  assert.ok(mail.body.includes("My name is Ana López"), "no hidden characters in the name");
  assert.doesNotMatch(mail.body + mail.subject, /[\u0000-\u0008\u202e]/);
  assert.equal(decode(pr.mailtoUrl(mail)).body, mail.body.replace(/\n/g, "\r\n"));
});

test("recipients: only valid addresses; several To addresses and CC supported", () => {
  assert.deepEqual(pr.addresses("a@mrkll.test, b@mrkll.test;c@mrkll.test bad nope@"), ["a@mrkll.test", "b@mrkll.test", "c@mrkll.test"]);
  const mail = pr.compose(base, { to: "a@mrkll.test,b@mrkll.test", cc: "c@mrkll.test" });
  assert.equal(pr.mailtoUrl(mail).split("?")[0], "mailto:a@mrkll.test,b@mrkll.test");
});

test("the page never claims the project was sent, and nothing reaches our server", () => {
  const src = fs.readFileSync(path.join(__dirname, "../../js/project-request.js"), "utf8");
  assert.equal(pr.READY, "Your email is ready. Review the message and press Send in your email application to submit your project to MRKLL.");
  assert.ok(src.includes("Your email is ready. ") && src.includes("Review the message and press Send in your email application to submit your project to MRKLL."));
  assert.doesNotMatch(src, /successfully sent|email delivered|has been received|request sent/i);
  assert.doesNotMatch(src, /fetch\(|XMLHttpRequest|sendBeacon|\/api\//);
  for (const part of ["Copy address", "Copy subject", "Copy message", "No email app opened?", "data-mail-body"]) assert.ok(src.includes(part), part);
});

"use strict";

// Producer Network and Clothing interest go through /api/contact (e-mail
// only, nothing stored) and are never accepted as WhatsApp project requests.

const test = require("node:test");
const assert = require("node:assert/strict");
const { SERVICES, PROJECT_SERVICES, validateContact } = require("../../api/contact");
const { templates } = require("../../api/_lib/emails");

test("contact accepts the producer and clothing services", () => {
  assert.equal(SERVICES.producer, "Records — Producer Network");
  assert.equal(SERVICES.clothing, "Clothing — First Drop Interest");
  for (const service of ["producer", "clothing"]) {
    const r = validateContact({ name: "Ana García", email: "ana@example.com", service, message: "Location: Barcelona\nA short message.", website: "", elapsedMs: 9000 });
    assert.ok(r && !r.error, `${service}: ${JSON.stringify(r && r.error)}`);
  }
});

test("producer and clothing are not project (WhatsApp booking) services", () => {
  assert.ok(!("producer" in PROJECT_SERVICES));
  assert.ok(!("clothing" in PROJECT_SERVICES));
  for (const key of Object.keys(SERVICES)) if (key !== "producer" && key !== "clothing") assert.equal(PROJECT_SERVICES[key], SERVICES[key]);
});

test("acknowledgements: clothing is a reservation request, not a purchase or order; producer makes no commitment", () => {
  const clothing = templates.contact_ack({ serviceLabel: SERVICES.clothing, isClothing: true });
  const text = JSON.stringify(clothing);
  assert.match(text, /a reservation request, not an apparel purchase or order/);
  assert.ok(!/\bfree\b|non-binding/i.test(text), "no 'free' or 'non-binding'");
  assert.ok(!/paid|payment received|order confirmed/i.test(text));
  const producer = JSON.stringify(templates.contact_ack({ serviceLabel: SERVICES.producer, isProducer: true }));
  assert.match(producer, /does not create any agreement, signing or commitment/);
});

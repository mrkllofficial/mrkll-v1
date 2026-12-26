# Changing the WhatsApp Business number

The site uses one WhatsApp Business number, written in **one place**:
`js/whatsapp.js`, the line

```js
var DISPLAY_NUMBER = "+34 644 624 313";
```

Everything else is derived from it:

| Where | How it gets the number |
| --- | --- |
| `wa.me` links in every request journey (Recording, Studio Rental, Mixing & Mastering, project requests) | `NUMBER` = the digits of `DISPLAY_NUMBER` |
| Generated pages (`{{whatsapp}}`, `{{whatsapp-url}}` in `scripts/site/pages/`) | `scripts/site/build.js` reads `js/whatsapp.js` |
| Server message when online payment is off (`api/_lib/payments-gate.js`) | requires `js/whatsapp.js` |

## Steps when the new number arrives

1. Replace the value of `DISPLAY_NUMBER` in `js/whatsapp.js` (international
   format: `+`, country code, then the number; spaces are allowed).
2. Run `npm run site` to regenerate the pages.
3. Update the expected number in the tests that pin it on purpose (so a
   wrong number can never ship unnoticed):
   `tests/unit/whatsapp.test.js`, `tests/unit/site.test.js`,
   `tests/e2e/site.e2e.test.js`, `tests/e2e/checkout.e2e.test.js`,
   `tests/e2e/orders.e2e.test.js`
   (search for the old digits, for example `34644624313`).
4. Update the number in `docs/whatsapp-booking.md`.
5. Run `npm run site:check && npm test`.

WhatsApp still appears only as the last step of a registered request; no
floating button and no other WhatsApp link is added by changing the number.

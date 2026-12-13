# WhatsApp-first booking requests

Since December 2026 every public booking journey ends in a **request on
WhatsApp Business**, not in an online payment.

Official number: **+34 644 136 936** — `https://wa.me/34644136936`.
It lives in one place, `js/whatsapp.js` (`NUMBER`), and is repeated in
`js/site-config.js` for the floating WhatsApp button. The site generator and
the tests read it from there.

## Journeys

| Journey | Page | Script | What the customer chooses |
|---|---|---|---|
| Recording session | `checkout.html` | `js/booking.js` | package, date, start time (real availability), name, e-mail, phone, notes |
| Studio rental | `studio-rental.html` | `js/rental.js` | duration, date, start time (real availability, or a typed time to confirm), people, use, contact, notes |
| Mixing & Mastering | `order.html?service=…` | `js/order.js` | service (from the product page), artist, track, contact, notes |
| Other projects | `booking.html` | `js/booking-form.js` | service, option, project type, preferred date/time, contact, details |

Each page shows the complete summary with the price, VAT where it applies,
and the total, plus a **“Preview your WhatsApp message”** panel showing the
exact text. The **“Request Confirmation on WhatsApp”** button checks the form
(the same validation as before) and opens WhatsApp with the message already
written. The customer presses **Send** in WhatsApp.

The message is written in English. It contains: the service and package or
option, the date, time and duration, the selected options, the price (VAT
included, or net + VAT + total for Mixing & Mastering), the contact details,
the notes, and a reference such as `MRK-REC-7K3QZP2A`. It contains no
payment details. Free-text notes are limited to 1,000 characters, so the
link opens reliably on every device.

## Statuses

| Status | Meaning | Who sets it |
|---|---|---|
| Prepared | The summary is complete and WhatsApp was opened. | The page shows it. |
| Sent | The customer pressed Send in WhatsApp; it is awaiting confirmation. | Visible only in WhatsApp; the website cannot see it. |
| Confirmed | MRKLL confirmed the booking. | MRKLL staff only, in WhatsApp (and in the staff agenda once migration 5 is applied). |
| Declined / cancelled | It could not be offered, or it was withdrawn. | MRKLL staff, in WhatsApp. |

**Nothing is reserved, held, blocked or charged when a request is prepared
or sent.** The calendars keep showing the real availability for everyone:
shared-room conflicts, buffers, opening hours and holidays are unchanged.
A time becomes a booking only when staff enter it (for example as a staff
entry in the agenda), and only then does it disappear from the public calendar.

### Duplicates

- One click opens one WhatsApp window. Further clicks within 3 seconds are
  ignored, and the button is disabled for that time.
- The reference is derived from the request content. The same request opened
  again keeps the same reference, so a duplicate is easy to recognise in the
  chat; the page also tells the customer they already prepared it. Any change
  to the request gives it a new reference.
- The Rental calendar marks a time as “Requested from this device”. This is
  stored in this browser only (date, start time and duration, no personal
  data), and the time is never blocked.

### Privacy

The customer's details travel only inside the WhatsApp message (the `text`
parameter of the wa.me link). They are not sent to this website's server,
not put in the page URL, and not stored in the browser. The forms are never
submitted to another site (CSP `form-action 'self'`).

## Online payments: switched off, infrastructure kept

No public page links to Stripe Checkout any more. The Stripe integration is
unchanged and still tested: checkout sessions, the webhook, slot holds, mix
orders, the upload portal, `booking-success.html` and `order-success.html`.

The two routes that would **start** a payment,
`POST /api/create-checkout-session` and `POST /api/mix-orders?op=create`,
answer `403 ONLINE_PAYMENTS_DISABLED` unless the deployment sets
`ONLINE_PAYMENTS=enabled` (see `api/_lib/payments-gate.js`). This check runs
before any database or Stripe call, so no hold, order or session can be
created. Do not set this variable unless online payments are deliberately
re-introduced (the public pages would also need their payment buttons back).

## Known limitations

- The website cannot know whether the customer pressed Send in WhatsApp.
- Requests are recorded nowhere on the website: the WhatsApp chat is the
  record. Staff should note confirmed bookings in the agenda (migration 5) so
  that the public calendar stops offering the time.
- Mixing & Mastering: the private upload portal exists only for orders paid
  through the (now disabled) online checkout. After confirming on WhatsApp,
  staff tell the customer how to send the files.
- Without JavaScript the calendars and the WhatsApp button do not work. The
  pages then point to the WhatsApp number and the e-mail address.
- `contact.html` and the Records demo form remain e-mail contact forms
  (`/api/contact`). They are not booking journeys.

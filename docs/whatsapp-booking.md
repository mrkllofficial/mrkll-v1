# WhatsApp-first booking requests

> **Current state (22 December 2026) — this replaces anything older below.**
> Recording (`checkout.html`), Studio Rental, Mixing & Mastering
> (`order.html`), the Contact form (studio questions, custom sessions,
> content creation, Records services, press) and Clothing are sent by the
> customer **on WhatsApp**: “Continue on WhatsApp” checks the form and
> opens the official conversation with the request written as a normal
> message, every selection included (`createWhatsAppFlow` and `letter` in
> `js/whatsapp.js`; `js/inquiry-form.js` for Contact). No reference code is
> written into the message. Nothing is sent to our server; the page shows
> “Not sent yet — press Send in WhatsApp” and an “Open WhatsApp” button.
> Proposals (Records, artists, producers, MRKLL LIVE, venues,
> collaborations) go to **Request a Project** (`booking.html`,
> `js/project-request.js`), which prepares an e-mail in the customer's own
> e-mail app. The website sends no e-mail.
> Questions about a service (another date or package for Recording,
> Rental, Mixing, Records services) go to the Contact form with the
> service preselected — `contact.html?service=recording&package=pro`
> keeps the package chosen on the calendar in the message. The journey
> table and the two-step description below are kept for history: the
> “Other projects” row (`js/booking-form.js`) and the server registration
> step no longer exist on the public site.

Since December 2026 every public booking journey ends in a **request on
WhatsApp Business**, not in an online payment.

Official number: **+34 644 136 936** — `https://wa.me/34644136936`.
It lives in one place, `js/whatsapp.js` (`NUMBER`). The site generator and
the tests read it from there.

**WhatsApp is only the final step.** There is no floating WhatsApp button,
no WhatsApp link in the header, footer or menus, and no WhatsApp call to
action on the landing pages or while the customer is choosing a service.
The only WhatsApp action on the public site is **“Continue to WhatsApp”**,
created by `js/whatsapp.js` after the customer has chosen the service,
configured it, entered their details and registered the request. The
contact page lists the number as ordinary contact information (plain text,
no link). `tests/unit/site.test.js` and `tests/e2e/site.e2e.test.js`
(“WhatsApp only at the final step”) check every page, on mobile and
desktop.

**One exception: Clothing reservations.** On `clothing.html` WhatsApp *is*
the reservation channel. Each product has one **“Reserve via WhatsApp”**
link (two in total), written into the page by the site generator
(`{{clothing-reserve-url IMG-xx "Product"}}`) from
`clothingReservation()` in `js/whatsapp.js`: the product name, the size
when sizes exist, “a reservation request and not a purchase or confirmed
order”, and the public URL of the product image (sent as a link; WhatsApp
does not attach it). Nothing is registered, sold or paid on the website.
The tests allow exactly these two links and nothing else.

## Journeys

| Journey | Page | Script | What the customer chooses |
|---|---|---|---|
| Recording session | `checkout.html` | `js/booking.js` | package, date, start time (real availability), name, e-mail, phone, notes |
| Studio rental | `studio-rental.html` | `js/rental.js` | duration, date, start time (real availability, or a typed time to confirm), people, use, contact, notes |
| Mixing & Mastering | `order.html?service=…` | `js/order.js` | service (from the product page), artist, track, contact, notes |
| Other projects | `booking.html` | `js/booking-form.js` | service, option, project type, preferred date/time, contact, details |

Each page shows the summary with the price, VAT where it applies, and the
total while the customer chooses. Sending takes **two steps, both started by
the customer**:

1. **Register Request.** The form is checked (the same validation as
   before), then the page registers the request on the server
   (`POST /api/contact?op=request`, see `api/_lib/request-create.js`) and
   receives a server reference such as `MRK-R-7K3QZP2A`. Only the kind of
   request, the service, the date and the start time are sent — never the
   name, e-mail, phone or notes.
2. **Final request summary, then “Continue to WhatsApp”.** The status area
   shows the final summary — service, package, date and time, duration,
   total with VAT, the reference and *“Awaiting MRKLL confirmation — not a
   booking yet”* — then one real link (`<a href="https://wa.me/…">`,
   “Continue to WhatsApp”) with the message written out, reference
   included, and a “Read the message before sending” panel with the exact
   text. The customer presses the link and presses **Send** in WhatsApp.
   The page never opens WhatsApp by itself and never says that the message
   was sent or that the booking is confirmed.
   If the customer changes anything afterwards (date, time, package, a
   detail or a note), the final step is withdrawn (“You changed your
   request…”) so a stale summary or message can never be sent; registering
   again keeps the same reference when the date, time and service are the
   same.

If registration fails (no connection, server or database unavailable,
migration 9 not applied, rate limit…), the page says **“Not registered”**:
the request has no reference and MRKLL will identify it by hand. The same
final summary is shown with “Reference: None — not registered”, and
“Continue to WhatsApp without a reference” is still offered, with
`Reference: none — not registered on the website` in the message, so the
customer can always reach MRKLL; they can also try registering again.

The message is written in English. It contains: the service and package or
option, the date, time and duration, the selected options, the price (final, VAT
included, with "of which VAT (21 %)" and "Net amount" — the same for every
service), the contact details,
the notes, and the server reference. It contains no payment details.
Free-text notes are limited to 1,000 characters, so the link opens reliably
on every device.

## Statuses

| Status | Meaning | Who sets it |
|---|---|---|
| Pending (`prepared`) | Registered on the website; the customer has the WhatsApp link. | The page, through the server. |
| Sent | The customer pressed Send in WhatsApp. | Visible only in WhatsApp; the website cannot see it. |
| Contacted | Staff are talking to the customer about it. | Staff, *WhatsApp requests* panel. |
| Confirmed | Booked in the agenda (Recording, Rental, project) or confirmed as an order (Mix & Master). | Staff only. |
| Declined / Withdrawn | Could not be offered, or the customer withdrew it. Optional note. | Staff. |
| Expired | Not confirmed and its time has passed, or 90 days old. | Automatic. |

**A request never reserves, holds or blocks anything.** It is not read by
the public calendar (`get_availability`, `slot_is_free`, `get_occupancy`), so
several customers may request the same time. A time leaves the public
calendar only when staff confirm a request (or add an entry in the agenda).

### Staff: the *WhatsApp requests* panel (`studio-admin.html`)

- Tabs per status with counts (Open = Pending + Contacted), search by
  reference, filters by service and date, and the full details of each
  request: requested time, price snapshot, when it was registered, contacted
  and decided, who decided, and when it expires.
- Warnings: **conflicts** (bookings, cleaning buffers, closures that now
  overlap the requested time), **other open requests** for an overlapping
  time, and **less than 24 hours ahead**.
- Actions: *Mark as contacted*, *Decline*, *Withdrawn by customer* (each
  with an optional note) and:
  - **Confirm booking** (Recording, Rental, project): staff copy the name —
    and optionally e-mail and phone — from the WhatsApp chat, and may change
    the time or amount (the change is recorded). A project request is booked
    as a Recording session or a Studio rental. In one database transaction
    the request is locked and re-checked, the agenda is checked again under
    lock (overlaps, 30-minute buffer, closures), the booking is created and
    linked, and the change log is written. If the time is no longer free,
    **nothing changes**: the request stays open and the other requests are
    not declined automatically. Two conflicting confirmations can never both
    succeed. A start less than 24 hours ahead needs the explicit
    *short-notice exception* tick, which is recorded in the change log and
    never skips the overlap, buffer or closure checks.
  - **Confirm order** (Mix & Master): see below.
- Staff-confirmed Recording sessions appear in the agenda as *Recording
  session (staff)*, separate from sessions booked online.

### Mix & Master: confirmed by staff, without online payment

*Confirm order* creates a Mixing & Mastering order with status **confirmed**
and payment method **manual**: `confirmed_by` and `confirmed_at` are set,
while `paid_at`, `amount_paid_cents` and every Stripe field stay empty (a
database constraint enforces it). The total must equal the catalogue price
(VAT included), otherwise nothing is created. The same request confirmed
twice returns the same order.

The order then works exactly like a paid one — the same private upload link
(HMAC token, only its SHA-256 stored, expiry, revocation, renewal), the same
portal, resumable uploads straight to Google Drive (originals never changed),
analysis and production steps. Staff see the link once, can **copy** it or
**share it on WhatsApp** (to the customer's number), and can also have it
**e-mailed** (“Order confirmed — awaiting files”; it says that nothing is
charged through the link and payment is arranged directly with MRKLL). The
staff list shows *Confirmed by staff (no online payment)* and *Confirmed —
awaiting files*; nothing is ever shown or recorded as paid. A manual order
without files can be cancelled by staff (its link is revoked).

### Duplicates

- While a request is being registered the button is disabled; extra clicks
  are ignored.
- Each browser tab has a random key (sessionStorage). The idempotency key
  sent to the server is that key plus a short hash of the kind, service,
  date and time (and, for Mix & Master, the track title). Pressing again —
  after a double click, a lost answer or a reload — returns **the same
  request and reference**, and the page says so. Notes or contact details
  never become part of the key.
- The Rental calendar still marks a time as “Requested from this device”
  (this browser only: date, start time and duration). It is never blocked.

### Anti-abuse

The registration reuses the checks of the contact form: allowed origin,
hidden honeypot field, minimum time on the page, an in-memory limit per
address and per instance; then, in the database, at most 10 requests per
hour per address (keyed hash with `BOOKING_IP_SALT`, never the address
itself) and 300 per hour in total.

### Privacy and retention

- The customer's details travel only inside the WhatsApp message. They are
  not sent to this website's server, not put in the page URL and not stored
  in the browser. The forms are never submitted to another site
  (CSP `form-action 'self'`).
- A request row holds no personal data: kind, service, time, price snapshot,
  status, staff note. The address hash is removed after 2 days.
- Unconfirmed requests expire when their time has passed (or after 90 days)
  and are **deleted 90 days after registration**. Confirmed requests,
  bookings and every financial record are never deleted automatically.
- Mix & Master orders — and their audio — are never deleted automatically:
  completed orders stay until staff archive them by hand (archiving deletes
  nothing).
- Housekeeping runs inside the registration and the staff list: no
  scheduler or background job is needed.

### Database

Migration 9 (`20261218000000_booking_requests.sql`, needs migrations 4 and
5) and migration 10 (`20261219000000_mix_manual_orders.sql`, needs 6, 7 and
9). Order: 4 → 5 → 6 → 7 → 8 → 9 → 10 → 11 → 12 (11 and 12: final
VAT-inclusive prices, see `docs/pricing-and-email.md`). Until migration 9 is applied
on a deployment, registration answers `503 REQUESTS_NOT_INSTALLED`: the page
shows the “Not registered” fallback and WhatsApp still works.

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
- A request is linked to its WhatsApp chat only through the reference in the
  message: a customer who deletes it must be identified by hand, like an
  unregistered request.
- Google Drive: the upload path is tested only against a simulated Drive
  client. The live Google Drive test (docs/drive-poc-checklist.md) is still
  outstanding.
- Without JavaScript the calendars and the request buttons do not work. The
  pages then point to the WhatsApp number and the e-mail address.
- `contact.html` and the Records demo form remain e-mail contact forms
  (`/api/contact`). They are not booking journeys.

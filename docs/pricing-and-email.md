# Prices, VAT and request e-mails

## 1. Final approved catalogue (December 2026): VAT included, every price ends in ,89

**Rule.** Every price shown on the website is the **final price, 21 % VAT
included**. The customer pays exactly the price shown: VAT is never added
on top — not on a summary, a confirmation, a WhatsApp message, an e-mail or
at checkout. Net and VAT are only a breakdown, worked out **backwards** from
the final price and shown separately.

One authoritative source: **`api/_lib/catalog.js`** (`grossCents` of every
item). The site generator (`scripts/site/build.js`) renders every page price
and breakdown from it; the request API copies the price into each request
from it; the database copies (`packages.price_cents`, `mix_services.gross_cents`)
are checked against it. Browser mirrors (`js/order-config.js`) are tested
against it and migration 12. The browser never decides an amount.

| Service | Duration | Price (VAT incl.) | Net | IVA 21 % | Sold |
|---|---|---|---|---|---|
| Studio Rental (self-operated, no engineer) | 2 h | €39.89 | €32.97 | €6.92 | request (nothing charged online) |
| Studio Rental | 4 h | €74.89 | €61.89 | €13.00 | request |
| Studio Rental | 6 h | €109.89 | €90.82 | €19.07 | request |
| Studio Rental | Full day — 8 h | €149.89 | €123.88 | €26.01 | request |
| Recording Starter (with engineer) | 2 h | €64.89 | €53.63 | €11.26 | request (internal Stripe: one line of €64.89) |
| Recording Pro (with engineer) | 4 h | €119.89 | €99.08 | €20.81 | request (one line of €119.89) |
| Recording Legend (with engineer) | 6 h | €169.89 | €140.40 | €29.49 | request (one line of €169.89) |
| Mix — Beat + Vocals | per track | €89.89 | €74.29 | €15.60 | request (internal Stripe: one line of €89.89) |
| Mix — Full Stems | per track | €143.89 | €118.92 | €24.97 | request |
| Mastering | per track | €49.89 | €41.23 | €8.66 | request |
| Mix + Master — Beat + Vocals | per track | €129.89 | €107.35 | €22.54 | request (saves €9.89 against €89.89 + €49.89) |
| Mix + Master — Full Stems | per track | €179.89 | €148.67 | €31.22 | request (saves €13.89 against €143.89 + €49.89) |

Previous prices, for the record: Rental €39.90 / €74.90 / €109.90 / €149.90;
Recording €69.90 / €129.90 / €189.90 (migration 8; €120 / €200 / €280 in the
original seed), then €69.89 / €129.89 / €189.89 (migration 11), then
€64.89 / €129.89 / €189.89 (migration 12); Mixing &
Mastering were net + 21 % VAT (€89 + VAT = €107.69, €119 → €143.99,
€49 → €59.29, €138 → €166.98, €168 → €203.28), then €107.89 / €143.89 /
€59.89 / €166.89 / €203.89 (migration 11), then Mix + Master €158.89 /
€198.89 (migration 12: more than the mix and the mastering apart). The table
above (migration 12 for the single Mix & Master services, migration 13 for
Recording Pro and Legend, confirmed by MRKLL on 20 December 2026, migration
15 for the two Mix + Master bundles, approved by MRKLL on 23 December 2026)
is the final approved catalogue. The site build stops if a Mix + Master
bundle does not cost less than its mix plus the mastering, and the pages
show the saving ("You save €9.89" / "€13.89"), computed from the catalogue.

VAT split of a final price, integer cents (`catalog.splitGross`, the same in
`js/whatsapp.js` `priceSplit` and in the SQL of migrations 11, 12, 13 and 15):
`net = round(price × 10000 / (10000 + 2100))`, `VAT = price − net`, so
`net + VAT = price` always (no double VAT, no rounding drift).

How the price is shown everywhere (one wording):

- pages: "€119.89 VAT included", breakdown "Net €99.08 · VAT 21 % €20.81 (included)";
- request summaries: "Total — €119.89 (VAT included: €99.08 net + €20.81 VAT 21 %)";
- WhatsApp message: "Total: €119.89 (VAT included)", "of which VAT (21 %): €20.81",
  "Net amount: €99.08";
- e-mails: "Total paid (VAT included)", "of which VAT 21 %", "Net amount";
- staff panel: "€89.89 VAT included (of which VAT €15.60, net €74.29)".

Where each part is stored:

- Recording: `packages.price_cents` (final price) → copied into
  `bookings.price_cents`; Stripe metadata carries gross, net, tax, rate.
- Requests (all journeys): `booking_requests` stores gross, net, VAT and
  rate as a snapshot (migration 9; net + VAT = gross is enforced).
- Mix & Master: `mix_services.gross_cents` is the final price, `net_cents`
  its net part (a check keeps them consistent, migration 11; final prices,
  migration 12);
  `mix_orders` stores net, VAT and total = the final price.
- Rental: not in the database catalogue; the price is copied into the
  request from `api/_lib/catalog.js`.

### Tax treatment (to be confirmed by the studio's tax adviser)

Every item carries its own tax entry (`TAX.ES_IVA_GENERAL`, 21 %): services
performed at the studio in Barcelona (rental, recording) and electronically
delivered mixing/mastering to **consumers** are taxed with Spanish IVA at
the general rate. **Not implemented:** reverse charge for business
customers in other EU countries, or any other rate — such a customer must
be invoiced manually.

### Drift protection

If the price stored in the booking database differs from the catalogue:

- `GET /api/availability` still serves the room calendar, with
  `package.bookableOnline: false` (no online payment with that stored
  price), `package.requestable` and the published (catalogue) price. Outside
  Production it adds a `priceCheck` diagnostic that names the migrations
  still missing, worked out from the stored amount
  (`catalog.recordingDriftDetail`), e.g. "Package pro: stored €129.89,
  catalogue €119.89. Left by migration 11 or migration 12. Still to apply:
  20261222000000_recording_progressive_prices.sql (migration 13) …";
- **price-only drift, online payments off** (`ONLINE_PAYMENTS` not
  `enabled`, the WhatsApp-first site): `requestable: true` — the calendar
  stays open and requests work normally. A request always stores the
  catalogue price (`booking_requests.gross_cents`), and staff confirmation
  books that price (`request_confirm` uses the request's price, never
  `packages.price_cents`), so the stale stored amount is never shown,
  stored or charged. This is the Staging state while migration 13 is not
  applied (Pro €129.89, Legend €189.89 stored);
- **a different stored duration, or any price drift with online payments
  on**: `requestable: false` — the checkout page says online booking for
  this session is paused while prices are updated, and offers the project
  request form instead;
- `POST /api/create-checkout-session` refuses with `503 PRICE_CONFIG_MISMATCH`
  in every drift case;
- `mix_create_order` / `mix_confirm_request` refuse an amount that is not
  the catalogue's final price.

Covered by `tests/unit/availability.test.js`,
`tests/integration/final-prices.test.js` and, in a real browser on the
real schema, `tests/e2e/booking-matrix.e2e.test.js` (Pro set to €129.89:
calendar open, €119.89 shown, request and booking at €119.89, online
payment refused).

### Database migrations for prices (approval required, NOT executed)

- Migration 8 `20261217000000_final_prices.sql` (€X.90) and migration 11
  `20261220000000_vat_inclusive_89.sql` (VAT-inclusive Mix structure, ,89
  prices) — kept byte-for-byte unchanged (their hashes were presented for
  review). Migration 11 also replaces the two Mix order functions so that
  VAT = final price − net.
- **Migration 12 `20261221000000_final_catalogue.sql`** (forward-only, data
  only): Recording Starter 6489 (Pro 12989, Legend 18989 unchanged); Mix
  gross 8989 / 14389 / 4989 / 15889 / 19889 with the net part in one
  statement. Requires migration 11. Accepts only migration 11's price or the
  new one for each row, otherwise stops and rolls back naming the rows
  ("adjusted by hand?"). Safe to re-run. After it, migrations 8 and 11 refuse
  to run again (their guards do not know these prices) and change nothing.
- **Migration 13 `20261222000000_recording_progressive_prices.sql`**
  (forward-only, data only): Recording Pro 11989 and Legend 16989 (Starter
  6489 unchanged), so the price per hour goes down with the session length
  (€32.45, €29.97, €28.32). Requires migration 12. Accepts only migration
  12's price or the new one for each row, otherwise stops and rolls back
  naming the rows. Safe to re-run. After it, migrations 8, 11 and 12 refuse
  to run again and change nothing. Mix & Master and Studio Rental are not
  touched.
- **Migration 15 `20261224000000_mix_bundle_prices.sql`** (forward-only,
  data only, independent of migration 14): Mix + Master — Beat + Vocals
  12989 (net 10735) and Full Stems 17989 (net 14867); the three single
  services keep migration 12's prices. Needed because staff confirm a Mix &
  Master request against `mix_services.gross_cents` (`mix_confirm_request`
  refuses another total). Requires migration 12. Accepts only migration
  12's price or the new one for each bundle, and migration 12's prices for
  the single services, otherwise stops and rolls back naming the rows. Safe
  to re-run. After it, migrations 8, 11 and 12 refuse to run again and change
  nothing. Recording and Studio Rental are not touched; existing orders and
  requests keep their price.
- `supabase/seed.sql` already contains 6489 / 11989 / 16989 for empty
  databases.

**Why the Preview shows "Package pro: price differs from catalogue".** The
staging database (the only one the protected workflow has ever written,
last run 8 December 2026) holds migrations 1–3, the first seed and the
holidays — packages at €120 / €200 / €280. None of migrations 4–12 is
applied, so the stored price never matches the catalogue: the check works as
designed and must not be bypassed.

**Why every request ends "Not registered".** `POST /api/contact?op=request`
calls the `request_create` function of migration 9, which does not exist on
staging; PostgREST answers "function not found" and the API returns
`503 REQUESTS_NOT_INSTALLED`. The page now names that cause ("Online request
registration is not switched on yet on this website") instead of a generic
server error. Nothing is saved and no reference is invented.

**Execution plan (each step separately approved; protected workflow,
`docs/staging-migrations.md`).** Order 4 → 5 → 6 → 7 → 8 → 9 → 10 → 11 → 12.
Dependencies: 4 (occupancy) needs 1; 5 (agenda) needs 1, 4; 6 (Mix orders)
needs 1, 3; 7 (portal) needs 6; 8 (€X.90) needs 1; 9 (requests) needs 4, 5;
10 (manual Mix orders) needs 6, 7, 9; 11 needs 1, 6, 7, 9, 10; 12 needs 11.
Simulated locally on a copy of staging's state (1–3 + first seed + holidays):
every step applies, prices end at the catalogue, re-runs are no-ops,
`request_create` returns a reference.

## 2. Request e-mails (`POST /api/contact`)

Used by Studio Rental, the request form (booking.html) and the project
forms. Brevo sends: (1) the request to the studio, reply-to the customer;
(2) a fixed-text acknowledgement to the customer.

What the customer is told:

| Situation | API | Customer sees |
|---|---|---|
| studio e-mail sent, acknowledgement sent | 200 `confirmation: true` | sent + "A confirmation is on its way" |
| studio e-mail sent, acknowledgement failed | 200 `confirmation: false` | sent + "We could not send you a confirmation e-mail, but the studio has your request." |
| `BREVO_API_KEY` missing | 500 `CONFIG_ERROR` | "could not be sent … e-mail us" (Preview adds the variable name) |
| key refused, Brevo down, timeout (10 s) | 503 | "could not be sent … e-mail us" (Preview adds the reason) |
| same submission repeated | 200 `duplicate: true` | sent (nothing e-mailed again) |
| same submission still being sent | 409 `REQUEST_IN_PROGRESS` | "still being sent, wait a few seconds" |

A failure is never shown as a success.

**Duplicates.** Each form fill carries a random `submissionId`. The API
claims it in `email_notifications` (migration 3, already on staging): one
row per e-mail with a hashed key, the kind and the status — no name,
address or message. A failed e-mail is recorded as `failed`, so the
customer's retry sends it once the problem is fixed. If the database cannot
be reached (3 s limit), the request is still e-mailed, without the
duplicate check.

**Persistence.** The request content is not stored (data minimisation). A
stored copy for re-sending after an outage would need a new table — a
schema migration, not done.

### Preview error "Missing environment variable BREVO_API_KEY"

The code reads `BREVO_API_KEY` at request time; the message means the
deployment that answered has no such variable. Vercel gives a deployment
only the variables that existed **for its environment when it was built**.

1. Vercel → project **mrkll-v1** → Settings → Environment Variables.
2. Find `BREVO_API_KEY`. If it exists only for Production, edit it and also
   tick **Preview** (optionally limit it to the branch
   `claude/elegant-hawking-oukftc`); otherwise add it for Preview, value
   from Brevo → SMTP & API → API keys (an existing key; never paste it into
   a chat or a file). Mark it **Sensitive**.
3. Optional, same place: `BREVO_SENDER_EMAIL` (a sender verified in Brevo;
   default studios@mrkll.com), `STUDIO_NOTIFICATION_EMAIL`.
4. Deployments → the latest Preview of the branch → **Redeploy** (a new
   build is needed; existing deployments never receive new variables).
5. Test: send a rental request on the Preview. Success = green message and
   the e-mail in the studio inbox. A Preview diagnostic `brevo_key_invalid`
   means the key is wrong or revoked; `brevo_ip_not_authorised` means
   Brevo's "authorised IPs" list blocks Vercel (Brevo → Security →
   Authorised IPs: deactivate the restriction for API keys, since Vercel
   has no fixed IP); `brevo_sender_not_valid` means the sender address is
   not verified in Brevo; `brevo_account_not_activated` means Brevo has not
   activated transactional sending on the account yet.

# Prices and request e-mails

## 1. Launch prices (December 2026): one final price, in whole euros

**Rule.** Every price shown on the website is the **final price**: the
customer pays exactly that amount, nothing is added on top. The site, the
WhatsApp messages, the e-mails, the staff area and Stripe show that one
amount and nothing else: no tax wording, no net/tax breakdown, anywhere.

One authoritative source: **`api/_lib/catalog.js`** (`grossCents` of every
item). The site generator (`scripts/site/build.js`) renders every page price
from it (`{{price id}}`, `{{saving id}}`); the request API copies the price
into each request from it; the database copies (`packages.price_cents`,
`mix_services.gross_cents`) are checked against it. The browser mirror
(`js/order-config.js`) is tested against it. The browser never decides an
amount. Amounts are written "€69" (decimals only for an amount that is not a
whole euro, e.g. an old booking).

| Service | Duration | Price | Sold |
|---|---|---|---|
| Studio Rental (self-operated, no engineer) | 2 h | €39 | request on WhatsApp (nothing charged online) |
| Studio Rental | 4 h | €75 | request |
| Studio Rental | 6 h | €109 | request |
| Studio Rental | Full day — 8 h | €139 | request |
| Recording Starter (with engineer) | 2 h | €69 | request |
| Recording Pro (with engineer) | 4 h | €129 | request |
| Recording Legend (with engineer) | 6 h | €179 | request |
| Mastering | per track | €49 | request |
| Mix — Beat + Vocals | per track | €89 | request |
| Mix — Full Stems | per track | €149 | request |
| Mix + Master — Beat + Vocals | per track | €119 | request (saves €19 against €89 + €49) |
| Mix + Master — Full Stems | per track | €179 | request (saves €19 against €149 + €49) |

The site build stops if a Mix + Master bundle does not cost less than its mix
plus the mastering, and the pages show the saving computed from the
catalogue ("You save €19"); mixing.html and mastering.html state one saving
for both bundles, and the build stops if the two savings ever differ.

Previous prices, for the record: Recording €64.89 / €119.89 / €169.89
(migrations 12–13), Rental €39.89 / €74.89 / €109.89 / €149.89, Mix & Master
€89.89 / €143.89 / €49.89 / €129.89 / €179.89 (migrations 12 and 15) — and
before them the steps of migrations 8 and 11.

### Bookkeeping only (never shown)

Every item still carries an internal tax entry (`TAX.ES_IVA_GENERAL`, rate
2100 basis points) so that the database can keep a split of the final price
for the accounts: `net = round(price × 10000 / 12100)`, `tax = price − net`
(`catalog.splitGross`, the same in the SQL of migrations 11–16). It is stored
in `booking_requests` (gross / net / vat columns, migration 9),
`mix_services.net_cents` and `mix_orders`, and in Stripe metadata (online
payments are off). None of it reaches a page, a message, an e-mail, the
staff area or a Stripe description. Column and function names in the
database (`vat_cents`, `vat_bps`, migration file `…_vat_inclusive_89.sql`)
are left as they are: renaming them would change applied migrations.

### Drift protection

If the price stored in the booking database differs from the catalogue:

- `GET /api/availability` still serves the room calendar, with
  `package.bookableOnline: false` (no online payment with that stored
  price), `package.requestable` and the published (catalogue) price. Outside
  Production it adds a `priceCheck` diagnostic that names the migrations
  still missing, worked out from the stored amount
  (`catalog.recordingDriftDetail`), e.g. "Package pro: stored €119.89,
  catalogue €129. Left by migration 13. Still to apply:
  20261230000000_launch_prices.sql (migration 16).". Production logs
  `availability_price_mismatch` instead;
- **price-only drift, online payments off** (the WhatsApp-first site):
  `requestable: true` — the calendar stays open and requests work. A
  request always stores the catalogue price, and staff confirmation books
  that price (`request_confirm` uses the request's price, never
  `packages.price_cents`), so the stale stored amount is never shown,
  stored or charged;
- **a different stored duration, or any price drift with online payments
  on**: `requestable: false` — online booking for this session is paused;
- `POST /api/create-checkout-session` refuses with `503 PRICE_CONFIG_MISMATCH`
  in every drift case;
- `mix_confirm_request` (staff confirming a Mix & Master request) refuses
  an amount that is not `mix_services.gross_cents`: **until migration 16 is
  applied, a Mix & Master request at a launch price cannot be confirmed in
  the staff area** (the database still holds the previous prices).

Covered by `tests/unit/availability.test.js`,
`tests/integration/final-prices.test.js` and, in a real browser on the real
schema, `tests/e2e/booking-matrix.e2e.test.js` (Pro stored at €119.89:
calendar open, €129 shown, request and booking at €129, online payment
refused).

### Database migration 16 (Production: `upgrade` action, not yet run)

**`supabase/migrations/20261230000000_launch_prices.sql`** (forward-only,
data only, independent of migration 14): Recording 6900 / 12900 / 17900;
Mix & Master gross 8900 / 14900 / 4900 / 11900 / 17900 with the net part in
the same statement. Requires migrations 13 and 15. Accepts only the previous
price or the new one for each row, otherwise stops and rolls back naming the
rows ("adjusted by hand?"). Safe to re-run. After it, migrations 15, 13, 12,
11 and 8 refuse to run again and change nothing. Studio Rental is not in the
database. No function, table, constraint or policy changes; existing
bookings, orders and requests keep the price they were created with.

`supabase/seed.sql` is **not** changed: it is a step of the Production setup
plan (`supabase/deploy/production-plan.json`, checked by SHA-256) and keeps
migration 13's prices; migration 16 runs after it (`scripts/db-test.sh` does
the same). `supabase/status.sql` reports rows 18 and 22 as `CATALOGUE` only
with the launch prices, and as "MIGRATION 13 / MIGRATION 15 (apply
20261230000000_launch_prices.sql)" before; the Production `setup` action
expects the latter, the `status` action the former.

Production: the protected workflow applies it with the `upgrade` action
(only on the set-up database, after a read-only status check; MRKLL approves
the run on GitHub) — `docs/production-setup.md`, step C.4. Staging: the protected workflow
(`docs/staging-migrations.md`) accepts the file like any other migration.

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

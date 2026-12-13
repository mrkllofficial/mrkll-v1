# Prices, VAT and request e-mails

## 1. Final prices (approved December 2026)

One server-side source: **`api/_lib/catalog.js`**. The site generator
(`scripts/site/build.js`) renders every page price from it; the checkout
and the Mix & Master orders charge from it (Recording through the booking
database, checked against it). The browser never decides an amount.

| Service | Duration | Price (VAT incl.) | Net | IVA 21 % | Sold |
|---|---|---|---|---|---|
| Studio Rental | 2 h | €39.90 | €32.98 | €6.92 | request (nothing charged online) |
| Studio Rental | 4 h | €74.90 | €61.90 | €13.00 | request |
| Studio Rental | 6 h | €109.90 | €90.83 | €19.07 | request |
| Studio Rental | Full day — 8 h | €149.90 | €123.88 | €26.02 | request |
| Recording Starter | 2 h | €69.90 | €57.77 | €12.13 | Stripe, one line of €69.90 |
| Recording Pro | 4 h | €129.90 | €107.36 | €22.54 | Stripe, one line of €129.90 |
| Recording Legend | 6 h | €189.90 | €156.94 | €32.96 | Stripe, one line of €189.90 |

Mixing & Mastering keep their approved configuration (migration 6): net
price + 21 % VAT, shown as net, VAT and total on every page and charged as
two Stripe lines (net + VAT): €89 → €107.69, €119 → €143.99, €49 → €59.29,
€138 → €166.98, €168 → €203.28.

VAT split of a VAT-inclusive price, integer cents:
`net = round(gross × 10000 / (10000 + 2100))`, `tax = gross − net`, so
`net + tax = gross` always (no double VAT, no rounding drift).

Where each part is stored:

- Recording: the amount charged is `bookings.price_cents` (copied from
  `packages.price_cents` when the slot is held). Gross, net, tax and rate
  are written in the Stripe Checkout Session metadata
  (`amount_gross_cents`, `amount_net_cents`, `amount_tax_cents`,
  `tax_rate_bps`) and the line description says "incl. 21% VAT €x".
  Storing them in booking columns would need a schema migration (not done).
- Mix & Master: `mix_orders` stores net, VAT rate and VAT separately
  (migration 6).
- Rental: nothing is charged online; the request e-mail repeats the price
  shown, "(VAT included)".

### Tax treatment (to be confirmed by the studio's tax adviser)

Every item carries its own tax entry (`TAX.ES_IVA_GENERAL`, 21 %): services
performed at the studio in Barcelona (rental, recording) and electronically
delivered mixing/mastering to **consumers** are taxed with Spanish IVA at
the general rate. **Not implemented:** reverse charge for business
customers in other EU countries, or any other rate — such a customer must
be invoiced manually. Changing one item's rate is a one-line change in the
catalogue.

### Drift protection

If the price stored in the booking database differs from the catalogue:

- `GET /api/availability` still serves the room calendar (Rental uses it),
  with `package.bookableOnline: false` and the published price;
- the checkout page shows "Online booking for this session is paused while
  we update our prices" and a **Request a session** button — no payment;
- `POST /api/create-checkout-session` refuses with `503
  PRICE_CONFIG_MISMATCH` and releases the hold. Nobody is charged an amount
  the site does not show.

### Staging / Production database: migration 8 (approval required)

`supabase/migrations/20261217000000_final_prices.sql` updates
`packages.price_cents` to 6990 / 12990 / 18990. Data only, safe to re-run,
needs migration 1 only, independent of migrations 4–7. Existing bookings
keep their price. `seed.sql` already contains the new prices for empty
databases (it refuses to run twice, so it cannot update a live database).

Until migration 8 runs on a database, online Recording payment on the
deployments using it stays paused (requests still work). Run it through the
protected workflow (`docs/staging-migrations.md`) only after approval.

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

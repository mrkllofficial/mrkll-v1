# Prices, VAT and request e-mails

## 1. Final prices (approved December 2026): VAT included, every price ends in ,89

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
against it and the migration. The browser never decides an amount.

| Service | Duration | Price (VAT incl.) | Net | IVA 21 % | Sold |
|---|---|---|---|---|---|
| Studio Rental (self-operated, no engineer) | 2 h | €39.89 | €32.97 | €6.92 | request (nothing charged online) |
| Studio Rental | 4 h | €74.89 | €61.89 | €13.00 | request |
| Studio Rental | 6 h | €109.89 | €90.82 | €19.07 | request |
| Studio Rental | Full day — 8 h | €149.89 | €123.88 | €26.01 | request |
| Recording Starter (with engineer) | 2 h | €69.89 | €57.76 | €12.13 | request (internal Stripe: one line of €69.89) |
| Recording Pro (with engineer) | 4 h | €129.89 | €107.35 | €22.54 | request (one line of €129.89) |
| Recording Legend (with engineer) | 6 h | €189.89 | €156.93 | €32.96 | request (one line of €189.89) |
| Mix — Beat + Vocals | per track | €107.89 | €89.17 | €18.72 | request (internal Stripe: one line of €107.89) |
| Mix — Full Stems | per track | €143.89 | €118.92 | €24.97 | request |
| Mastering | per track | €59.89 | €49.50 | €10.39 | request |
| Mix + Master — Beat + Vocals | per track | €166.89 | €137.93 | €28.96 | request |
| Mix + Master — Full Stems | per track | €203.89 | €168.50 | €35.39 | request |

Previous prices, for the record: Rental €39.90 / €74.90 / €109.90 / €149.90;
Recording €69.90 / €129.90 / €189.90 (migration 8; €120 / €200 / €280 in the
original seed); Mixing & Mastering were net + 21 % VAT (€89 + VAT = €107.69,
€119 → €143.99, €49 → €59.29, €138 → €166.98, €168 → €203.28). The new Mix
prices keep the intended amount and the relative positioning, rounded to ,89.

VAT split of a final price, integer cents (`catalog.splitGross`, the same in
`js/whatsapp.js` `priceSplit` and in the SQL of migration 11):
`net = round(price × 10000 / (10000 + 2100))`, `VAT = price − net`, so
`net + VAT = price` always (no double VAT, no rounding drift).

How the price is shown everywhere (one wording):

- pages: "€129.89 VAT included", breakdown "Net €107.35 · VAT 21 % €22.54 (included)";
- request summaries: "Total — €129.89 (VAT included: €107.35 net + €22.54 VAT 21 %)";
- WhatsApp message: "Total: €129.89 (VAT included)", "of which VAT (21 %): €22.54",
  "Net amount: €107.35";
- e-mails: "Total paid (VAT included)", "of which VAT 21 %", "Net amount";
- staff panel: "€107.89 VAT included (of which VAT €18.72, net €89.17)".

Where each part is stored:

- Recording: `packages.price_cents` (final price) → copied into
  `bookings.price_cents`; Stripe metadata carries gross, net, tax, rate.
- Requests (all journeys): `booking_requests` stores gross, net, VAT and
  rate as a snapshot (migration 9; net + VAT = gross is enforced).
- Mix & Master: `mix_services.gross_cents` is the final price, `net_cents`
  its net part (a check keeps them consistent, migration 11);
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
  `package.bookableOnline: false`, the published price and the diagnostic
  "Package pro: price differs from catalogue (apply migration
  20261220000000_vat_inclusive_89.sql)" (`priceCheck`);
- the checkout page says online booking for this session is paused while
  prices are updated — the WhatsApp request still works;
- `POST /api/create-checkout-session` refuses with `503 PRICE_CONFIG_MISMATCH`.
- `mix_create_order` / `mix_confirm_request` refuse an amount that is not
  the catalogue's final price.

### Database migrations for prices (approval required, NOT executed)

- Migration 8 `20261217000000_final_prices.sql` (€X.90) — superseded but
  kept unchanged (its hash is part of the reviewed history).
- **Migration 11 `20261220000000_vat_inclusive_89.sql`**: Recording packages
  6989 / 12989 / 18989; `mix_services.gross_cents` + net part + check; the two
  Mix order functions compute VAT as gross − net. Requires migrations 1, 6,
  7, 9, 10; refuses (and rolls back) if any price was adjusted by hand to an
  unexpected value. Safe to re-run. Re-running migration 8 *after* 11 is
  refused by migration 8's own guard (it rolls back, nothing changes).
- `supabase/seed.sql` already contains 6989 / 12989 / 18989 for empty
  databases.

Staging today has only migrations 1–3 + seed + holidays: that is why the
checkout shows "Package pro: price differs from catalogue" (packages at
€120 / €200 / €280) and why **every** request ends "Not registered"
(migration 9's `request_create` does not exist there →
`503 REQUESTS_NOT_INSTALLED`). The fix is to apply, after approval and in
order, migrations 4, 5, 6, 7, 8, 9, 10, 11 through the protected workflow
(`docs/staging-migrations.md`).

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

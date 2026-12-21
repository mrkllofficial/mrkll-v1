# Production setup — separate database and Vercel variables (PLAN, not executed)

Status: prepared on 2026-12-21, **nothing executed**. Every step below needs
MRKLL's explicit authorization, one phase at a time. Production is a **new,
separate Supabase project**. The Staging project is never
copied: no test bookings, requests or orders go to Production.

## 1. Database: what to apply, in this order

Run on an empty Production project, each file in one transaction, stopping
at the first error. Migration 14 (`20261223000000_inquiries_clients.sql`,
CRM) is **excluded**.

| # | File | SHA-256 |
|---|---|---|
| 1 | supabase/migrations/20261110000000_booking_system.sql | 0c975689b0975849d33280cfab2637c66b3594b362b4bc7454a1f1dcbdf56197 |
| 2 | supabase/migrations/20261111000000_closed_days.sql | a7ae829fecdc787c2f4f7f6bf877aafd28d5da28d1fa2946f7060dd7648b9e49 |
| 3 | supabase/migrations/20261112000000_webhook.sql | bbf4342693db4e30fb31c9ab8208bc5c93cb95be57e11e352b79ea2fc71fdd88 |
| 4 | supabase/migrations/20261213000000_occupancy.sql | ee347efe6ef87a862e4336cd23da43d0a723b0251f46598e0a87165233dda86e |
| 5 | supabase/migrations/20261214000000_agenda.sql | d7a7525afc42eba59fd3df20f66db729ba75f7d077e1a2542c2297ac0ca46718 |
| 6 | supabase/migrations/20261215000000_mix_orders.sql | dd8b21408a4dd9dc11633ab186e91da7bde17587b0f5063715ee49ac8d22921e |
| 7 | supabase/migrations/20261216000000_mix_portal.sql | 1bccd37fb9aa482ba1da416c08bb875e447caeeb94fe8e803eaeef0ee28101f6 |
| 8 | supabase/migrations/20261217000000_final_prices.sql | 822830996171abdb429d98f36b9517fef10af60ff1d06319c949133a88d767ab |
| 9 | supabase/migrations/20261218000000_booking_requests.sql | 47d157a7ee85b805d9eec7cb80653cb19c5c1ed688a432b2396e9a7dc0b9610a |
| 10 | supabase/migrations/20261219000000_mix_manual_orders.sql | cf6e5bc9267e590ccd772417a5e55cb6d100ef3b33e90f3a847ec32327397404 |
| 11 | supabase/migrations/20261220000000_vat_inclusive_89.sql | 3d121d376fd92378574e10b4c938ceb13826832d039d51352bba793145631284 |
| 12 | supabase/migrations/20261221000000_final_catalogue.sql | e381c1c804ca472a08cd4413c3bac8f616e6b42a19e2cb851888de5b41f0bb1f |
| 13 | supabase/migrations/20261222000000_recording_progressive_prices.sql | ba06346a03f69656b76cd6d0c158f0a12c61b247d9beb7569ddc84faab751639 |
| 14 | supabase/seed.sql (first run only; refuses to run twice) | 87caa4186e09befb150a3a379a09902031041ad68edd51d91c28b2c0c8478724 |
| 15 | supabase/holidays.sql | 0717d14b7bf117bcdd10bf60c143d31c0aac0f32892af164af3795201a8723ce |
| 16 | supabase/cron.sql (needs pg_cron enabled first) | bd8c122a78a9a6902a7d9950087d2db4f40e262fcb66335de74dc2802cb9627c |
| — | supabase/status.sql (read-only check afterwards) | — |

Checked locally (PostgreSQL, fresh database, files 1–15 in this order): the
catalogue ends at Starter 6489, Pro 11989, Legend 16989 cents and the mix
services at 4989 / 8989 / 14389 / 15889 / 19889. `public.inquiries` does not
exist. The whole test suite passes in this state (see the report).

Procedure — MRKLL chooses one (both protected, neither bypasses anything):
- **A. Protected workflow (recommended):** a copy of the Staging workflow
  for a GitHub environment `supabase-production`, with MRKLL as the required
  reviewer, its own secrets (`PRODUCTION_DB_*`), the same SHA-256 checks and
  an explicit refusal of migration 14. To be written and reviewed only after
  authorization. MRKLL creates the environment and the secrets in GitHub;
  they are never pasted in chat.
- **B. Supabase SQL Editor, by MRKLL:** paste files 1–16 one at a time in
  the order above, comparing each SHA-256 first, then run `status.sql`.

After the database: `status.sql` must show migrations 1–13 APPLIED, 14 NOT
APPLIED, catalogue 6489/11989/16989, holidays loaded, cron job
`mrkll-expire-stale-holds` present, and no row in bookings, booking_requests
or mix_orders.

## 2. Vercel Production variables (set by MRKLL in Vercel, never in chat)

Submission channels of the public site (since the WhatsApp-only
correction):

| Form | Channel | Needs Brevo? |
|---|---|---|
| Recording session (`checkout.html`) | WhatsApp, sent by the customer | no |
| Studio Rental (`studio-rental.html`) | WhatsApp, sent by the customer | no |
| Mixing & Mastering (`order.html`) | WhatsApp, sent by the customer | no |
| Contact, MRKLL LIVE and venues (`contact.html`) | WhatsApp, sent by the customer | no |
| Records — artists, producers, beatmakers (`records.html`) | WhatsApp, sent by the customer | no |
| Clothing reservations (`clothing.html`) | WhatsApp links | no |
| **Project Request (`booking.html`)** | **e-mail** (team + customer confirmation) | **yes — the only one** |

The calendars of Recording and Studio Rental read `/api/availability`, so
the database (section 1) and the Supabase variables are needed for them.

| Variable | Value |
|---|---|
| SUPABASE_URL | the URL of the new Production project |
| SUPABASE_SECRET_KEY | the secret key of the new Production project (never the Staging key) |
| SITE_URL | https://mrkll.com |
| BOOKING_IP_SALT | new random value (32+ characters), not the Preview one |
| BREVO_API_KEY | Brevo API key — needed **only for the Project Request form** (`booking.html`). Without it that one form says honestly that it could not be sent (and offers WhatsApp); every other form works without it |
| BREVO_SENDER_EMAIL / BREVO_SENDER_NAME | a sender verified in Brevo (default studios@mrkll.com / MRKLL Studios) — Project Request only |
| STUDIO_NOTIFICATION_EMAIL | the team inbox that receives Project Requests (default studios@mrkll.com) |

`/api/health` reports `ready: false` while `BREVO_API_KEY` is missing (its
`email` check): that concerns the Project Request only.

Staff area only (optional for the public site; without them `/admin` stays
closed):

| Variable | Value |
|---|---|
| ADMIN_USERNAME | the staff user name |
| ADMIN_PASSWORD_HASH | scrypt hash made with `node scripts/admin-password.js` on MRKLL's own computer, of a new password |
| ADMIN_SESSION_SECRET | new random value (32+ characters) |

Leave **unset** in Production: `ONLINE_PAYMENTS`, all `STRIPE_*`,
`INQUIRY_STORAGE` (CRM off), `MIX_UPLOAD_PORTAL` (upload portal off),
`ORDER_LINK_SECRET` (used only by the upload portal; `/api/health` lists it
under `mixOrders`, which does not affect `ready`), `GOOGLE_*`,
`DRIVE_POC_ENABLED`, `AUDIO_WORKER_TOKEN`. Remove
`ADMIN_ALLOWED_EMAILS` if it is still there (no longer used).
`INQUIRY_NOTIFICATION_EMAIL` is no longer used by the public site (the
Contact and Records forms go to WhatsApp); it can stay unset.

## 3. Order of the remaining phases

D. Preview variables → E. real tests on the authenticated Preview (one real
Project Request e-mail through Brevo; each WhatsApp form opened on a phone
and sent to the official number; admin) → F. Production database (section 1) →
G. Production variables (section 2) → H. merge into master and Production
deploy (separate authorization) → I. final checks on mrkll.com.

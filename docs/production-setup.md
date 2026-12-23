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
| 14 | supabase/migrations/20261224000000_mix_bundle_prices.sql (migration 15) | 93d7c0cc4cf804424167985e85907ab00adf9a177af356a60c9ff509366aa909 |
| 15 | supabase/seed.sql (first run only; refuses to run twice) | 87caa4186e09befb150a3a379a09902031041ad68edd51d91c28b2c0c8478724 |
| 16 | supabase/holidays.sql | 0717d14b7bf117bcdd10bf60c143d31c0aac0f32892af164af3795201a8723ce |
| 17 | supabase/cron.sql (needs pg_cron enabled first) | bd8c122a78a9a6902a7d9950087d2db4f40e262fcb66335de74dc2802cb9627c |
| — | supabase/status.sql (read-only check afterwards) | — |

Checked locally (PostgreSQL, fresh database, files 1–16 in this order): the
catalogue ends at Starter 6489, Pro 11989, Legend 16989 cents and the mix
services at 4989 / 8989 / 14389 / 12989 / 17989. `public.inquiries` does not
exist. The whole test suite passes in this state (see the report).

Procedure — MRKLL chooses one (both protected, neither bypasses anything):
- **A. Protected workflow (recommended):** a copy of the Staging workflow
  for a GitHub environment `supabase-production`, with MRKLL as the required
  reviewer, its own secrets (`PRODUCTION_DB_*`), the same SHA-256 checks and
  an explicit refusal of migration 14. To be written and reviewed only after
  authorization. MRKLL creates the environment and the secrets in GitHub;
  they are never pasted in chat.
- **B. Supabase SQL Editor, by MRKLL:** paste files 1–17 one at a time in
  the order above, comparing each SHA-256 first, then run `status.sql`.

After the database: `status.sql` must show migrations 1–13 APPLIED, 14 NOT
APPLIED, catalogue 6489/11989/16989, Mix & Master prices CATALOGUE (migration
15 applied; "MIGRATION 12" means it is still missing), holidays loaded, cron job
`mrkll-expire-stale-holds` present, and no row in bookings, booking_requests
or mix_orders.

## 2. Vercel Production variables (set by MRKLL in Vercel, never in chat)

Submission architecture of the public site (final): the website **sends
no e-mail and stores no enquiry**. Customers send everything themselves.

| What | Page | Channel |
|---|---|---|
| Recording sessions | `checkout.html` | WhatsApp, sent by the customer |
| Studio Rental | `studio-rental.html` | WhatsApp, sent by the customer |
| Mixing, Mastering, Mix & Master | `order.html` | WhatsApp, sent by the customer |
| Studio questions, custom sessions, content creation, Records services, press | `contact.html` | WhatsApp, sent by the customer |
| Clothing (Bandana, Sweatshirt) | `clothing.html` | WhatsApp links |
| **Proposals**: MRKLL Records, artists, producers and beatmakers, MRKLL LIVE, venues, creative projects, collaborations | `booking.html` (Request a Project) | **e-mail prepared in the customer's own e-mail app** (`mailto:`), sent by the customer |

Where the e-mail recipients are configured: `scripts/site/build.js`,
constants `PROJECT_MAIL_TO` (today `contact@mrkll.com`, the public address
already shown on the site) and `PROJECT_MAIL_CC` (empty). Several
addresses: separate them with commas. Change them, run `npm run site` and
commit — no Vercel variable is involved. The official WhatsApp number is
in `js/whatsapp.js` (`DISPLAY_NUMBER`).

**Required for the public site** (the availability calendars of Recording
and Studio Rental read `/api/availability`, i.e. the database of section 1):

| Variable | Value |
|---|---|
| SUPABASE_URL | the URL of the new Production project |
| SUPABASE_SECRET_KEY | the secret key of the new Production project (never the Staging key) |

That is all the public site needs. `/api/health` (Preview only; 404 in
Production) reports `ready: true` with these two and a migrated database.

**Staff area only** (optional; without them `/admin` stays closed and the
public site is unaffected):

| Variable | Value |
|---|---|
| ADMIN_USERNAME | the staff user name |
| ADMIN_PASSWORD_HASH | scrypt hash made with `node scripts/admin-password.js` on MRKLL's own computer, of a new password |
| ADMIN_SESSION_SECRET | new random value (32+ characters) |
| SITE_URL | https://mrkll.com (used by the staff area) |

**Not needed — leave unset** in Production: `BREVO_API_KEY`,
`BREVO_SENDER_EMAIL`, `BREVO_SENDER_NAME`, `STUDIO_NOTIFICATION_EMAIL`,
`INQUIRY_NOTIFICATION_EMAIL`, `BOOKING_IP_SALT`, `ONLINE_PAYMENTS`, all
`STRIPE_*`, `INQUIRY_STORAGE`, `MIX_UPLOAD_PORTAL`, `ORDER_LINK_SECRET`,
`GOOGLE_*`, `DRIVE_POC_ENABLED`, `AUDIO_WORKER_TOKEN`,
`ADMIN_ALLOWED_EMAILS`. Keeping `BREVO_API_KEY` unset also keeps the
legacy server e-mail endpoints (`/api/contact`, no longer used by any
page) unable to send anything.

## 3. Order of the remaining phases

A. MRKLL approves the privacy notice (docs/drafts) and supplies the legal
details → B. the approved notice and the legal notice are published on the
development branch → C. a last look at the Preview on a phone (one
WhatsApp message to the official number, one Request a Project e-mail) →
D. Production database (section 1) → E. Production variables (section 2:
only `SUPABASE_URL` and `SUPABASE_SECRET_KEY` for the public site) →
F. merge into master and Production deploy (separate authorization) →
G. final checks on mrkll.com.

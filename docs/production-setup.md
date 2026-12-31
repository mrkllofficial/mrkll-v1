# Production setup — separate database and Vercel variables

Status: database tooling ready on 2026-12-23 (protected workflow, not yet
run). **Nothing has been executed on Production.** Every step below needs
MRKLL's explicit authorization, one phase at a time. Production is a **new,
separate Supabase project**. The Staging project is never copied: no test
bookings, requests or orders go to Production.

## 1. Database

### What is applied, in this order, and why

The plan is `supabase/deploy/production-plan.json` (SHA-256
`8fb68d88f49faeaf394da074c1a208b98fd6e69fe8da00acde0b7d6be29c36fe`); the workflow accepts nothing else.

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
| 15 | supabase/seed.sql (configuration: settings, opening hours, packages; first run only) | 87caa4186e09befb150a3a379a09902031041ad68edd51d91c28b2c0c8478724 |
| 16 | supabase/holidays.sql (public holidays 2026–2027: studio closed) | 0717d14b7bf117bcdd10bf60c143d31c0aac0f32892af164af3795201a8723ce |

- **1–13**: the schema, security (RLS, no access for anon/authenticated),
  availability, booking requests, Mix & Master orders and the price history
  exactly as on Staging. Later files depend on earlier ones, so none is
  skipped.
- **14 — migration 15** (`20261224000000_mix_bundle_prices.sql`): sets the
  approved Mix + Master prices of that time (€129.89 / €179.89). The launch
  prices of December 2026 come afterwards with migration 16 (see below).
- **15 — seed.sql**: studio settings, opening hours, Recording packages and
  their start times. **Needed**: without it the calendars have nothing to
  show. Refuses to run twice.
- **16 — holidays.sql**: Spanish, Catalan and Barcelona public holidays
  until the end of 2027 (studio closed). **Needed**: otherwise the calendars
  would offer holiday dates.

**After the setup — migration 16 (launch prices), with the `upgrade` action (not yet run).**
`supabase/migrations/20261230000000_launch_prices.sql` sets Recording €69 /
€129 / €179 and Mix & Master €89 / €149 / €49 / €119 / €179 in
`packages` and `mix_services` (data only, nothing else changes). It is not a
step of the setup plan above (that plan is applied and its hash stays
valid); the plan validator lists it in `AFTER_SETUP_MIGRATIONS`. Until it is
applied: the calendars stay open for requests at the website prices (the
API logs `availability_price_mismatch`), and staff cannot confirm a Mix &
Master request in the staff area (`mix_confirm_request` compares the total
with the database price). The `status` action reports "row 18: expected
CATALOGUE, found MIGRATION 13 (apply 20261230000000_launch_prices.sql)". It
reaches Production only through the `upgrade` action (below, step C.4),
approved by MRKLL on GitHub.

**Excluded:**

| File | SHA-256 | Why |
|---|---|---|
| supabase/migrations/20261223000000_inquiries_clients.sql (migration 14, CRM) | 7c05bcecedf9e9d7c53857a383cb412128c15b18802589af1b1fdfe45824d212 | Not used by the public site (enquiries go by WhatsApp and the customer's own e-mail). The validator, the runner and the tests refuse it. |
| supabase/cron.sql | bd8c122a78a9a6902a7d9950087d2db4f40e262fcb66335de74dc2802cb9627c | Its two jobs only release and clean up payment holds, which exist only with online payments — disabled (`create-checkout-session` refuses every request). It also needs the pg_cron extension. Apply it later only if online payments are ever enabled. |

Checked locally (PostgreSQL 16 set up like a new Supabase project, files
1–16 in this order, `bash scripts/test-production-runner.sh`): Recording
6489 / 11989 / 16989 cents, Mix & Master 8989 / 14389 / 4989 / 12989 /
17989, every security check OK, migration 14 NOT APPLIED, no booking,
request or order, RLS on every table.

### How: the protected workflow

`.github/workflows/supabase-production-setup.yml`, separate from Staging in
every respect: its own request file (`supabase/deploy/production-request.json`),
its own GitHub environment (`supabase-production`, own secrets, own
reviewer), its own scripts (`scripts/migrations/validate-production.js`,
`scripts/migrations/apply-production.sh`). The Staging workflow, its
request file and its environment never read any of them, and the Staging
validator refuses target "production".

A run starts only when `supabase/deploy/production-request.json` is pushed
to `claude/elegant-hawking-oukftc`. The request names an **action**, never a
SQL file:

| Action | What happens |
|---|---|
| `preflight` | read-only: connection, Supabase roles present, schema `public` empty. Nothing is written. |
| `setup` | the same checks — a database that already holds any table (Staging, or a second run) is **refused before anything runs** — then the 16 files in order, each in its own transaction, stopping at the first error; then `status.sql` (read-only) must show the expected final state. |
| `status` | read-only: `status.sql` and the expected state (after migration 16: prices = catalogue). |
| `upgrade` | only on the **already set-up** database (an empty one is refused): first `status.sql` (read-only) must show the MRKLL setup — every migration applied, security OK, migration 14 not applied, prices of the setup plan or already the catalogue (a price adjusted by hand is refused, nothing changes); then each migration of `supabase/deploy/production-upgrades.json` (today only migration 16) in its own transaction, stopping at the first error; then `status.sql` must show the catalogue prices. Safe to re-run: a second run changes nothing. The request carries `upgrades_sha256`, the SHA-256 of that list; the validator accepts in it only the migrations written after the setup (`AFTER_SETUP_MIGRATIONS`), never a file of the setup plan or migration 14. |

1. **validate** (no secrets, no database): request format, the plan and every
   SHA-256 (for `upgrade` also the upgrade list), migration 14 and cron.sql absent, and the `supabase-production`
   environment must have a required reviewer and exactly this branch as
   deployment branch (otherwise the run stops: fails closed). The job
   summary lists every file and hash.
2. **apply**: GitHub **waits for MRKLL's approval** ("Review deployments").
   Nothing connects to the database before it.

Connection data are read only from the environment's **secrets** (masked
in every log); host, user and project ref are masked again by the runner
and psql output is sanitised. No connection string is ever built.

If `setup` stops at a file: that file's transaction is rolled back, the
summary names the files already applied. The project is new and unused:
tell the developer; the safe fix is to delete that Supabase project, create
a new one and run `setup` again (the workflow refuses a non-empty database).

### MRKLL's steps (credentials never in chat)

**A. Supabase — create the Production project**
1. supabase.com → **New project**, in the MRKLL organization. Name e.g.
   `mrkll-production`; region in the EU (the same as Staging is fine).
2. Database password: let Supabase generate a strong one and keep it in
   your password manager only.
3. Do **not** enable pg_cron or other extensions, and create no table: the
   database must stay empty until the workflow runs.
4. Note, for step B: the **project ref** (Project Settings → General), and
   from **Connect → Session pooler**: host (`aws-0-<region>.pooler.supabase.com`
   or similar), port `5432`, database `postgres`, user `postgres.<project ref>`.

**B. GitHub — the protected environment**
1. Repository → Settings → **Environments** → New environment, name exactly
   `supabase-production`.
2. **Required reviewers**: tick it and add your own account. Leave
   "Prevent self-review" unticked (otherwise nobody could approve).
3. **Deployment branches and tags** → "Selected branches and tags" → add
   exactly `claude/elegant-hawking-oukftc` (nothing else).
4. **Environment secrets** (not repository secrets, not variables), names
   exactly:

| Secret | Value |
|---|---|
| PRODUCTION_PROJECT_REF | the project ref (20 letters) |
| PRODUCTION_DB_HOST | the session pooler host |
| PRODUCTION_DB_PORT | 5432 |
| PRODUCTION_DB_NAME | postgres |
| PRODUCTION_DB_USER | postgres.<project ref> |
| PRODUCTION_DB_PASSWORD | the database password |

**C. The runs (each one after your go-ahead, each one approved by you)**
1. Developer pushes the request `preflight` → Actions → "Supabase production
   setup" → read the validate summary → **Review deployments → Approve**.
   Expected: "preflight OK — nothing was written".
2. Developer pushes the request `setup` → read the 16 files and hashes in
   the summary → approve. Expected: "setup OK", the status table with the
   prices of the setup plan (rows 18 and 22: "MIGRATION 13 / MIGRATION 15
   (apply 20261230000000_launch_prices.sql)"; they read CATALOGUE when the
   setup ran, before the launch prices) and migration 14 NOT APPLIED. Done
   (run 51469007794).

3. (done) Vercel variables, then the site published.
4. **Migration 16 — launch prices** (`upgrade`): the developer pushes the
   request below, only after your go-ahead → Actions → "Supabase production
   setup" → in the validate summary check action **upgrade**, one migration
   `supabase/migrations/20261230000000_launch_prices.sql` and its SHA-256 →
   **Review deployments → Approve**. Expected: "Status before the upgrade:
   the expected MRKLL setup", "[upgrade 1/1] … applied", "upgrade OK", rows
   18 and 22 CATALOGUE. Bookings, requests and orders already in the
   database keep their price; nothing else changes.

```json
{
  "version": 1,
  "target": "production",
  "action": "upgrade",
  "plan_sha256": "8fb68d88f49faeaf394da074c1a208b98fd6e69fe8da00acde0b7d6be29c36fe",
  "upgrades_sha256": "<SHA-256 of supabase/deploy/production-upgrades.json>",
  "request_id": "production-upgrade-16",
  "reason": "Launch prices: migration 16 (Recording and Mix & Master prices in the database)"
}
```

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
| SUPABASE_URL | the URL of the new Production project: `https://<project ref>.supabase.co` (Project Settings → Data API) |
| SUPABASE_SECRET_KEY | the secret key of the new Production project (Project Settings → API Keys → Secret keys; never the Staging key) |

Set them in Vercel → Project → Settings → Environment Variables with the
**Production** environment only ticked (Preview keeps using Staging).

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

A. Privacy notice: `privacy.html` now describes the site as it works
(WhatsApp and the visitor's own e-mail app, nothing stored by the forms, no
e-mail sent by the site, no e-mail service). By MRKLL's decision it names
MRKLL, Barcelona and the public contact address only, with no further
business details → B. a last look at the Preview → C. Production database
(section 1: preflight, then setup) → D. Production variables (section 2:
only `SUPABASE_URL` and `SUPABASE_SECRET_KEY` for the public site) →
E. merge into master and Production deploy (separate authorization) →
F. final checks on mrkll.com.

# Staff area (/admin) and project inquiries

What this covers: the staff sign-in, the tabbed staff area at `/admin`, the
public inquiry form (Contact and Records), the two inquiry e-mails, and what
has to be configured before any of it works on Staging or Production.
Nothing here enables payments: online payments stay off.

> **First public version (decided 2026-12-21): e-mail mode, CRM off.**
> Inquiries from Contact and Records are e-mailed to the studio inbox
> (`STUDIO_NOTIFICATION_EMAIL`, or `INQUIRY_NOTIFICATION_EMAIL` if set) and a
> receipt goes to the sender; nothing is stored except the duplicate record
> in `email_notifications` (migration 3, a hash + status). Answer:
> `{ sent: true, saved: false, reference: null, duplicate, confirmation }`.
> Migration 14 is **not** applied and is not needed. The Inquiries and Clients
> sections of `/admin` are hidden, and their API answers 404 `CRM_DISABLED`.
> The CRM described below is kept in the code for later and is turned on
> only with `INQUIRY_STORAGE=crm`, after migration 14. Do not set it now.
> Mix & Master files: the website upload portal is off too (no
> `MIX_UPLOAD_PORTAL`). Staff send the customer a link for the files on
> WhatsApp (see `docs/mix-master-portal.md`).

## 1. What exists

| Part | Where | Notes |
|---|---|---|
| Inquiry form | `contact.html` (`#contactForm`), `records.html` (`#recordsForm`), `js/inquiry-form.js` | Posts to `/api/contact?op=inquiry`. Success is shown only when the server answers `saved: true`. |
| Inquiry API | `api/_lib/inquiry.js` (routed by `api/contact.js`, no new function file) | Validate → save → client confirmation → studio notification → record both outcomes. |
| E-mail templates | `api/_lib/inquiry-emails.js` | Table layout, inline CSS, no JavaScript, no web fonts, no emoji, HTTPS logo only. |
| Staff sign-in | `api/admin/session.js`, `api/_lib/admin-auth.js` | One account: username + password checked on the server against `ADMIN_USERNAME` and an scrypt hash. Supabase is **not** used for sign-in. |
| Staff data | `api/admin/agenda.js` + `api/_lib/admin-inquiries.js` | `?view=inquiries / clients / settings`, `?inquiry=`, `?client=`; POST actions `inquiry_status`, `note`, `inquiry_email_retry`, `client_update`, `client_erase`. |
| Staff page | `studio-admin.html`, served at `/admin` (rewrite in `vercel.json`) | Tabs: Overview, Pending requests, Approved bookings, Calendar, Clients, Settings (`js/admin-dashboard.js`). |
| Database | `supabase/migrations/20261223000000_inquiries_clients.sql` (migration 14) | Tables `clients`, `inquiries`, `inquiry_emails`, `client_notes`; RLS on, no policies; only `service_role` can use the functions. |
| Privacy notice | `privacy.html` (linked from every footer and from the consent box) | Two items to confirm by MRKLL (section 6). |

## 2. Environment variables (Vercel → Project → Settings → Environment Variables)

Set them for the environment you are preparing (Preview first), type
**Sensitive** for anything secret. Values are never written in the repository
or in chat. **A change takes effect only after a new deployment** (Vercel reads
variables when it builds).

| Name | Required for | Value |
|---|---|---|
| `ADMIN_USERNAME` | Staff sign-in | The staff username, e.g. `admin` (3–40 letters, digits, `.` `_` `-`; case matters). |
| `ADMIN_PASSWORD_HASH` | Staff sign-in | scrypt hash of the password, made locally with `node scripts/admin-password.js` (section 3). **Never the password.** Sensitive: a leaked hash of a weak password can be guessed offline. |
| `ADMIN_SESSION_SECRET` | Staff sign-in | At least 32 random characters (the script makes 64). Signs sessions and CSRF tokens. Changing it signs everyone out. Different value per environment. |
| `SITE_URL` | Inquiry form, staff area, e-mails | The public https address of the deployment (origin check, e-mail logo, link to `/admin`). Without it the form and the staff area answer "not enabled". |
| `SUPABASE_URL`, `SUPABASE_SECRET_KEY` | Data | Already set for the booking API (server only). The database stays on Supabase; sign-in does not. |
| `BOOKING_IP_SALT` | Anti-spam limits | At least 32 random characters; without it the per-IP limit of inquiries is not applied (a warning is logged). |
| `BREVO_API_KEY` | Both inquiry e-mails | Already used by the contact form. |
| `BREVO_SENDER_EMAIL` (+ `BREVO_SENDER_NAME`) | Both inquiry e-mails | A sender verified in Brevo (Senders, Domains & Dedicated IPs). |
| `INQUIRY_NOTIFICATION_EMAIL` | Studio notification | The inbox that receives every new inquiry (the address agreed with MRKLL). If unset or invalid, `STUDIO_NOTIFICATION_EMAIL` is used. Kept out of the public repository on purpose. |
| `ADMIN_ALLOWED_EMAILS`, `SUPABASE_PUBLISHABLE_KEY` | — | From the earlier Supabase Auth sign-in. **No longer used**: remove `ADMIN_ALLOWED_EMAILS`; the publishable key is not needed for the staff area. |

If something is missing the site says so instead of pretending: the form
answers "could not be sent and was not saved" when the database is not ready,
the staff Settings tab shows which item is not configured (yes/no only, never
a value), and an e-mail that cannot be sent is recorded as failed with the
reason `email_not_configured` and can be retried from the inquiry.

## 3. Staff account: set-up, sign-in, security

There is one staff account. There is no registration, no e-mail sign-in and
no public "forgot password" page. Supabase Auth is not involved: a Supabase
user has no access to `/admin` at all.

### Setting or changing the password (on your own computer, never in chat)

1. In a terminal, in your local copy of the repository:

   ```bash
   node scripts/admin-password.js --out-dir ~/mrkll-admin-secrets
   ```

   Type the password twice (nothing is shown). A password shorter than 12
   characters is accepted only after typing `temporary`. The script writes two
   files, readable only by you, **outside** the repository:
   `ADMIN_PASSWORD_HASH` and `ADMIN_SESSION_SECRET`. It prints neither the
   password nor the values, and sends nothing anywhere.
2. Vercel → Settings → Environment Variables → environment **Preview** (later
   Production, with its own values): `ADMIN_USERNAME` = `admin`;
   `ADMIN_PASSWORD_HASH` and `ADMIN_SESSION_SECRET` = the content of the two
   files (open each file, copy, paste; type **Sensitive**).
3. Redeploy (Deployments → … → Redeploy), open `/admin`, sign in.
4. Delete the folder: `rm -r ~/mrkll-admin-secrets`.

To change the password later, repeat the same steps: the new hash ends every
open session. The initial password is **temporary and weak**: replace it with
a long one (16+ characters, from a password manager) before the public launch.

### How sign-in works

- The browser sends username + password to `/api/admin/session` only. The
  server compares the username (exact, case-sensitive) and checks the password
  against the scrypt hash (N=2^17, r=8, p=1, random salt). The hash is
  computed even for a wrong username, and every failure waits at least 0.6 s,
  so the answer does not reveal which part was wrong: always "Wrong username or
  password." Nothing typed is logged.
- Limits (per warm server instance): 5 attempts per 15 minutes per client, 30
  failures per 15 minutes in total. While limited, even the right password is
  refused (429). For a hard limit add a Vercel Firewall rule on
  `/api/admin/session` (`docs/launch-checklist.md`).
- Session: cookie `__Host-mrkll_admin` — HttpOnly, Secure, SameSite=Strict,
  host-only, **8 hours**, HMAC-SHA256 signed with `ADMIN_SESSION_SECRET`, bound
  to the username and the password hash. Every staff endpoint
  (`/api/admin/agenda`, `/orders`, `/drive-poc`, `/session`) checks it on the
  server; without it they answer 401 and never reach the database.
- CSRF: every change (POST/DELETE) needs the site's own `Origin` **and** the
  header `X-CSRF-Token` equal to the token of that session (cookie
  `__Host-mrkll_csrf`, readable only by the site's pages). Otherwise 403.
- Sign out: revokes the session id and clears both cookies. Revocation is kept
  in the memory of the server instance that handled it; the cookie is gone from
  the browser either way. To end **every** session everywhere (lost device,
  suspicion), change `ADMIN_SESSION_SECRET` (or the password) and redeploy.

## 4. E-mails

- **Client confirmation** — subject "We've received your request — MRKLL",
  the agreed text, closing and slogan; confirms receipt only. It never contains
  internal notes, the budget or staff information.
- **Studio notification** — subject `New inquiry INQ-XXXXXXXX — Service — Name`,
  every field, reply-to set to the client, link to `/admin`.
- Order: the inquiry is saved first; then the confirmation, then the
  notification. Each outcome is stored in `inquiry_emails` (`accepted`,
  `failed`, `abandoned`, attempts, last error). "Accepted" means Brevo accepted
  the message — not that it reached the inbox; the staff area says this.
- A repeated submission (same submission id, or same e-mail + service +
  description within 24 h) is not saved or e-mailed twice.
- Retry: open the inquiry in **Pending requests** → **Retry sending**.

## 5. Database migrations: order and status

| # | File | Local test DB | Staging | Production |
|---|---|---|---|---|
| 13 | `20261222000000_recording_progressive_prices.sql` | applied (tests) | **not applied** | not applied |
| 14 | `20261223000000_inquiries_clients.sql` | applied (tests, 69 SQL assertions) | **not applied** | not applied |

Until migration 13 is applied, Preview can refuse Recording Pro/Legend
requests ("price differs from catalogue"): this is the check working, not a
bug. Until migration 14 is applied, the inquiry form answers that it could not
save the inquiry and the staff area shows "not installed" for inquiries and
clients; everything else keeps working.

Sequence, each step only with explicit authorization:

1. **Preview/Staging (same Supabase staging project)** — through the protected
   workflow in `docs/staging-migrations.md`: request migration 13, approve,
   check the read-only verification; then a separate request for migration 14,
   approve, verify. One file per run.
2. On the Preview deployment: set the variables of section 2 and the staff
   password (section 3), redeploy, then test: send an inquiry from Contact, check both
   e-mails arrive, sign in at `/admin`, find it in Pending requests, add a
   note, mark contacted, approve, open the client.
3. **Production** — only after Staging is verified and launch is authorized:
   the same two files in the same order on the Production database (the
   protected workflow is for Staging only: a Production procedure still has to
   be agreed), then the Production variables with their own password hash and
   secret, then the same smoke test.

Both migrations are guarded: migration 14 stops if it was already applied or
if the audit log contains unexpected rows; migration 13 accepts only the known
previous prices. Neither touches payments or Stripe.

## 6. GDPR — to confirm by MRKLL before launch

This is a review, not a certification.

- Legal name and tax ID (NIF/CIF) of the data controller for `privacy.html`
  (currently "MRKLL, Barcelona" with the contact e-mail).
- Retention period: the notice says 24 months for inquiries without a project
  ("to be confirmed by MRKLL"). The staff area can erase a client's personal
  data on request (Clients → client → Erase personal data, typed "ERASE").
- Processors named in the notice: Vercel, Supabase, Brevo. Check that a DPA is
  accepted in each account and the Supabase/Brevo regions.
- Consent is stored with the privacy notice version (`2026-12-20`) and time.
  Change `PRIVACY_VERSION` in `api/_lib/inquiry.js` when the notice changes.
- No identity documents, no files, only what the form asks.

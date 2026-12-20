# Staff area (/admin) and project inquiries

What this covers: the staff sign-in, the tabbed staff area at `/admin`, the
public inquiry form (Contact and Records), the two inquiry e-mails, and what
has to be configured before any of it works on Staging or Production.
Nothing here enables payments: online payments stay off.

## 1. What exists

| Part | Where | Notes |
|---|---|---|
| Inquiry form | `contact.html` (`#contactForm`), `records.html` (`#recordsForm`), `js/inquiry-form.js` | Posts to `/api/contact?op=inquiry`. Success is shown only when the server answers `saved: true`. |
| Inquiry API | `api/_lib/inquiry.js` (routed by `api/contact.js`, no new function file) | Validate → save → client confirmation → studio notification → record both outcomes. |
| E-mail templates | `api/_lib/inquiry-emails.js` | Table layout, inline CSS, no JavaScript, no web fonts, no emoji, HTTPS logo only. |
| Staff sign-in | `api/admin/session.js`, `api/_lib/admin-auth.js` | Supabase Auth e-mail + password, checked on the server, plus an explicit allowlist. |
| Staff data | `api/admin/agenda.js` + `api/_lib/admin-inquiries.js` | `?view=inquiries / clients / settings`, `?inquiry=`, `?client=`; POST actions `inquiry_status`, `note`, `inquiry_email_retry`, `client_update`, `client_erase`. |
| Staff page | `studio-admin.html`, served at `/admin` (rewrite in `vercel.json`) | Tabs: Overview, Pending requests, Approved bookings, Calendar, Clients, Settings (`js/admin-dashboard.js`). |
| Database | `supabase/migrations/20261223000000_inquiries_clients.sql` (migration 14) | Tables `clients`, `inquiries`, `inquiry_emails`, `client_notes`; RLS on, no policies; only `service_role` can use the functions. |
| Privacy notice | `privacy.html` (linked from every footer and from the consent box) | Two items to confirm by MRKLL (section 6). |

## 2. Environment variables (Vercel → Project → Settings → Environment Variables)

Set them for the environment you are preparing (Preview first). Values are
never written in the repository or in chat.

| Name | Required for | Value |
|---|---|---|
| `ADMIN_ALLOWED_EMAILS` | Staff sign-in | Comma-separated staff e-mail addresses. Only these can open the staff area, even if other Supabase users exist. Removing an address ends that person's sessions at once. |
| `ADMIN_SESSION_SECRET` | Staff sign-in | At least 32 random characters (e.g. `openssl rand -base64 48`). Changing it signs everyone out. |
| `SUPABASE_URL` | Staff sign-in, data | Already set for the booking API. |
| `SUPABASE_PUBLISHABLE_KEY` (or `SUPABASE_ANON_KEY`) | Staff sign-in | The publishable/anon key, used **only on the server** for the password check. |
| `SUPABASE_SECRET_KEY` / service role | Data | Already set (server only). |
| `BREVO_API_KEY` | Both inquiry e-mails | Already used by the contact form. |
| `BREVO_SENDER_EMAIL` (+ `BREVO_SENDER_NAME`) | Both inquiry e-mails | A sender verified in Brevo (Senders, Domains & Dedicated IPs). |
| `INQUIRY_NOTIFICATION_EMAIL` | Studio notification | The inbox that receives every new inquiry (the address agreed with MRKLL). If unset, `STUDIO_NOTIFICATION_EMAIL` is used. Kept out of the public repository on purpose. |
| `ADMIN_PASSWORD_HASH` | — | Older single-password mode. Ignored as soon as `ADMIN_ALLOWED_EMAILS` is set; can be removed afterwards. |

If something is missing the site says so instead of pretending: the form
answers "could not be sent and was not saved" when the database is not ready,
the staff Settings tab shows which item is not configured (yes/no only, never
a value), and an e-mail that cannot be sent is recorded as failed with the
reason `email_not_configured` and can be retried from the inquiry.

## 3. Supabase Auth set-up (once per Supabase project)

1. Dashboard → **Authentication → Sign In / Providers → Email**: keep Email
   enabled; turn **Allow new users to sign up** **off** (no public
   registration).
2. **Authentication → Users → Add user → Create new user**: the staff e-mail,
   a strong password, **Auto Confirm User** ticked. Repeat per person.
3. Add the same addresses to `ADMIN_ALLOWED_EMAILS`.
4. Passwords are changed or reset by an admin from the same Users page.

How sign-in works: the browser sends e-mail + password to
`/api/admin/session` only. The server asks Supabase Auth (password grant),
closes that Supabase session immediately, checks the allowlist, and issues its
own cookie `__Host-mrkll_admin` (HttpOnly, Secure, SameSite=Strict, 12 hours).
A wrong password and a Supabase user who is not on the allowlist get the same
answer. Supabase being down or rate-limiting gives "temporarily unavailable".
Every staff API call re-checks the cookie and the allowlist on the server.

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
2. On the Preview deployment: set the variables of section 2, create the staff
   users (section 3), then test: send an inquiry from Contact, check both
   e-mails arrive, sign in at `/admin`, find it in Pending requests, add a
   note, mark contacted, approve, open the client.
3. **Production** — only after Staging is verified and launch is authorized:
   the same two files in the same order on the Production database, with the
   same procedure (one file at a time, verification after each), then the
   Production variables and staff users, then the same smoke test.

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

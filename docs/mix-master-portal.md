# Mix & Master order portal + audio analysis

Status: implemented on branch `claude/elegant-hawking-oukftc`, tested locally only
(unit, integration with a disposable PostgreSQL and a simulated Drive, browser e2e).
**Not on staging:** it needs migration 6 *and* migration 7 (see §8), neither has
been executed. Nothing here is deployed to Production. Stripe stays in test mode.

## 1. What was reused (no new infrastructure)

| Need | Reused | Added |
|---|---|---|
| Checkout, VAT, webhook, refunds | `api/_lib/mix-order-create.js`, `order-webhook.js`, Stripe test mode | `artistName` field |
| Order storage | migration 6 tables (`mix_orders`, `mix_order_files`, `mix_order_events`) | migration 7 (additive) |
| Uploads | Google Drive resumable sessions, `drive.file` scope, MD5/size check | `files.copy`, `files.update`, ranged read, `about.storageQuota` |
| E-mail | Brevo + `deliverOnce` | template `drive_quota_studio` |
| Staff panel | `/studio-admin.html`, admin session, `api/admin/orders.js` | analysis/review actions |
| Functions | **still 12** (Vercel Hobby limit): everything goes through `api/orders/*` and `api/admin/orders.js` | none |

Prices stay server-authoritative (`mix_services`): Beat + Vocals €89, Full Stems €119,
Mastering €49, packages €138 / €168, VAT shown before payment.

## 2. Customer flow

1. Pay (Stripe test) → `/upload.html#<token>` opens; the same link is e-mailed.
   No account. The token is in the URL **fragment**, so it never reaches server logs
   or `Referer`.
2. Format guide on the page (WAV/AIFF, same sample rate, start at bar 1, no ZIP needed).
3. Artist / track title / notes; files per type (Beat, Lead vocals, Backing, Doubles,
   Adlibs, Instrument stems, Vocal stems, Stereo mix, Reference…).
4. Each file: MD5 + measurement in the browser → resumable upload straight to Drive
   (Vercel never carries audio) → server verifies size + MD5 on Drive.
   Resume after a refresh, replace a file, see missing required types, change a file's type.
5. **Confirm — my files are complete** → analysis job queued, studio e-mailed.

Customer statuses (`CUSTOMER_STATUS` in `api/_lib/orders.js`): awaiting files ·
uploading · awaiting technical review · ready for production · in production · completed
(plus cancelled / refunded). Customers never see Drive ids, classifications or staff notes.

## 3. Lifecycle (derived in SQL by `mix_lifecycle()`)

`pending_payment → paid_awaiting_files → upload_in_progress → awaiting_analysis →
analysis_in_progress → awaiting_technician_review → files_received →
ready_for_production → in_production → completed`, and `cancelled`, `refunded`,
`archived`, plus `payment_review` (payment needs a human look). Derived from the
stored order status, files and jobs, so it cannot drift from the data.

## 4. Private links (token v2)

- `token = base64url(HMAC-SHA256(ORDER_LINK_SECRET, "mrkll-upload-link:v2:<order>:<version>:<nonce>"))`, 43 chars.
- DB stores only the random nonce and `sha256(token)` (`mix_access_tokens`); lookup by hash
  (`mix_order_by_token`), only the current `link_version` works. Re-issuing a link
  (staff "new link") revokes the old one.
- Tokens, Drive upload URLs and audio URLs are never logged.

## 5. Google Drive layout

`GOOGLE_DRIVE_FOLDER_ID` should be the folder **MRKLL/ORDERS** (create it by hand in Drive).

```
MRKLL/ORDERS/MRK-O-1A2B3C4D/
  01_ORIGINALS/      customer files, original names, never modified, moved or deleted
  02_DRUMS/ 03_BASS/ 04_MELODIC/ 05_VOCALS/ 06_FX/
  07_INSTRUMENTAL/   (Beat + Vocals beat)   07_FINAL_MIX/ (Mastering)
  08_REFERENCE/  09_NOTES/PROJECT_NOTES.txt  10_REVIEW/
```

- Subfolders are created only when something goes in them (no empty folders).
- Organised files are **copies** (`files.copy`) named `KICK_01.wav`, `LEAD_VOCAL_01.wav`,
  `INSTRUMENTAL_01.wav`, `FINAL_MIX_01.wav`, `REFERENCE_TRACK_01.wav`, … One copy per
  original (deduplicated); a correction moves/renames that copy, never deletes an original.
- No public links: files keep the Drive account's private sharing.
- Older `MIX-…` references keep working; new orders get `MRK-O-XXXXXXXX`.
- **Storage full:** before each upload the free quota is checked (256 MB margin). If full,
  the customer sees "studio storage is full, we've been notified" (HTTP 507) and the studio
  gets one e-mail per day. Nothing is deleted and no paid tier is enabled.

## 6. Audio analysis

`js/audio-analysis.js` is one module used by the browser, the API and the worker.

- **Technical checks (all products):** WAV/AIFF header, sample rate, bit depth, channels,
  duration, peak, RMS, clipping, silence, mismatched sample rates, dual-mono, MP3 for
  stems, etc. Warnings are shown to customer and staff; only a few block submission.
- **Beat + Vocals:** role check only (does the "lead vocal" look like a vocal?). No instrument
  classification.
- **Full Stems:** the only product with the stem classifier (kick, snare, hi-hats, sub bass,
  pads, vocals, risers… full taxonomy incl. drum/bass loops, "full instrumental", "other").
  Multi-instrument loops go to the loop class or to review, never forced to one instrument.
- **Mastering:** technical validation of one stereo mix + optional reference; no splitting,
  no processing.

Decision policy (`decide()`): ≥ 0.95 and margin ≥ 0.15 → automatic; 0.85–0.94 → technician
review; < 0.85 → unclassified (10_REVIEW). **Automatic only for a model marked calibrated
on MRKLL data** — enforced in JS *and* in the database (`AUTO_NEEDS_CALIBRATION`).
The shipped baseline `heuristic-baseline-1` is not calibrated, so today **every suggestion
goes to a technician**. Never a guess presented as a fact.

Where measurements come from:

| Source | Trust | When |
|---|---|---|
| browser (during MD5 pass) | untrusted hint | before upload |
| server header check | trusted: first 256 KB read from Drive | at upload complete (flags header mismatch) |
| worker | trusted: whole file read from Drive | optional, see §7 |

Jobs: `mix_analysis_jobs` with lease, `skip locked`, retries with backoff, max attempts.
Without a worker the job runs inline at submit, using the stored measurements.

## 7. Missing infrastructure (documented, not worked around)

1. **No calibrated model and no MRKLL dataset.** To enable automatic classification we need
   a labelled set of real MRKLL stems (with customer consent), an offline evaluation and a
   calibration step. Until then, technicians approve/correct every suggestion; each decision
   is stored (`mix_review_decisions`) and becomes the future calibration data.
2. **No free always-on compute for whole-file analysis.** Vercel functions can't process
   multi-GB audio. The optional `worker/audio-worker.js` runs on a studio computer:

   ```bash
   MRKLL_SITE_URL=https://<preview-url> AUDIO_WORKER_TOKEN=... WORKER_NAME=studio-mac \
   GOOGLE_OAUTH_CLIENT_ID=... GOOGLE_OAUTH_CLIENT_SECRET=... \
   GOOGLE_DRIVE_REFRESH_TOKEN=... GOOGLE_DRIVE_FOLDER_ID=... node worker/audio-worker.js
   ```

   (set these in a local env file on that computer, never in chat). It streams files from the
   studio's own Drive; audio never goes to a third-party AI service. Enabled only when
   `AUDIO_WORKER_TOKEN` (≥ 32 random chars) is set in Vercel; otherwise inline mode.
   `MODEL_MODULE` can point to a local model wrapper (`classify(filePath, {header, features})`).

### Open-source models evaluated (for a local worker, none installed)

| Model | Licence | Fit |
|---|---|---|
| YAMNet (AudioSet) | Apache-2.0 | small, CPU-friendly; generic sound classes, coarse for stems |
| PANNs (CNN14) | code MIT; weights trained on AudioSet (check terms) | strong general tagging, heavier |
| AST (Audio Spectrogram Transformer) | BSD-3-Clause | accurate, GPU preferred |
| BEATs | MIT | good embeddings, needs fine-tuning |
| Essentia models | models CC BY-NC-SA (non-commercial), library AGPL | **not usable** commercially without a licence |
| CLAP (LAION) | licence to verify before use | zero-shot labels, worth a test |

Recommendation: embeddings from YAMNet or BEATs + a small classifier trained on MRKLL's
technician decisions, calibrated (e.g. isotonic) before any automatic threshold is turned on.

## 8. Database: migration 7 (needs separate approval)

- File: `supabase/migrations/20261216000000_mix_portal.sql`
- SHA-256: `5719ad216bfd5759222555b3451543a4a75aa23b6890aa57ce99a823f80c5610`
- **Requires migration 6** (stops with an error otherwise). Migration 6 is unchanged
  (`dd8b2140…921e`).
- Additive only: 4 columns on `mix_orders`, 6 new tables (`mix_access_tokens`,
  `mix_file_analysis`, `mix_analysis_jobs`, `mix_classifications`, `mix_review_decisions`,
  `mix_organized_copies`) with RLS on and no policies, 22 new functions for `service_role`
  only, 3 functions replaced with the same signature: `mix_slots()` (adds the optional
  `doubles` type), `mix_new_reference()` (new `MRK-O-` format) and
  `mix_purge_personal_data()` (same rules, also clears `artist_name` of never-paid orders).
  No deletes, no triggers, no existing rows changed.
- Tested: `supabase/tests/mix_portal.test.sql` (106 checks) and `mix_orders.test.sql`
  (74, unchanged) on a disposable PostgreSQL.
- `supabase/status.sql` reports it as row 17.

## 9. Vercel variables (Preview)

| Variable | Needed |
|---|---|
| `ORDER_LINK_SECRET` | yes (already listed for migration 6) |
| `GOOGLE_DRIVE_FOLDER_ID` | the **MRKLL/ORDERS** folder |
| `AUDIO_WORKER_TOKEN` | optional; set only when the studio worker is running |

## 10. Privacy

No automatic deletion anywhere: this feature adds no retention or cleanup job. Verified
originals are never moved, changed or deleted; the only files sent to Drive's trash (still
recoverable there) are an upload that failed its size/MD5 check and a duplicate organised
copy made by two simultaneous requests. The personal-data purge from
migration 6 (not scheduled; it would need its own approval) only anonymises orders that
were **never paid** and never touches paid, refunded or under-review orders; migration 7
extends it to the new artist name. "Archive" only
hides an order from the default list. No ID documents are collected.

## 11. Known limits

- Notes file in Drive is written when the customer confirms (not on every edit).
- If a customer completes upload A while quoting the Drive id of a different unfinished
  upload B, B's partial file can be trashed (only that customer's own file in progress).
- `mix_next_copy_index` uses `LIKE` with `_` in the prefix; harmless (names are fixed
  uppercase prefixes) but not strict.
- Real Drive, Stripe and Brevo behaviour has only been simulated in tests; it must pass the
  real checklist (`docs/release-candidate-checklist.md` §6.E) before anyone says it works.

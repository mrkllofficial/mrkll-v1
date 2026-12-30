# MRKLL — Release Candidate: checklist per Carlo (solo Preview, solo test)

Questo documento elenca le cose che **solo tu** puoi fare (dashboard esterne,
segreti, approvazioni) e i **test reali** che restano da fare sulla Preview.
Finché questi test non passano, nessuna integrazione esterna (Stripe, Brevo,
Google Drive, Supabase per i nuovi ordini) va considerata funzionante: tutti i
test automatici del repository usano servizi **simulati** o un database locale
usa e getta.

Regole valide per tutto il documento:

- **Solo Preview, solo modalità test.** Nessuna variabile in Production, nessuna
  chiave live, nessun merge su `master`.
- **Niente segreti in chat.** Chiavi, password e token vanno solo nelle
  dashboard (Vercel *Sensitive*, Stripe, GitHub Environments). Non incollarli mai
  in chat, nei commit o nelle email.
- **Niente costi.** Nessun billing Google Cloud, nessun piano a pagamento.

Ordine consigliato: **1 → 2 → 3 → 4 → 5**, poi i test del punto 6.

---

## 0a. Deploy della Preview fallito (risolto)

I deploy Vercel dei commit da `e30c78d` a `82ad552` risultano **falliti** su
GitHub. L'ultimo riuscito (`3e1a21d`) aveva 10 funzioni in `/api`; con gli
ordini Mixing & Mastering erano diventate 14, e il piano **Hobby** di Vercel ne
ammette al massimo **12** per deployment. Le tre funzioni pubbliche degli
ordini sono ora una sola (`/api/mix-orders?op=create|status|upload`): il totale
è 12, e un test automatico impedisce di superarlo di nuovo.

Confermato: il deploy di `7cb7b64` (12 funzioni) è riuscito. Se un deploy
futuro fallisce, apri **Vercel → Deployments → il deploy fallito → Build Logs**
e mandami lo screenshot dell'errore (non contiene segreti).

## 0. Il controllo che fai dal browser

Dopo ogni modifica e **Redeploy**, apri (da loggato su Vercel):

```
https://<URL stabile del branch>/api/health?live=1
```

Risponde solo su Preview (404 in Production). Mostra **nomi** di variabili e
**motivi**, mai valori. Cosa guardare:

| Campo | Deve essere | Se non lo è |
|---|---|---|
| `checks.*.ok` | `true` | `detail` dice quale variabile manca o è nel formato sbagliato |
| `live.siteHost.ok` | `true` | `SITE_URL` non è l'URL stabile di questo branch (punto 1) |
| `live.email.ok` | `true` | `reason`: `brevo_ip_not_authorised`, `brevo_sender_not_listed`, `brevo_key_invalid`, … (punto 4) |
| `live.stripe.ok` | `true` | chiave non di test, endpoint mancante o eventi mancanti (punto 3) |
| `live.stripe.…webhookReachable` | `true` | `blocked_by_vercel_deployment_protection` → punto 2 |
| `mixOrders.ready` | `true` | manca `ORDER_LINK_SECRET` o una variabile Google (punti 1 e 5) |
| `live.drive.ok` | `true` | `invalid_grant`, `notFound`, `drive_root_in_trash`, … (punto 5) |

Puoi mandarmi uno screenshot di questa pagina: non contiene segreti.

---

## 1. Vercel — variabili d'ambiente (Preview)

Progetto `mrkll-v1` → **Settings → Environment Variables** → ambiente
**Preview** (meglio se limitato al branch `claude/elegant-hawking-oukftc`).
Tutte le chiavi e i segreti come **Sensitive**.

| Variabile | Valore | Nuova? |
|---|---|---|
| `SITE_URL` | URL **stabile** del branch, es. `https://mrkll-v1-git-claude-elegant-hawking-oukftc-<team>.vercel.app` (non l'URL del singolo deploy) | già esistente, da verificare |
| `ORDER_LINK_SECRET` | ≥ 32 caratteri casuali. Generali **sul tuo computer**: `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"` | **nuova** |
| `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `GOOGLE_DRIVE_REFRESH_TOKEN`, `GOOGLE_DRIVE_FOLDER_ID` | vedi punto 5 | nuove (se la PoC non è ancora configurata) |
| `ADMIN_USERNAME`, `ADMIN_PASSWORD_HASH`, `ADMIN_SESSION_SECRET` | `admin` + da `node scripts/admin-password.js --out-dir …` (pannello staff, `docs/admin-and-inquiries.md` §3) | se non già impostate |
| `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `STRIPE_SECRET_KEY` (`sk_test_…`), `STRIPE_WEBHOOK_SECRET`, `BREVO_API_KEY`, `BOOKING_IP_SALT` | come da `docs/launch-checklist.md` | già esistenti |

| `AUDIO_WORKER_TOKEN` | **facoltativa**: ≥ 32 caratteri casuali, solo se usi il worker di analisi sul computer dello studio (`docs/mix-master-portal.md` §7). Senza, l'analisi leggera gira subito sul server | nuova, facoltativa |

`GOOGLE_DRIVE_FOLDER_ID` per il portale: crea a mano in Drive la cartella
**MRKLL/ORDERS** e usa l'ID di quella (ogni ordine crea lì `MRK-O-…/01_ORIGINALS`, ecc.).

`ORDER_LINK_SECRET` firma i link privati di upload. **Non cambiarlo** dopo i
primi ordini: i link già inviati smetterebbero di funzionare.

Dopo le modifiche: **Deployments → ultimo deploy del branch → Redeploy**.

---

## 2. Vercel — Stripe deve poter raggiungere il webhook

La Preview è protetta da **Vercel Authentication**: Stripe non ha un login
Vercel, quindi riceve la pagina di accesso invece del nostro webhook. Il
pagamento riesce, ma **l'ordine resta "in attesa" per sempre** (è il motivo più
probabile dei problemi di pagamento sulla Preview).

Soluzione consigliata (lascia la Preview protetta per le persone):

1. Progetto → **Settings → Deployment Protection → Protection Bypass for
   Automation** → **Add Secret** (lascia generare il valore) → **Save**.
2. Copia il valore **solo** nell'URL del webhook Stripe (punto 3):
   `https://<URL stabile>/api/stripe-webhook?x-vercel-protection-bypass=<valore>`
3. Non usarlo altrove e non mandarmelo.

Alternativa più semplice ma meno riservata: **Vercel Authentication →
"Only Production Deployments" disattivato per le Preview** (le Preview diventano
pubbliche; le pagine restano `noindex`). Scegli tu.

Verifica: `/api/health?live=1` → `webhookReachable: true`.

---

## 3. Stripe — endpoint webhook di test

Dashboard Stripe in **modalità test / Sandbox** (interruttore in alto: mai
"Live"):

1. **Developers → Webhooks** (o *Workbench → Webhooks*) → **Add endpoint** /
   **Add destination**.
2. URL: quello del punto 2 (con `?x-vercel-protection-bypass=…` se usi il
   bypass).
3. Versione API: `2023-08-16` se Stripe la propone (è quella del codice).
4. Eventi — esattamente questi cinque:
   - `checkout.session.completed`
   - `checkout.session.async_payment_succeeded`
   - `checkout.session.async_payment_failed`
   - `checkout.session.expired`
   - `charge.refunded`
5. Salva → **Signing secret** (`whsec_…`) → copialo in `STRIPE_WEBHOOK_SECRET`
   (Vercel, Preview, Sensitive) → **Redeploy**.

Lo stesso endpoint serve sia alle sessioni di registrazione sia agli ordini
Mixing & Mastering: il codice li distingue da solo.

Verifica: `/api/health?live=1` → `live.stripe.ok: true`.

---

## 4. Brevo — "Your request could not be sent" (Studio Rental)

Il form di noleggio (e gli altri form) mostra quel messaggio **solo** quando
Brevo rifiuta l'email allo studio: il codice non finge mai un invio riuscito.
Sulla Preview il riquadro sotto il messaggio indica il motivo. I due casi più
probabili:

| Motivo mostrato | Cosa fare in Brevo |
|---|---|
| `brevo_ip_not_authorised` | **Security → Authorised IPs**: disattiva il blocco degli IP sconosciuti per questa chiave (le funzioni Vercel non hanno IP fissi) |
| `brevo_sender_not_valid` / `brevo_sender_not_listed` / `brevo_sender_not_active` | **Senders, Domains & Dedicated IPs → Senders**: aggiungi e verifica `studios@mrkll.com` (o il valore di `BREVO_SENDER_EMAIL`) |
| `brevo_key_invalid` / `brevo_unauthorised` | crea una nuova chiave API v3 e aggiornala in `BREVO_API_KEY` |
| `brevo_account_not_activated` | l'account Brevo non è ancora abilitato all'invio transazionale: completa l'attivazione richiesta da Brevo |

Da questa versione il cliente riceve anche una **conferma automatica** (testo
fisso, senza ripetere quello che ha scritto). Se solo la conferma fallisce, la
richiesta resta valida e il fallimento viene registrato nei log.

Verifica: `/api/health?live=1` → `live.email.ok: true`, poi il test 6.A.

---

## 5. Google Drive — upload reali (sezione 9)

Segui **`docs/drive-poc-checklist.md`, punti A–F** (account MRKLL, progetto
Google Cloud **senza billing**, consenso OAuth con il solo ambito `drive.file`
**pubblicato "In produzione"**, client desktop, `node scripts/google-auth.js`
sul tuo computer, variabili in Vercel Preview).

Requisiti rispettati dal disegno, da confermare col test reale:

| Requisito | Come |
|---|---|
| Nessun account Google per il cliente | il cliente usa solo il link privato `upload.html#t=…` |
| Nessuno storage a pagamento | i file finiscono nel Drive dell'account MRKLL (15 GB gratuiti; più spazio = decisione tua) |
| Nessun proxy Vercel per i dati | il browser invia i byte **direttamente a Google** a blocchi da 8 MiB; Vercel vede solo piccole richieste JSON |
| Ripresa | sessioni *resumable* di Google; dopo un'interruzione o un ricaricamento della pagina si riparte dall'offset confermato da Google |
| Integrità | MD5 calcolato nel browser, confrontato dal server con l'MD5 calcolato da Google, più dimensione, cartella e cestino |

Verifica: `/api/health?live=1` → `mixOrders.ready: true` e `live.drive.ok: true`.

---

## 6. Test reali sulla Preview (carte di test Stripe soltanto)

Carta di test: `4242 4242 4242 4242`, scadenza futura qualsiasi, CVC
qualsiasi. **Mai una carta vera.** Dopo ogni test controlla anche
**Brevo → Transactional → Logs**.

### 6.A Studio Rental (richiesta, non prenotazione)
1. `/studio-rental.html` → durata → giorno → orario → dati (usa una tua email)
   → spunta la conferma → **Send rental request**.
2. Atteso: messaggio "…your request has been sent. It is not a booking yet…"; email allo studio
   ("Website request — Studio Rental — …"); email di conferma a te.
3. Se compare "Your request could not be sent": mandami lo screenshot del
   riquadro diagnostico (punto 4).

### 6.B Recording (invariato)
1. `/recording.html` → un pacchetto → giorno/orario → **Continue** → Stripe →
   paga con `4242…`.
2. Atteso: `booking-success.html` mostra prima "processing" e poi "confermato"
   **solo dopo** il webhook; email di conferma.
3. Durante il pagamento l'orario è trattenuto 35 minuti ma **non** appare come
   occupato nel calendario pubblico (solo le prenotazioni confermate contano).

### 6.C Mixing & Mastering — acquisto + upload reale (richiede migrazioni 6 **e** 7: con la sola 6 gli ordini restano chiusi, "Ordering is temporarily unavailable")
1. `/mixing.html` → **Beat + vocals · €89** → **Order mix · €89**.
2. Pagina ordine: controlla **Total €89** (un solo importo, nessuna voce IVA); dati; accetta i
   termini → **Continue to payment** → Stripe → `4242…`.
3. Atteso: pagina "Payment received, activating" → dopo il webhook si apre da sola la
   pagina privata di upload; arriva l'email con il link privato.
4. Upload: carica un file di prova **grande** (vedi 6.D) come *Beat* e uno
   piccolo come *Vocals*; durante il file grande spegni il Wi-Fi ~20 s e
   riaccendilo; poi **ricarica la pagina**, scegli di nuovo lo stesso file:
   deve ripartire dall'offset salvato da Google.
5. **Confirm — my files are complete** → email allo studio.
6. `/studio-admin.html` → **Mixing & Mastering orders** → apri l'ordine: per
   ogni file c'è la riga `… bytes · MD5 … (Drive = upload ✓)`. Confronta con:
   - dimensione del file sul tuo computer (in byte);
   - MD5 sul tuo computer: macOS `md5 mrkll-poc-2GB.bin` · Linux
     `md5sum mrkll-poc-2GB.bin` · Windows `certutil -hashfile mrkll-poc-2GB.bin MD5`.
7. **Accept** su entrambi → **Mark files received (all required accepted)** →
   **Start production** (il cliente riceve un'email) → link https di consegna →
   **Complete and send delivery link**.
8. Facoltativo: **Ask for a new export** su un file → il cliente riceve la nota
   e il link; l'ordine torna ad "awaiting files".
9. Facoltativo: rimborso dalla Dashboard Stripe → l'ordine passa a "refunded".

Mandami: screenshot della riga MD5 nel pannello staff, l'MD5 calcolato sul tuo
computer, la dimensione in byte e il tempo totale. Solo allora potrò scrivere
nel report che l'upload reale su Drive funziona.

### 6.E Portale + analisi audio (richiede migrazioni 6 **e** 7)
Usa solo file tuoi (un beat e una voce esportati da te), mai file di clienti.
1. Ordine **Beat + vocals** (test `4242…`) → pagina di upload: compaiono la guida
   formati ("No ZIP needed"), i campi Artist / Track title, lo stato "Awaiting files".
2. Carica il WAV del beat come *Beat* e la voce come *Lead vocals*: sotto ogni file
   compaiono formato (es. "WAV · 48 kHz · 24-bit · stereo · 3:12") ed eventuali avvisi.
3. Cambia il tipo di un file dal menu, poi rimettilo; salva Artist / Track title.
4. **Confirm** → stato "Awaiting technical review".
5. Drive: `MRKLL/ORDERS/MRK-O-…/01_ORIGINALS` con i nomi originali,
   `07_INSTRUMENTAL/INSTRUMENTAL_01.wav` e `05_VOCALS/LEAD_VOCAL_01.wav` compaiono solo
   dopo che in `/studio-admin.html` accetti i file; `09_NOTES/PROJECT_NOTES.txt`.
6. Ripeti con **Full stems** (kick, hi-hat, basso, voce): nel pannello ogni stem ha un
   suggerimento "for review" (nessuno è automatico: il modello non è calibrato) →
   **Approve** uno, **Correct** un altro → la copia va nella cartella giusta
   (`02_DRUMS/KICK_01.wav`, …) e la decisione compare nello storico.
7. Facoltativo, spazio pieno: non serve provarlo su Drive reale (è simulato nei test).

Mandami screenshot di pagina cliente, pannello staff e struttura cartelle in Drive.

### 6.D File di prova (dati casuali, mai file di clienti)
- macOS / Linux, 2 GiB: `head -c 2147483648 /dev/urandom > mrkll-poc-2GB.bin`
- Windows PowerShell: vedi `docs/drive-poc-checklist.md`, punto G.1.

---

## 7. Migrazioni Supabase staging — quattro approvazioni separate

**Nessuna è stata eseguita.** Ognuna è un file del repository, una sola
transazione (`begin … commit`), solo aggiunte (nessuna tabella o dato esistente
viene cancellato), con controlli che si fermano se l'ordine è sbagliato o se è
già stata applicata. Tutte sono state eseguite e testate **solo** su un
PostgreSQL locale usa e getta (`npm run test:db`).

Si eseguono con il workflow protetto già in uso
(`docs/staging-migrations.md`): io pubblico la richiesta, GitHub la ferma, tu
approvi in **Actions → Review deployments**.

| # | File | SHA-256 | Cosa aggiunge | Senza di essa |
|---|---|---|---|---|
| 4 | `supabase/migrations/20261213000000_occupancy.sql` | `ee347efe6ef87a862e4336cd23da43d0a723b0251f46598e0a87165233dda86e` | 1 funzione di sola lettura `get_occupancy` (quanto è occupato ogni giorno, solo numeri aggregati; i pagamenti in corso **non** contano) | il calendario funziona, ma senza la sfumatura di occupazione |
| 5 | `supabase/migrations/20261214000000_agenda.sql` | `d7a7525afc42eba59fd3df20f66db729ba75f7d077e1a2542c2297ac0ca46718` | agenda tecnici: colonne nuove facoltative su `bookings` / `blackout_periods`, tabella `admin_audit_log`, 1 trigger nuovo, 8 funzioni nuove (compresa quella del trigger) e 1 funzione sostituita (`bookings_fill_defaults`), tutte solo `service_role`. **Richiede la 4.** | il pannello staff non può gestire noleggi, uso interno e manutenzioni |
| 6 | `supabase/migrations/20261215000000_mix_orders.sql` | `dd8b21408a4dd9dc11633ab186e91da7bde17587b0f5063715ee49ac8d22921e` | ordini Mixing & Mastering: 4 tabelle nuove (`mix_services`, `mix_orders`, `mix_order_files`, `mix_order_events`), 25 funzioni nuove solo `service_role` (compresa `mix_purge_personal_data`), RLS attiva senza policy, nessun trigger, nessun oggetto esistente modificato. Legge (non scrive) `payment_refunds` della migrazione 3. **Indipendente da 4 e 5** (verificato: vedi 7.1) | **l'acquisto online di Mixing/Mastering non funziona** ("Ordering is temporarily unavailable"; sulla Preview la diagnosi dice `orders_not_installed`) |
| 7 | `supabase/migrations/20261216000000_mix_portal.sql` | `1bccd37fb9aa482ba1da416c08bb875e447caeeb94fe8e803eaeef0ee28101f6` | portale Mix & Master: link privati con hash SHA-256, analisi audio, coda job, classificazioni, decisioni dei tecnici, copie organizzate su Drive. 6 tabelle nuove, 4 colonne nuove su `mix_orders`, 22 funzioni nuove + 3 sostituite (`mix_slots`, `mix_new_reference`, `mix_purge_personal_data`), tutte solo `service_role`, RLS attiva senza policy, nessun trigger, nessun dato esistente modificato. **Richiede la 6.** Dettagli: `docs/mix-master-portal.md` §8 | il codice di questo branch **non apre il portale** (link, upload, analisi): dopo la 6, serve anche la 7 |

Per approvarne una, scrivimi per ciascuna, separatamente, ad esempio:

> Approvo la migrazione 6 (mix_orders) sullo staging, SHA-256 dd8b2140…921e.

Io allora pubblico solo quella richiesta; poi serve il tuo **Approve and deploy**
su GitHub. Per la 5 serve prima la 4; per la 7 serve prima la 6.

> Approvo la migrazione 7 (mix_portal) sullo staging, SHA-256 1bccd37f…0101f6.

### 7.1 Migrazione 6 — indipendenza e compatibilità con lo staging

Verificato su un PostgreSQL locale usa e getta che riproduce lo stato dello
staging (migrazioni 1–3 + `seed.sql` + `holidays.sql`, **senza** 4 e 5):

- nessun riferimento a oggetti delle migrazioni 4/5 (`get_occupancy`,
  `admin_kind`, `admin_audit_log`, `blackout_periods`, funzioni agenda); gli
  unici oggetti esterni usati sono `email_notifications`, `stripe_events`
  (controllo d'ordine) e `payment_refunds` (lettura), tutti della migrazione 3;
- applicata la sola 6: schema, funzioni, trigger, vincoli, permessi e dati
  esistenti identici prima e dopo (impronta confrontata);
- seconda esecuzione rifiutata ("Migration 6 is already applied"), nulla cambia;
- test SQL della 6: 74 controlli ok; test SQL di prenotazioni e webhook ancora
  ok con la 6 applicata; poi 4 e 5 si applicano ancora sopra la 6.

### 7.2 Migrazione 6 — revisione di sicurezza (dicembre 2026)

Problemi trovati e **corretti prima della richiesta di approvazione** (con test):

| # | Problema | Correzione |
|---|---|---|
| S1 | Rimborso arrivato **prima** della conferma di pagamento (eventi Stripe fuori ordine): l'ordine diventava comunque `paid` con link attivo | `mix_mark_paid` controlla `payment_refunds`: rimborso totale già registrato ⇒ ordine `refunded`, link chiuso, nessuna e-mail |
| S2 | Un errore temporaneo del database durante `charge.refunded` veniva ignorato: il rimborso finiva nel ramo prenotazioni e l'ordine restava pagato | solo l'errore "migrazione 6 non applicata" viene saltato; ogni altro errore ⇒ 500 e Stripe riprova |
| S3 | Upload "complete" con l'id Drive di un **altro** file dell'ordine: la pulizia dopo il controllo MD5 poteva cestinare un file già ricevuto/accettato, anche a produzione iniziata | si completa solo un upload in corso, solo con upload aperti, mai con un file Drive già usato dall'ordine; controllato anche il tipo di file (`slot`) |
| S4 | La pagina di successo (id della sessione Checkout, che resta nella cronologia del browser) restituiva **sempre** il link valido, anche quello rinnovato dallo staff | link solo nelle prime 24 h dal pagamento e solo il link originale; poi vale il link inviato per e-mail |
| S5 | Link revocato o scaduto controllato solo dall'API | anche il database rifiuta upload, note e conferma (`ORDER_LINK_REVOKED` / `ORDER_LINK_EXPIRED`) |
| S6 | Lo staff poteva "controllare" file di ordini non pagati, rimborsati o già in produzione (e-mail di ricaricamento fuorviante) | solo ordini pagati con file ancora da controllare (`ORDER_FILES_LOCKED`) |
| S7 | GDPR: nessuna minimizzazione; l'hash dell'indirizzo IP e i dati degli ordini mai pagati restavano per sempre | `mix_purge_personal_data()`: hash IP tolto dopo 2 giorni; nome, e-mail, telefono, titolo e note degli ordini **mai pagati** tolti dopo 30 giorni (registrato nella cronologia) |

Verificato senza modifiche: token del link HMAC-SHA256 (160 bit) mai salvato,
confronto a tempo costante, versione nel token (revoca/rinnovo invalidano i
link precedenti); ogni operazione del cliente è legata all'ordine del token
(file, sessioni di upload, cartella Drive); stato "pagato" solo dal webhook
firmato (firma sul corpo grezzo, tolleranza 5 minuti, modalità test/live,
sito), importo **e** valuta esatti altrimenti `needs_review`; eventi
duplicati saltati (`stripe_events`), funzioni idempotenti, e-mail al massimo
una volta; area staff con sessione firmata `HttpOnly`/`SameSite=Strict`,
Origin obbligatorio sulle scritture, tentativi di login limitati, ogni azione
registrata con il nome dello staff; tabelle non leggibili con chiavi
pubbliche, ordini mai cancellabili dall'API, cronologia solo in aggiunta.

Restano (decisioni tue, non difetti bloccanti):

- **Conservazione degli ordini pagati** (dati fiscali): non vengono toccati
  dalla pulizia. Il periodo (es. 6 anni) va deciso da te/consulente.
- **File su Google Drive**: non vengono cancellati automaticamente; serve una
  regola (es. cartella cestinata N giorni dopo la consegna).
- **Rimborso parziale**: l'ordine resta pagato e il link attivo (registrato
  nella cronologia, nessun avviso e-mail allo studio).
- **Nome staff dichiarato**: la password è unica per lo studio, quindi il nome
  nel registro non è verificato persona per persona.
- I limiti di frequenza dell'API sono in memoria per istanza (indicativi).
- **Pianificazione della pulizia**: dopo la 6, con la tua approvazione, va
  aggiunto a pg_cron
  `select cron.schedule('mrkll-purge-mix-orders', '23 3 * * *', $$select public.mix_purge_personal_data()$$);`
  (non è in `supabase/cron.sql` per non rompere quel file finché la 6 non c'è).

---

## 8. Contenuti da confermare (non li ho inventati, ma vanno validati)

| Voce | Dove | Stato |
|---|---|---|
| Prezzi di lancio (dicembre 2026) | tutte le pagine, WhatsApp, e-mail, area staff | approvati da MRKLL: un solo prezzo finale, nessuna voce IVA mostrata (`docs/pricing-and-email.md`) |
| Tempi indicativi: Beat+Vocals 5–7 giorni lavorativi (+~2 con master), Stems 7–10, Mastering 2–3 | pagine prodotto | stime da confermare |
| Revisioni: le pagine dicono "Revisions on your consolidated notes" senza un numero | pagine prodotto | da confermare (aggiungere un numero?) |
| Immagine hero Home (IMG-32) e LIVE (IMG-17, IMG-18): immagini provvisorie dal vecchio sito, aspetto da render; diritti d'uso da confermare | `images/manifest.json` | provvisorie |
| Slot LIVE IMG-33…36 (palco, sound, regia, backstage) | `images/manifest.json` | segnaposto: servono foto reali |
| Testi LIVE: presi dalla presentazione; tolte le frasi non verificabili ("global", "full surround", foto con folle) | `live.html` | da rileggere |
| Nessuna data LIVE annunciata: la pagina lo dice esplicitamente | `live.html` | ok finché non ci sono date reali |

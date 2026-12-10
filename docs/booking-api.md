# MRKLL — API di prenotazione

Tutte le API girano come Vercel Functions in `api/`. Il browser non comunica mai con Supabase.
Le chiavi restano solo lato server.

| Endpoint | Metodo | Scopo |
|---|---|---|
| `/api/availability?package=pro&month=2026-12` | GET | Calendario reale del mese: stato dei giorni e orari della griglia (ora di Barcellona) |
| `/api/create-checkout-session` | POST | Blocca lo slot (35 min) e crea la sessione Stripe Checkout (30 min) |
| `/api/release-hold` | POST | Rilascia lo slot bloccato da questo browser (annullamento / cambio orario) |
| `/api/stripe-webhook` | POST | Webhook Stripe: conferma, scadenze, rimborsi, conflitti ed email |
| `/api/health` | GET | Solo Preview/locale (404 in Production): controllo delle variabili e del database, senza valori |

### Errori di `/api/availability` (cosa vede il cliente)

| Risposta | Significato | Calendario |
|---|---|---|
| 200 | Disponibilità reale | Mese, giorni, orari; "No available dates in …" se il mese non ha giorni liberi |
| 500 `CONFIG_ERROR` | Variabili Supabase mancanti o errate | "Online booking is not available right now…" + CONTACT US; griglia nascosta |
| 503 `SERVICE_UNAVAILABLE` | Supabase non risponde, chiave rifiutata, schema mancante… | "Availability is temporarily unavailable…" + TRY AGAIN; griglia nascosta |
| nessuna risposta | Connessione assente o timeout (15 s) | "We couldn't reach the booking system…" + TRY AGAIN |

Fuori da Production la risposta d'errore aggiunge `detail` (500: quale variabile manca o non è
valida, mai il valore, più `otherSupabaseVariables` se esistono variabili Supabase con altri nomi
che questo sito non legge) oppure `reason` (503):

| `reason` | Causa |
|---|---|
| `supabase_host_not_found` | `SUPABASE_URL` punta a un host inesistente (URL sbagliato o progetto eliminato) |
| `network_error` | nessuna risposta HTTP: connessione rifiutata, timeout, TLS |
| `database_unreachable` | Supabase risponde ma il suo database no (progetto in pausa o in riavvio) |
| `database_auth_failed` | chiave rifiutata (sbagliata, revocata o di un altro progetto) |
| `database_permission_denied` | la chiave non ha accesso alle tabelle (chiave *publishable* invece della *secret*) |
| `database_schema_missing` | tabelle/funzioni assenti: migrazioni non applicate a quel progetto |
| `database_not_seeded` | impostazioni dello studio assenti (seed non applicato) |
| `database_error` | altro: vedere i log della funzione |

La pagina di checkout le mostra sotto il messaggio ("Diagnostic (not shown in production): …") e
nella console del browser. Sono attive solo se `VERCEL_ENV` è `preview` o `development` (o in
locale): se Vercel non espone le *System Environment Variables*, il deploy è trattato come
Production e i dettagli restano solo nei log della funzione (Vercel → Logs).

## `POST /api/create-checkout-session`

```json
{ "packageId": "pro", "date": "2026-12-03", "startTime": "10:00" }
```

Risposta `200`:

```json
{ "url": "https://checkout.stripe.com/...", "bookingId": "uuid", "releaseToken": "43 caratteri",
  "reference": "MRK-1A2B3C4D", "holdExpiresAt": "2026-11-09T10:35:00.000Z" }
```

`bookingId` e `releaseToken` vanno conservati in `sessionStorage` dal checkout (passo 2.5):
servono per rilasciare lo slot se il cliente annulla o sceglie un altro orario.

Errori: `400 INVALID_INPUT`, `403 ORIGIN_NOT_ALLOWED`, `404 PACKAGE_NOT_FOUND`,
`409 SLOT_UNAVAILABLE` (appena preso), `409 SLOT_NOT_BOOKABLE` (fuori griglia, orario, preavviso,
orizzonte), `415`, `429 TOO_MANY_HOLDS`, `502 PAYMENT_PROVIDER_ERROR` (lo slot viene liberato
subito), `503 SERVICE_UNAVAILABLE`.

## `POST /api/release-hold`

```json
{ "bookingId": "uuid", "releaseToken": "token ricevuto dal checkout" }
```

Risponde sempre `200 { "released": true | false }` (nessun dettaglio sul perché). La sessione Stripe
viene fatta scadere **prima** di liberare lo slot; una sessione già pagata non viene mai rilasciata.

## Rilascio automatico degli slot non pagati

1. Annullamento su Stripe → ritorno al checkout → `release-hold` (immediato).
2. Pagamento abbandonato → la sessione Stripe scade dopo 30 min; il blocco scade a 35 min e lo slot
   torna libero automaticamente (alla prenotazione successiva e con il job `pg_cron` ogni 5 min).
3. Il webhook `checkout.session.expired` libera lo slot appena Stripe chiude la sessione.

## `POST /api/stripe-webhook`

Firma verificata sul corpo grezzo con `STRIPE_WEBHOOK_SECRET` (tolleranza 5 minuti). Eventi da
abilitare sull'endpoint in Stripe (Developers → Webhooks):

| Evento | Effetto |
|---|---|
| `checkout.session.completed` | Pagamento riuscito → prenotazione `confirmed`, email a cliente e studio |
| `checkout.session.async_payment_succeeded` | Come sopra (metodi asincroni; oggi non attivi) |
| `checkout.session.async_payment_failed` | Slot liberato |
| `checkout.session.expired` | Slot liberato |
| `charge.refunded` | Rimborso totale → `refunded`, slot liberato, email; parziale → solo registrato |

Casi particolari:

- **Pagamento arrivato dopo la scadenza, slot già preso** → rimborso automatico (una sola volta,
  chiave di idempotenza `conflict-refund-<booking>`), email di scuse al cliente, avviso allo studio.
- **Importo diverso dal prezzo** → stato `needs_review`, slot mantenuto, avviso allo studio.
- **Pagamento senza prenotazione corrispondente** → avviso "ACTION NEEDED" allo studio.
- **Sessioni create prima del nuovo checkout** (senza `booking_id`, ma con `packageType` noto +
  `date` + `time` nei metadata) → stesse email del vecchio webhook, una sola volta. Disattivabili
  con `BOOKING_LEGACY_EMAILS=disabled`.
- **Qualsiasi altro pagamento senza `booking_id`** (altri prodotti sullo stesso account Stripe,
  metadata incompleti, pacchetto sconosciuto) → ignorato, **nessuna email** (prima veniva trattato
  come "Recording Pro" e confermato al cliente).
- **Sessioni o addebiti di un altro sito** (`metadata.site` diverso dall'host di `SITE_URL`, es.
  staging e produzione sullo stesso account Stripe) → ignorati prima di toccare il database,
  nessuna email. Ogni nuova Checkout Session porta `metadata.site` (anche sul PaymentIntent).
  Le sessioni senza `site` (create prima di questa modifica) vengono elaborate come prima.

Idempotenza: un evento già elaborato viene ignorato; ogni passo nel database è ripetibile senza
effetti; ogni email è "prenotata" nel database prima dell'invio, quindi eventi duplicati,
simultanei o fuori ordine non producono mai conferme o email doppie.

Errori: `400` firma non valida (Stripe non riprova) · `500` errore temporaneo — database, Brevo
(rete, 5xx, 429, 401/403) o rimborso Stripe — e Stripe riprova per 3 giorni, inviando solo le email
mancanti. Un errore Brevo definitivo (es. indirizzo non valido) viene registrato come `abandoned`.

## `GET /api/booking-status?session_id=cs_…`

Usata da `booking-success.html` per mostrare lo stato **reale** (la pagina non dice mai
"confermato" da sola). Solo lettura; nessun dato personale nella risposta.

`200 { status, reference, packageId, packageName, date, startTime, endTime, timezone, amountCents, currency, testMode }`

| `status` | Quando |
|---|---|
| `confirmed` | Il webhook ha confermato il pagamento |
| `processing` | Stripe dice "pagato" ma il webhook non è ancora arrivato (la pagina riprova per ~1 minuto) |
| `awaiting_payment` | Checkout ancora aperto, non pagato |
| `review` / `conflict` / `refunded` | `needs_review` / `payment_conflict` / `refunded` nel database |
| `expired` | Hold scaduto o annullato, nessun pagamento |

Errori: `400` id non valido · `404` nessuna prenotazione · `405` · `500` configurazione · `503` database.

## `POST /api/contact`

Form "REQUEST BOOKING" di `booking.html`. Invia **solo allo studio** (`STUDIO_NOTIFICATION_EMAIL`)
un'email Brevo con reply-to = mittente; nulla viene salvato e nulla viene inviato al mittente
(il form non può essere usato per spedire email a terzi).

Protezioni: solo `application/json` (415), origine del sito (403), corpo ≤ 16 KB (413), validazione
campo per campo (400 con `fields`), honeypot `website` e tempo minimo di compilazione 2,5 s (i bot
ricevono 200 ma nulla viene inviato), limite in memoria 5 richieste / 10 min per IP (hash, mai in
chiaro) e 40 / 10 min per istanza (429 + `Retry-After`). Il limite in memoria vale per singola
istanza: il limite vero va impostato nel Firewall Vercel (vedi `docs/launch-checklist.md`).

## Variabili d'ambiente (Vercel → Settings → Environment Variables)

Inserirle solo dalla dashboard Vercel, mai nel codice o in chat. Per ora solo nell'ambiente **Preview**.

| Variabile | Contenuto |
|---|---|
| `SUPABASE_URL` | Project URL del progetto Supabase di staging |
| `SUPABASE_SECRET_KEY` | Secret key Supabase (`sb_secret_…`) — *Sensitive* |
| `STRIPE_SECRET_KEY` | Chiave Stripe **test** (`sk_test_…` o `rk_test_…`) — *Sensitive* |
| `STRIPE_WEBHOOK_SECRET` | Segreto del webhook (`whsec_…`) — *Sensitive* |
| `BREVO_API_KEY` | Chiave Brevo — *Sensitive* |
| `BREVO_SENDER_EMAIL` | Facoltativa, default `studios@mrkll.com` (mittente verificato in Brevo) |
| `STUDIO_NOTIFICATION_EMAIL` | Facoltativa, default `studios@mrkll.com` (riceve le notifiche) |
| `SITE_URL` | URL pubblico del sito per quell'ambiente (https). Usato anche dal webhook per riconoscere le sessioni del proprio sito |
| `BOOKING_LEGACY_EMAILS` | Facoltativa. `disabled` = nessuna email per le sessioni del vecchio checkout |
| `BOOKING_IP_SALT` | Stringa casuale di almeno 32 caratteri — *Sensitive* |

Blocco di sicurezza: una chiave Stripe **live** viene rifiutata finché non si imposta anche
`STRIPE_LIVE_MODE=enabled` (da fare solo al go-live, con approvazione).

## Test

```bash
npm test
```

Esegue test unitari (con tre fusi orari diversi del server), test SQL e test di integrazione su un
PostgreSQL locale temporaneo. Nessuna chiamata a Supabase o Stripe reali.

## Pagina di checkout (`checkout.html`)

- `js/booking-core.js`: logica pura (formati, stati di giorni e orari, messaggi d'errore), testata in Node.
- `js/booking.js`: collega la pagina alle API. Nessun prezzo, durata o orario è scritto nel codice:
  arrivano tutti da `/api/availability`; al server si inviano solo pacchetto, data e ora d'inizio.
- Il blocco creato (`bookingId` + `releaseToken`) è salvato in `sessionStorage` (`mrkll.bookingHold`)
  e viene rilasciato quando il cliente annulla su Stripe, torna indietro col browser o sceglie un
  altro orario.
- Il link dai pacchetti resta `checkout.html?package=starter|pro|legend`; il pacchetto si può
  cambiare anche dal riepilogo.

## Vedere l'anteprima su Vercel (Preview)

Se il repository GitHub è collegato a Vercel, ogni push sul branch `claude/elegant-hawking-oukftc`
crea automaticamente un deploy **Preview** (non tocca la produzione):

1. Vercel → progetto → **Deployments**: il deploy del branch ha un URL fisso del tipo
   `https://<progetto>-git-claude-elegant-hawking-oukftc-<team>.vercel.app` (anche nella pagina del
   commit su GitHub, nella spunta "Vercel").
2. Apri `<URL>/checkout.html?package=pro`.

Perché il calendario mostri dati reali, l'ambiente **Preview** deve avere le variabili elencate sopra
(Supabase di staging + chiavi Stripe **test**) e `SITE_URL` uguale all'URL del branch. Senza
variabili il calendario mostra "Online booking is not available right now".

### Diagnosi del calendario su una Preview

1. Apri `<URL>/api/health`: `ready: true` se tutto è a posto. Se risponde 404 su una Preview,
   Vercel non espone `VERCEL_ENV` (Settings → Environment Variables → *Automatically expose System
   Environment Variables*). Ogni voce di `checks` dice quali
   variabili controlla e, se manca qualcosa, `detail` (es. `Missing environment variable SUPABASE_URL`)
   o `reason` per il database. Nessun valore viene mai mostrato.
2. Oppure apri `<URL>/api/availability?package=pro`: con un errore, `detail` / `reason` dicono la causa.
3. In alternativa: DevTools → Console (`[MRKLL booking] availability unavailable: …`) o Network
   (`/api/availability`), oppure Vercel → Deployments → il deploy → **Logs**
   (`availability_config_error` / `availability_failed`).
4. Dopo aver aggiunto o cambiato variabili su Vercel serve un **nuovo deploy** (Redeploy del
   Preview, o un nuovo push): le variabili non si applicano ai deploy già esistenti.

Nota: Vercel protegge di default i deploy Preview con il login (*Deployment Protection*). Il browser
del proprietario li vede; Stripe invece non può chiamare il webhook su un deploy protetto: per i
test del webhook servirà il *Protection Bypass for Automation* (passo 2.7).

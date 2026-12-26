# MRKLL — Checklist di lancio e configurazioni esterne

Ogni voce dice **chi** la esegue. **[Tu]** = richiede il tuo accesso/approvazione (dashboard
esterne, segreti, dati reali). **[Codice]** = già pronto nel repository, da verificare dopo il
deploy. Nessuna di queste operazioni è stata eseguita: il lavoro è solo locale e non pubblicato.

## 1. Vercel

| # | Azione | Chi |
|---|---|---|
| V1 | **Node.js 22.x**: ora dichiarato in `package.json` (`engines.node`), che Vercel rispetta (supabase-js 2.118 richiede Node ≥ 22). Verificare che Settings → Build & Deployment non imponga un'altra versione | [Codice] → verifica [Tu] |
| V2 | Variabili d'ambiente **Preview** (staging): `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `STRIPE_SECRET_KEY` (`sk_test_`/`rk_test_`), `STRIPE_WEBHOOK_SECRET`, `BREVO_API_KEY`, `SITE_URL`, `BOOKING_IP_SALT` (≥ 32 caratteri casuali). Facoltative: `BREVO_SENDER_EMAIL`, `STUDIO_NOTIFICATION_EMAIL`, `BOOKING_LEGACY_EMAILS`. Segreti marcati *Sensitive*. | [Tu] |
| V2a | **Calendario della Preview vuoto ("Booking is temporarily unavailable")**: il codice dell'API è verificato in locale contro PostgREST (lo stesso server REST di Supabase) e funziona; sulla Preview la risposta è un errore di configurazione o di collegamento. Verifica: apri `<URL Preview>/api/health` (dopo il deploy di questo lavoro) — indica quale variabile manca o se Supabase rifiuta la chiave/non risponde. Valori attesi: `SUPABASE_URL` = `https://<ref-staging>.supabase.co` (Supabase → Project Settings → Data API), `SUPABASE_SECRET_KEY` = chiave **secret** (`sb_secret_…`, Project Settings → API Keys; non la *publishable*). Dopo la modifica: **Redeploy** della Preview | [Tu] |
| V3 | `SITE_URL` di Preview = URL **stabile** del branch (es. `https://mrkll-v1-git-<branch>-mrkll.vercel.app`), non l'URL del singolo deploy | [Tu] |
| V4 | **Deployment Protection**: se attiva sulle Preview, Stripe non riesce a chiamare `/api/stripe-webhook` (riceve 401). Usare "Protection Bypass for Automation" e aggiungere il parametro `x-vercel-protection-bypass` all'URL del webhook in Stripe, oppure escludere il percorso | [Tu] |
| V5 | **Firewall / Rate limiting** (Vercel WAF): regola per `/api/contact` (es. 5 richieste / 10 min per IP) e per `/api/create-checkout-session` (es. 20 / 10 min per IP). Il limite in memoria nel codice è solo una prima difesa per istanza | [Tu] |
| V6 | Dopo il deploy: controllare che gli header di `vercel.json` arrivino (CSP, HSTS, X-Frame-Options) e che la console del browser sia pulita | [Codice] → verifica [Tu] |
| V7 | Dominio `mrkll.com`: canonical, sitemap e Open Graph usano `https://mrkll.com`. Se il dominio di produzione è un altro, va cambiato in tutte le pagine (`grep -r mrkll.com *.html sitemap.xml robots.txt`) | [Tu] conferma |

## 2. Stripe

| # | Azione | Chi |
|---|---|---|
| S1 | **Isolamento staging/produzione** (consigliato): usare una **Sandbox Stripe separata** per lo staging. Se staging e produzione condividono lo stesso account test, il webhook di produzione attuale (`master`, vecchio codice) riceve anche gli eventi dello staging e manda email di conferma "legacy" per prenotazioni di test. Il nuovo codice ignora gli eventi di un altro sito (`metadata.site`), ma **solo dopo che è in produzione** | [Tu] |
| S2 | Endpoint webhook per lo staging: `https://<SITE_URL>/api/stripe-webhook` con gli eventi `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired`, `charge.refunded`. Copiare il *signing secret* in `STRIPE_WEBHOOK_SECRET` (Preview) | [Tu] |
| S3 | **Versione API** dell'endpoint: il codice fissa `2023-08-16` (SDK 13.11). Creare l'endpoint con la stessa versione, oppure verificare il payload con quella dell'account | [Tu] |
| S4 | Metodi di pagamento: **Card** e **Link** attivi in Dashboard → Settings → Payment methods (Apple Pay/Google Pay passano da Card). Nessun metodo asincrono (SEPA ecc.) per ora: l'hold dura 35 minuti | [Tu] |
| S5 | Test end-to-end su Preview **solo con carte di test** (`4242 4242 4242 4242`): pagamento, annullamento, scadenza (30 min), rimborso totale e parziale dalla dashboard; verificare stato su `booking-success.html` ed email | [Tu] + io guido |
| S6 | Go-live: chiavi live solo in **Production**, `STRIPE_LIVE_MODE=enabled`, nuovo endpoint live con nuovo secret | [Tu], con approvazione esplicita |

## 3. Brevo

| # | Azione | Chi |
|---|---|---|
| B1 | Mittente verificato `studios@mrkll.com` (o quello in `BREVO_SENDER_EMAIL`) | [Tu] |
| B2 | Dominio `mrkll.com` autenticato (SPF, DKIM, DMARC) per non finire in spam | [Tu] |
| B3 | **Restrizione IP** della chiave API: le funzioni Vercel non hanno IP fissi. Se la chiave ha "Authorized IPs" attivo, Brevo risponde 401 → disattivare la restrizione per questa chiave (o usare Vercel Static IPs) | [Tu] |
| B4 | Indirizzo che riceve richieste e notifiche: `STUDIO_NOTIFICATION_EMAIL` (default `studios@mrkll.com`). Il sito mostra anche `contact@mrkll.com`: confermare quale indirizzo è quello giusto | [Tu] conferma |
| B5 | Dopo il primo test: controllare in Brevo → Transactional → Logs consegna ed eventuali errori | [Tu] |

## 4. Supabase (staging, poi produzione)

| # | Azione | Stato |
|---|---|---|
| D1 | Migrazioni 1–3, seed, 17 festività | ✅ applicate allo staging (workflow approvato) |
| D2 | `supabase/cron.sql` (pg_cron: `expire_stale_holds` ogni 5 min, `purge_stale_hold_data` giornaliero) | ⏳ da applicare — [Tu] approvazione |
| D3 | `supabase/verify.sql` (controlli di sola lettura: funzioni, permessi, RLS, cron) | ⏳ da eseguire — [Tu] approvazione |
| D4 | Advisor di sicurezza Supabase (Database → Advisors) senza avvisi critici | [Tu] |
| D5 | Nessuna modifica di schema in questo blocco di lavoro: il codice nuovo usa solo funzioni già installate (`get_booking_details`) e una lettura di `bookings.stripe_checkout_session_id` con la chiave secret | — |
| D6 | Produzione: nuovo progetto Supabase, stesse migrazioni + seed + festività + cron, backup attivi | [Tu] |

## 5. Contenuti che solo tu puoi fornire

| # | Voce |
|---|---|
| C1 | ~~Numero WhatsApp~~ — fatto: +34 644 624 313 in `js/whatsapp.js` (cambiato il 26/12/2026; prima +34 644 136 936). Non c'è più un pulsante WhatsApp fisso: WhatsApp compare solo come ultimo passo di una richiesta registrata (vedi `docs/whatsapp-booking.md`) |
| C2 | **Privacy policy / note legali** (il form raccoglie nome, email, telefono): testo da fornire o approvare |
| C3 | Conferma dell'indirizzo email pubblico (`contact@` o `studios@`) |
| C4 | Foto hero di Mixing e Mastering (oggi usano la foto della pagina Contact; esistono `mixing.jpg` e `mastering.jpg` non usate) — vedi report, richiede tua approvazione |

## 6. Verifiche finali prima del merge su `master`

1. `npm test` verde (unit, SQL, integrazione, browser) e `npm run test:staging`.
2. Preview: pagine senza errori in console, menu mobile, form di richiesta (email ricevuta), checkout
   con carta di test, pagina di conferma con stato reale, webhook 200 nei log Stripe.
3. Lighthouse su Preview (mobile): Performance/SEO/Accessibility/Best Practices.
4. Solo dopo la tua approvazione: merge, deploy di produzione, variabili Production.

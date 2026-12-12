# MRKLL — Fase 3: completamento commerciale e rifinitura UX

Baseline: `34d995e`. Branch: `claude/elegant-hawking-oukftc`. Nessun merge su `master`, nessun deploy in Production.
Non sono stati modificati Stripe, Supabase, schemi o dati del database, variabili d'ambiente né il comportamento dei pagamenti.

## 1. Flash blu/viola del menu mobile — causa e correzione

**Cosa si vedeva.** Overlay nero a tutto schermo, voci di menu blu/viola, pulsanti con bordo blu/viola, un elemento rosso in basso a sinistra.

**Elemento e regola responsabili.** Non è un'animazione del menu. È la pagina disegnata **per un istante senza `css/mrkll.css`**:

- Il primo contenuto del DOM è `<header class="navbar">` seguito da `<nav class="mobile-menu" id="mobileMenu">`. Senza stile appare come un elenco di link su sfondo nero, cioè sembra un menu aperto.
- Lo sfondo nero viene dalla riga inline della fase 2 `<style>html{background:#050505;color-scheme:dark}</style>` insieme a `<meta name="color-scheme" content="dark">`.
- Con `color-scheme: dark`, il foglio di stile del browser colora i link con le regole `a:-webkit-any-link { color: -webkit-link }` e `a:visited`. In schema scuro valgono #9e9eff (blu) e #d0adf0 (viola).
- I `<button>` (hamburger, chiudi, dropdown STUDIOS) ricevono il bordo dello stile nativo scuro.
- L'elemento rosso è il primo elemento con colore proprio: un'immagine o un pulsante rosso.

**Come l'ho verificato.** In Chromium ho bloccato `mrkll.css` e ho ottenuto esattamente quella schermata.

**Limite.** Non ho potuto riprodurre in WebKit/Safari il *momento* in cui il browser dipinge prima che arrivi il CSS: il download di WebKit per Playwright e l'URL della Preview sono bloccati dalla rete di questo ambiente.

**Correzione alla radice.** Il primo frame non dipende più dal foglio esterno.

- Il generatore (`scripts/site/build.js`, `criticalCss()`) inserisce in ogni pagina, prima di `mrkll.css`, un blocco `<style>` di circa 14,6 KB. Contiene font, token colore, base, `.container`, header, menu e dropdown, pulsanti. Lo estrae automaticamente da `mrkll.css`, quindi non può divergere.
- Ho rimosso la vecchia riga inline e incorporato `fonts.css`.
- Verifica con CSS principale **e** JS bloccati: compaiono solo i colori del brand (#050505, #FF1A1A, #B8B8B8, bianco), l'header è stilizzato e il menu resta nascosto.
- Miglioria aggiuntiva: nel menu mobile la voce toccata diventa subito rossa (`.is-going`) mentre la pagina successiva carica. Prima il menu restava fermo e sembrava che il tocco non fosse stato registrato. Se si torna indietro, il menu si chiude senza animazione.

## 2. Prezzi ufficiali (unica fonte: `PRICES` in `scripts/site/build.js`)

| Servizio | Prezzo |
|---|---|
| Recording Starter 2 h / Pro 4 h / Legend 6 h | €120 / €200 / €280 (invariati) |
| Mix beat + vocals | €89 |
| Mix full stems | €119 |
| Mastering | €49 a traccia |
| Mixing + Mastering | €138 (€89 + €49) / €168 (€119 + €49) — somma, nessuno sconto inventato |
| Studio Rental 2 h / 4 h / 6 h / giornata | €85 / €160 / €230 / €290 |

- Le pagine usano il token `{{price …}}`: un prezzo si cambia in un solo punto e la build fallisce su una chiave sconosciuta.
- Ho eliminato tutti i "Quote" e "On confirmation". Un test controlla che su ogni pagina compaiano solo questi importi.
- **Mixing:** tre servizi distinti, ognuno ordinabile.
  - Mixing only.
  - Mixing + Mastering, marcato "Recommended upgrade".
  - Mastering only.
  - Ogni CTA porta al form d'ordine con servizio e opzione già selezionati e lo stesso prezzo.
  - La pagina spiega la differenza tra mixing e mastering e il flusso in 9 passi: file e requisiti tecnici, organizzazione della sessione, editing e preparazione, bilanciamento, EQ, compressione e dinamica, effetti e spazio, revisioni, consegna.
- **Rental:** sezione "Clear prices, no surprises." su Studio Rental e tariffe nella card di Studios. Il riepilogo del form mostra il prezzo fisso della durata scelta, e l'email di richiesta riporta il prezzo mostrato.
- **Recording:** i benefici dei pacchetti sono quelli del sito originale (`6ae66c7`), nulla di aggiunto.

## 3. Orari e calendario

> **Superato dalla Fase 4** (`docs/phase4-report.md`): il filtro pubblico delle 19:00 è stato rimosso; la preferenza resta interna.

- **Chiusura alle 23:00** su Studio Rental: orari, giornata 10:00–23:00, ultimo inizio possibile per ogni durata e campo "Ask for another start time".
- **Sessioni assistite dalle 19:00.** `js/site-config.js` contiene `assistedSessionsFrom: "19:00"`. Il calendario del checkout mostra solo gli orari di inizio dalle 19:00, e i giorni senza orari serali sono indicati come tali.
- **Conseguenza con i dati attuali del database**, che non ho toccato:
  - Starter offre online solo le 20:00.
  - Pro e Legend non hanno orari dopo le 19:00, quindi il calendario lo dice chiaramente e propone "REQUEST A SESSION" (form di richiesta, nessun pagamento).
  - **Legend (6 h) non può stare tra 19:00 e 23:00**: serve una vostra decisione.
- **Rental e sessioni assistite restano separati.** Il rental non è filtrato dalle 19:00 (è senza fonico) e non avvia mai un checkout.
- **Stati del calendario:**
  - Available.
  - Requested: "Requested by you", salvato solo su quel dispositivo e mai mostrato come prenotazione.
  - Unavailable: prima si chiamava "fully booked" e l'ho rinominato perché non vengono mostrate occupazioni inventate.
  - Closed.
  - Un riquadro spiega Requested → Confirmed: è confermato solo dopo la nostra email.
  - Nessun nome, nessuna occupazione finta, nessun blocco ricorrente.
- **Limite onesto.** Lo stato "Confirmed" non può essere mostrato in calendario senza backend: l'API espone solo libero/non libero.

### Proposta separata (NON eseguita — richiede approvazione esplicita)

1. **Dati di configurazione** (migrazione dedicata, solo staging, poi produzione):
   - `opening_hours.closes_at` = 23:00 (lun–sab).
   - Orari di inizio serali, ad esempio Starter 19:00 e 21:00 e Pro 19:00. Va verificato il buffer di 30 minuti tra sessioni: con il buffer, 19:00 e 21:00 Starter potrebbero escludersi a vicenda.
   - Legend: da decidere (inizio 17:00 con presenza garantita, solo su richiesta, oppure ritiro dalla vendita online).
   - SQL indicativo:
     ```sql
     -- NON ESEGUITO. Bozza per discussione.
     update public.opening_hours set closes_at = time '23:00' where weekday between 1 and 6;
     delete from public.package_start_times where package_id in ('starter','pro');
     insert into public.package_start_times (package_id, start_time) values
       ('starter','19:00'), ('starter','21:00'), ('pro','19:00');
     ```
2. **Backend lato server:** oggi l'API di checkout accetta ancora gli orari diurni del database se chiamata direttamente. Il filtro delle 19:00 è solo nell'interfaccia. Il punto 1 risolve anche questo.
3. **Richieste rental e stato "Confirmed":** una tabella `rental_requests` (stati requested/confirmed/declined, minimizzazione GDPR) e un endpoint di sola lettura degli slot confermati permetterebbero di mostrare "Confirmed" a tutti. Proposta da approvare prima di qualsiasi implementazione.

## 4. Records

Pagina ricostruita come proposta di artist development:

- Hero "Focus on the music.".
- Manifesto.
- Nove aree di servizio: identità e direzione; sviluppo creativo e songwriting; ghostwriting "only where it is agreed"; musicisti (chitarra, basso); recording e produzione; mixing e mastering; artwork e identità visiva; distribuzione digitale tramite servizio di distribuzione; release planning.
- Percorso in 6 tappe "From demo to release.".
- Sezione "Serious work, no empty promises." (nessun contratto, distribuzione o successo garantiti).
- Form **Submit your project**:
  - campi: nome, email, telefono, città, genere, tipo di progetto, fase, link demo obbligatorio più uno facoltativo, presentazione;
  - nessun upload di file;
  - usa l'API contatti esistente con tutti i suoi controlli (honeypot, tempo minimo, limite di 5 messaggi per client, validazione);
  - nuovo servizio `records` → oggetto "Records — Artist Submission".

## 5. Clothing

- Sezioni: filosofia del brand, approccio al design (4 principi), materiali ("pubblicati con la collezione", nessuna affermazione non verificata), collezione "Drop 01 · In development — not on sale yet", campagna editoriale.
- Segnaposto numerati IMG-23 … IMG-30, documentati in `images/manifest.json`.
- Nessun prezzo, nessun negozio, nessuna disponibilità o spedizione.

## 6. Contact

- Titolo sobrio "Let's talk.".
- Colonna informativa con le categorie: Studios (con link a prenota / affitta / ordina mix), Records, Live, Clothing e partnership, Press.
- Canali di contatto: email, WhatsApp (nascosto finché non c'è un numero), Instagram, sede.
- Form pulito: nome, email, telefono, argomento, messaggio. L'argomento sceglie il servizio dell'API, e l'email include "Topic: …".
- Stessa API e stessi controlli di sicurezza.
- Focus visibile, layout responsive.

## 7. Modifiche all'API contatti (solo etichette e whitelist)

- `mixmaster` ora ha l'etichetta "Mixing + Mastering" (prima era "Mix & Master").
- Aggiunto il servizio `records` ("Records — Artist Submission").
- Nessun dato salvato: invio solo via Brevo, come prima.

## 8. Test

- **Unit:** 175/175 × 3 fusi orari. Nuovi test:
  - coerenza dei prezzi su tutte le pagine;
  - CSS critico inline;
  - form di Records e Contact;
  - Clothing senza prezzi;
  - manifest IMG-23…31;
  - filtro orari del fonico.
- **E2E sito:** 20/20. Nuovi test:
  - tutte e 5 le CTA di Mixing con servizio, opzione e prezzo coerenti;
  - prezzo del rental, stato Requested dopo l'invio, messaggio "not a booking yet";
  - form Contact a 390 e 1440 px;
  - form Records (link obbligatorio);
  - feedback rosso della voce toccata nel menu mobile.
- **E2E checkout** (database di test locale):
  - il flusso completo resta testato su tutti gli slot dello schema reale, con il filtro disattivato solo nel test;
  - un nuovo test usa la configurazione reale: Starter solo dalle 19:00, Pro e Legend con il messaggio e il link di richiesta.
- I risultati completi della suite sono riportati nel messaggio di consegna.

## 9. Domande aperte

1. **IVA:** i pacchetti Recording dicono "VAT included". Vale anche per Mixing, Mastering e Rental?
2. **Legend (6 h)** non entra nella fascia 19:00–23:00: come procediamo?
3. **Apertura alle 10:00 per il rental:** verificata solo dai dati iniziali del database (`seed.sql`), non da voi. È corretta?
4. **Proposta database e backend** (sezione 3): la approvate, in tutto o in parte?
5. **Foto IMG-23…31** (Clothing e Records) da fornire.

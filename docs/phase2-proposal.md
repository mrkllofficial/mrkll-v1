# MRKLL — Seconda fase: analisi, modifiche e proposte

Base visiva: commit `899c61a` (redesign approvato). In questa fase **non** sono stati toccati
database, Supabase, Stripe, variabili d'ambiente o configurazioni esterne. Nessun deploy in
produzione e nessun merge su `master`. I vecchi CSS e `js/recording.js` sono rimasti al loro posto.

Data delle verifiche: **12 dicembre 2026**.

---

## 1. Motto

Testo ufficiale, invariato: **"Where the frequencies becomes reality"**.

- È definito in un solo punto (`BRAND_LINE` in `scripts/site/build.js`) e generato in tutte le
  pagine: footer, brand line della home, meta description della home e `slogan` nei dati
  strutturati (JSON-LD).
- La vecchia frase "Where Sound Becomes Frequencies" non compare più in nessuna pagina.
- Il motto non viene più trasformato in maiuscolo via CSS: si legge esattamente come è scritto.
- Un test automatico controlla che il motto ci sia su ogni pagina, con le parole esatte.

## 2. Tipografia

Bebas Neue esiste in un solo peso. La maggiore presenza del sito precedente si ottiene con:

- titoli principali più grandi (h1 fino a 168px, display fino a 248px, h2 fino a 108px), con
  interlinea più compatta;
- un tratto sottilissimo (`-webkit-text-stroke` 0,014em) che ispessisce le lettere senza deformarle;
- un'alternanza voluta: i titoli di sezione sono bianchi e la parola chiave è rossa solo in
  sezioni alterne (per esempio in Studios: "Two ways to use the *studio.*" con accento rosso,
  "Everything a release needs." e "Hear the difference." tutti bianchi, poi di nuovo "Three ways
  to *start.*" in rosso). Il rosso resta un accento.

Controllato a 1440, 820 e 390 px: nessuno scorrimento orizzontale e nessun titolo tagliato.

## 3. Navigazione STUDIOS

- Il **testo** STUDIOS apre `studios.html`.
- La **freccia** apre e chiude il menu (Recording, Mixing, Mastering, in quest'ordine).
- Il passaggio del mouse non apre più nulla: così hover, click e touch non entrano in conflitto.
  Il menu si chiude con un secondo click sulla freccia, con un click fuori, con Escape o uscendo
  con Tab.
- Da tastiera: Invio o Spazio sulla freccia, poi le frecce su e giù, Home e End.
- Su smartphone: STUDIOS porta alla pagina e la freccia rotonda apre il sottomenu.
- La pagina attiva è già marcata nell'HTML (`aria-current`), senza attendere JavaScript.

## 4. Lampeggio durante la navigazione: cause reali e correzioni

Riprodotto registrando ogni fotogramma del browser (CDP screencast), su desktop e su mobile con
CPU rallentata 4×.

| # | Causa | Correzione |
|---|---|---|
| 1 | Transizione di pagina (`@view-transition`, 0,25 s): la vecchia e la nuova pagina restavano sovrapposte in dissolvenza | Rimossa. Il cambio pagina è ora diretto. |
| 2 | Menu mobile: al tocco di un link il menu si chiudeva (0,35 s) **prima** del cambio pagina, mostrando per un attimo la pagina vecchia | Il menu resta aperto fino al cambio pagina; si chiude subito solo per i link interni alla stessa pagina. Al ritorno con "indietro" si chiude senza animazione. |
| 3 | `scroll-behavior: smooth` sull'HTML: aprendo `recording.html#packages` la pagina scorreva visibilmente dall'alto | Rimosso. Lo scorrimento morbido resta solo per i link interni alla pagina. |
| 4 | Le animazioni di comparsa nascondevano anche i contenuti già visibili all'arrivo | Animano solo le sezioni sotto la prima schermata (calcolata anche per gli arrivi con `#ancora`); disattivate con "indietro" e "avanti". |
| 5 | Stato attivo del menu aggiunto da JavaScript dopo il primo disegno, con una transizione di colore | Generato direttamente nell'HTML. |
| 6 | Possibile fondo bianco prima del CSS (iOS) e immagine hero decodificata in ritardo | Fondo scuro e `color-scheme: dark` nell'`<head>`; hero con `fetchpriority="high"` e `decoding="sync"`. |
| 7 | Evidenziazione blu al tocco su mobile | Disattivata sui link e sui pulsanti. |

Verifica dopo le correzioni:
- Studios → Studio rental (desktop): 1 solo fotogramma di cambio, nessuna dissolvenza.
- Menu mobile → Live: il menu lascia il posto direttamente alla nuova pagina.
- Studios → `recording.html#packages`: arriva direttamente al punto, senza scorrere. Resta un
  singolo fotogramma (~13 ms) dell'inizio pagina prima del salto all'ancora: è un comportamento
  nativo di Chromium, non legato al codice del sito.

## 5. Studio Rental (affitto senza fonico)

### Cosa c'è ora (solo frontend, nessuna modifica al database)

Nuova pagina `studio-rental.html`, separata dalle sessioni di registrazione:

- **Studios** presenta due servizi distinti, affiancati: *Recording sessions* (con fonico,
  prenotazione e pagamento online) e *Studio rental* (senza fonico, su richiesta confermata da
  MRKLL).
- **Disponibilità reale in sola lettura.** Il calendario legge `GET /api/availability`, quindi
  mostra gli stessi giorni e orari liberi della sala usati dal booking. Durate 2, 4 e 6 ore usano
  gli slot dei pacchetti esistenti (Starter, Pro, Legend). La giornata intera parte all'apertura
  ed è confermata da MRKLL.
- **Richiesta senza pagamento.** Il modulo invia nome, e-mail, telefono facoltativo, numero di
  persone, uso, data, ora e messaggio a `/api/contact` (e-mail allo studio via Brevo, nessun
  salvataggio). Una casella obbligatoria conferma che si tratta di una richiesta.
- **Se la disponibilità non si carica**, compaiono i campi "data preferita" e "ora preferita",
  quindi la richiesta resta sempre possibile.
- **Prezzo.** Mostra "On confirmation" finché non approvi un listino. Il listino si attiva senza
  toccare il codice, in `js/site-config.js` → `rentalRates`, che oggi vale `null`.
- **Verifica dell'identità e contratto** avvengono privatamente dopo la richiesta. Il sito non
  chiede né carica documenti e raccoglie solo i dati necessari a rispondere.
- **Regole, cancellazione, cauzione e responsabilità**: la pagina dice soltanto che tutto è
  definito in un accordo scritto prima della conferma. Nessuna condizione è pubblicata, perché
  non ho trovato condizioni già adottate da verificare.

Limite onesto: la disponibilità mostrata non blocca lo slot. Due richieste per lo stesso orario
sono possibili e le gestisci tu nella conferma. Il booking con fonico resta l'unico che occupa
lo slot nel database.

### Proposta di architettura (da approvare prima di qualsiasi modifica al DB)

1. **Un solo dominio di occupazione della sala.** Gli affitti vanno nella stessa tabella
   `bookings` (o in una tabella comune `room_blocks`) già protetta dal vincolo di esclusione
   `exclude using gist (during with &&)`. Così un affitto e una sessione non possono mai
   sovrapporsi.
2. Colonna `service_kind` (`session` | `rental`) su `packages` e `bookings`, pacchetti di affitto
   con orari di inizio propri (anche la giornata intera).
3. Nuovi stati `requested` → `approved` / `declined`. Facoltativo: un blocco provvisorio con
   scadenza (come i "hold" del checkout) per non ricevere richieste doppie.
4. **Approvazione** da un'azione amministrativa protetta (endpoint con segreto server, o
   inizialmente un link firmato nell'e-mail allo studio).
5. **Notifiche Brevo**: ricevuta della richiesta al cliente, conferma o rifiuto, promemoria.
6. **Pagamento dopo l'approvazione**: Stripe Payment Link o Checkout creato al momento della
   conferma, ed eventuale cauzione come pre-autorizzazione della carta. Il checkout delle
   sessioni resta com'è.
7. **Identità**: verifica offline o con un fornitore dedicato al momento del contratto. Mai
   upload sul sito.

Servono la tua approvazione per lo schema SQL (staging, con il workflow esistente), per i
template Brevo e per i prodotti Stripe.

## 6. Ricerca prezzi — Poblenou e dintorni

**Nota sul metodo.** I siti dei concorrenti (booking.page, simplybook, bridge48.com, notarobot.es,
calmtreemusic.com) **non sono raggiungibili** dalla rete di questa sessione, che li blocca. I dati
vengono dall'indice di un motore di ricerca (estratti delle pagine) e **non** da una lettura
diretta delle pagine. Vanno ricontrollati aprendo i link prima di decidere.

Legenda: **V-idx** = prezzo pubblico letto nell'estratto della pagina ufficiale di prenotazione
(non aperta direttamente) · **S** = estratto di terzi o non confermato · **N/D** = non pubblico.

### Studi in self-service / sale di produzione (comparabili)

| Studio | Zona | Sala | Prezzo | 1 h | 2 h | 4 h | 8 h | Fonte | Stato | Comparabilità |
|---|---|---|---|---|---|---|---|---|---|---|
| BRIDGE 48 | C/ Llull 48, Poblenou | Studio A | 50 €/h | 50 € | 100 €* | 200 €* | 400 €* | booking.page (pagina di prenotazione Bridge 48) | V-idx, estratto di circa 1 anno fa | Alta: stessa zona, sala principale. Dotazione, IVA, cauzione e capienza sono N/D. |
| BRIDGE 48 | idem | Synth Studio | 140 € / 2 h | — | 140 € | — | — | idem | V-idx | Media: sala specializzata. |
| BRIDGE 48 | idem | Production rooms LAB I/II | 15 €/h (10–13), 18 €/h (13–22) | 15–18 € | 30–36 €* | 60–72 €* | — | idem | V-idx | Bassa/media: stanze di produzione, non una sala di registrazione. |
| BRIDGE 48 | idem | Studio Signature, DJ booth | 20–25 €/h; 15–18 €/h | | | | | estratto di ricerca | S | Bassa. |
| Calmtree Studio | Barcellona (zona non confermata) | A / B, senza tecnico | 36 €/h / 18 €/h, minimo 2 h | — | 72 € / 36 € | | | estratto di ricerca | S | Media se si conferma la dotazione. |
| Fixionwave | Santa Coloma de Gramenet | Studio di produzione | 12 €/h + IVA; aiuto tecnico a parte; cancellazione gratuita fino a 24 h | 14,5 € IVA incl. | | | | sito Fixionwave (estratto) | S | Bassa: fuori Barcellona, fascia economica. |
| Farray's Center | Barcellona | Sale con tecnico opzionale | 14–50 €/h | | | | | estratto | S | Bassa/media. |

\* Moltiplicazione lineare: **stima**, non un pacchetto pubblicato.

BRIDGE 48, condizioni ignote: IVA inclusa o no, cauzione, politica di cancellazione, numero
massimo di persone, dotazione della Studio A. Pagamento con Stripe. Orari indicati in modo diverso
dalle fonti (lun–ven 10–22, sab 10–17).

### Non comparabili (solo come contesto)

| Studio | Motivo | Prezzo indicativo |
|---|---|---|
| Not A Robot (C/ Llacuna 11, Poblenou) | Set podcast e video, minimo 3 h su Peerspace | Estudio A da 70 €/h, B da 50 €/h, pacchetti 150 / 380 / 530 € (S) |
| Kuarere (Poblenou) | Studio audiovisivo | 83 €/h, minimo 2 h (S) |
| Koala Studios, Camaleó, Mainpodcast | Tecnico incluso | da 60 €/h; da 50 € / 2 h; 120–180 €/h (S) |
| Medie Peerspace | Spazi di ogni tipo | Poblenou ~104 €/h, Barcellona ~151 €/h (S) |
| Sale prova (Espai Local, The Music Room) | Prove, non registrazione | 7–24 €/h (S) |

### Proposta di listino MRKLL Studio Rental (NON pubblicata)

Posizionamento: leggermente sotto la Studio A di BRIDGE 48, l'unico concorrente davvero
equivalente con un prezzo pubblico.

| Durata | Proposta | €/h effettivo |
|---|---|---|
| 2 h (minimo) | 85 € | 42,5 |
| 4 h | 160 € | 40 |
| 6 h | 230 € | 38 |
| Giornata intera (10–22) | 290 € | ~24 |

IVA inclusa (da confermare con il tuo commercialista). Le condizioni da proporre nel contratto
sono un'ipotesi da validare:
- cauzione di 100 € o pre-autorizzazione della carta;
- cancellazione gratuita fino a 48 h prima, 50 % tra 48 e 24 h, nessun rimborso sotto le 24 h;
- massimo 5 persone.

Per pubblicarlo, dopo la tua approvazione basta compilare `rentalRates` in `js/site-config.js`.

Prima di approvare, conviene confermare la dotazione della Studio A di BRIDGE 48: se è superiore
alla nostra, il prezzo andrebbe abbassato.

## 7. Mix & Master online

### Cosa c'è ora

- **Mixing** è diventata la pagina commerciale "Mix & Master", con tre offerte:
  1. *Mix & Master — beat + vocals* (prezzo su preventivo);
  2. *Mix & Master — full stems* (prezzo su preventivo);
  3. *Mastering standard* a **49 € per traccia** (prezzo minimo autorizzato).
- Per ogni offerta: cosa è incluso, cosa inviare, le revisioni ("indicate nel preventivo") e i
  requisiti dei file. Funziona anche per brani registrati altrove.
- CTA in evidenza su Studios, Recording e Mastering.
- L'ordine apre il modulo di `booking.html` con il servizio e l'opzione già selezionati.
  L'opzione viene aggiunta al messaggio inviato allo studio. Nessun pagamento online.

### Integrazione con il checkout: analisi

Il checkout attuale è legato a uno **slot orario**: crea un blocco nel database, poi una
sessione Stripe da un pacchetto della tabella `packages`, e il webhook conferma la prenotazione.
Un servizio di Mix & Master non occupa la sala, quindi **non deve passare da quel flusso**.

Proposta (da approvare):
- un endpoint separato `/api/order` con una tabella `orders` (servizio, opzione, prezzo, stato);
- Stripe Checkout in modalità pagamento semplice;
- il webhook esistente distingue gli eventi tramite i metadati (`kind: order`);
- consegna dei file tramite un link privato (per esempio WeTransfer o Drive) o uno spazio di
  upload dedicato con scadenza.

In alternativa, il primo passo più rapido sono Stripe Payment Link creati a mano per il
mastering a 49 €, senza modifiche al database.

### Strategia di prezzo proposta (NON pubblicata)

| Offerta | Proposta | Revisioni | Consegna |
|---|---|---|---|
| Mastering standard | **49 €** (autorizzato) | 1 | 3–5 giorni lavorativi |
| Mix & Master — beat + vocals | 119–149 € | 2 | 5–7 giorni |
| Mix & Master — full stems (fino a 24 stem) | 179–229 € | 3 | 7–10 giorni |
| Stem aggiuntivi oltre i 24 / consegna express | a preventivo | | |

Riferimento di mercato (blog e marketplace, **S**): mix 40–200 € a brano, master 30–100 €.

Domanda aperta: i 49 € sono IVA inclusa?

## 8. Modifiche tecniche fuori dal frontend

- `api/contact.js`: aggiunti due servizi alla lista ammessa, `rental` ("Studio Rental") e
  `mixmaster` ("Mix & Master"). È una modifica solo additiva, con un test. Nessuna nuova
  variabile d'ambiente.
- `js/site-config.js`: nuova chiave `rentalRates: null`.
- `images/manifest.json`: nuovo slot IMG-22 (hero di Studio rental, provvisorio, usa la foto
  dello studio).

## 9. Test

- Unit test: 171/171, in tre fusi orari (Europe/Madrid di default, America/Los_Angeles,
  Pacific/Kiritimati).
- Test SQL (PostgreSQL locale, nessun accesso a staging o produzione): tutti superati.
- Integrazione API: 35/35.
- E2E browser (sito e checkout): 47/47.
- Concorrenza (20 richieste simultanee sullo stesso slot: una sola ottiene lo slot) e migration
  runner: superati.
- Nuovi test:
  - motto esatto su ogni pagina;
  - nessun upload e nessun prezzo non approvato su Studio rental;
  - flusso di affitto con disponibilità reale e senza disponibilità;
  - ordine Mix & Master con l'opzione inviata;
  - menu STUDIOS con freccia e testo separati e hover che non apre;
  - servizi `rental` e `mixmaster` nell'API contatti.

## 10. Domande aperte

1. Listino affitto (sezione 6) e condizioni: approvazione o correzioni.
2. Prezzi Mix & Master (sezione 7) e IVA sui 49 €.
3. Dotazione dello studio da mostrare nella pagina di affitto (microfoni, monitor, interfaccia,
   capienza).
4. Regole d'uso, cancellazione e cauzione effettivamente adottate, da pubblicare.
5. Foto definitiva per IMG-22 (hero di Studio rental).
6. Accesso alla rete per i siti dei concorrenti, se vuoi una verifica diretta delle pagine.

# MRKLL — Fase 4: rifinitura finale

Baseline: `1320cb8`. Branch: `claude/elegant-hawking-oukftc`.
Nessun merge su `master`, nessun deploy in Production. Non sono stati modificati Stripe, Supabase, schemi o dati del database, variabili d'ambiente né il comportamento dei pagamenti.
Prezzi, motto, pagine e design restano quelli approvati.

## A. Disponibilità pubblica delle sessioni

- **Rimossi tutti i riferimenti pubblici alle 19:00**: Recording, Studios e la nota del checkout.
- **Rimosso il filtro lato browser.** Il calendario del checkout mostra di nuovo tutti gli orari reali del database per Starter, Pro e Legend. Sono stati eliminati il messaggio "Sessions with the engineer start from 19:00…" e l'impostazione `assistedSessionsFrom`.
- **Richieste per ogni pacchetto**, con conferma manuale:
  - il form di richiesta ha il servizio "Recording session" con le opzioni Starter · 2 h · €120, Pro · 4 h · €200, Legend · 6 h · €280 e Custom session;
  - data e ora sono libere, quindi nessuna richiesta lunga viene rifiutata in automatico;
  - dal checkout il link "Send a request" apre il form con il pacchetto scelto già selezionato;
  - se un mese non ha date disponibili, il calendario propone "REQUEST A SESSION" invece di un vicolo cieco;
  - Recording ha il link "Request a session".
- **Nessuna conferma finta.** Il testo dice ovunque che una richiesta non è una prenotazione finché non la confermate. Il messaggio di invio dice "request has been sent", mai "confirmed".

## B. Calendario e disponibilità reale della sala

- Nessuna prenotazione, nome, occupazione o blocco ricorrente inventato. Il pubblico vede solo Available / Unavailable / Closed.
- **Una sola sala.** Studio Rental e Recording leggono la stessa API (`/api/availability`) e gli stessi dati. Il database **esistente** permette già di registrare gli impegni reali senza modificare lo schema:
  - **rental confermato** → prenotazione manuale (`bookings`, `source = 'admin'`, `status = 'confirmed'`). Il vincolo `bookings_no_overlap` impedisce qualsiasi sovrapposizione con le sessioni di Recording;
  - **manutenzione, uso privato, blocchi operativi** → `blackout_periods`. Nel calendario appaiono come non disponibili, mai come prenotazioni di clienti.
- Guida operativa con i modelli SQL, **non eseguiti**: `docs/studio-operations.md`.
- Nuovo test di integrazione su database di test locale. Un rental confermato e un blocco di manutenzione:
  - rendono non disponibili gli orari sovrapposti di **tutti** i pacchetti;
  - impediscono il checkout sopra di loro;
  - la risposta pubblica non contiene nomi, motivi o tipo di impegno.

## C. CTA in alto a destra, contestuale

| Pagina | Etichetta | Destinazione |
|---|---|---|
| Home | BOOK A SESSION (versione più discreta) | recording.html#packages |
| Studios | EXPLORE STUDIOS | studios.html#ways |
| Recording | BOOK A SESSION | recording.html#packages |
| Mixing | ORDER YOUR MIX | mixing.html#order |
| Mastering | ORDER MASTERING | form d'ordine, mastering preselezionato |
| Records | SUBMIT YOUR PROJECT | records.html#submit |
| Clothing | EXPLORE COLLECTION | clothing.html#collection |
| Studio Rental (aggiunta mia, coerente con le altre) | REQUEST THE ROOM | calendario del rental |
| Live, Contact e altre | BOOK A SESSION | recording.html#packages |

- **Stile:** contorno sottile e sfondo trasparente (non più il pulsante rosso pieno). Al passaggio del mouse compaiono un bordo e una tinta rossa leggeri; il focus da tastiera è un anello rosso visibile.
- **Responsive:**
  - tablet (600–1023 px): versione compatta accanto al pulsante del menu;
  - telefono: la CTA è dentro il menu, con la stessa etichetta della pagina, e la barra in alto resta libera.

## Test

- **Unit:** 176/176, ripetuti in 3 fusi orari.
- **Database:** tutti i test SQL (booking, festivi, webhook).
- **Integrazione API su database reale:** 36/36, incluso il nuovo test sulla sala condivisa.
- **Browser (sito e checkout):** 52/52. Nuovi test:
  - ogni pacchetto mostra tutti i suoi orari reali e apre la richiesta con il pacchetto preselezionato;
  - una richiesta Legend con orario diurno viene inviata senza essere rifiutata e senza dire "confirmed";
  - CTA contestuale: etichetta, destinazione e ancora per 10 pagine, stessa CTA nel menu mobile, focus da tastiera, comportamento su tablet e telefono.
- **Concorrenza** (20 hold paralleli, pacchetti sovrapposti) e **runner delle migrazioni**: superati.
- **Controllo link:** 0 link o ancore interne rotte in tutte le pagine.
- **Layout:** nessuno scroll orizzontale a 390, 820 e 1440 px su 14 pagine.

## Limiti che restano

1. **Il checkout online conferma automaticamente dopo il pagamento.** Questo comportamento non è stato toccato (vincolo sui pagamenti). Con il filtro rimosso, gli orari diurni del database (10:00–17:30) sono di nuovo prenotabili e pagabili online. Per far valere online la preferenza 19:00–23:00 ci sono due strade, entrambe da approvare:
   - cambiare gli orari di inizio dei pacchetti nel database con una migrazione;
   - passare a un flusso "richiesta → vostra approvazione → pagamento". Richiede un nuovo backend e una modifica a Stripe: proposta separata.
2. **Orari:** Studio Rental mostra 10:00–23:00, mentre il database chiude alle 22:00, quindi l'ultimo inizio online è più presto. Va allineato con la migrazione della Fase 3 (sezione 3).
3. **Le richieste (rental e recording) non bloccano la sala** finché non le registrate come descritto in `docs/studio-operations.md`. Se due persone chiedono lo stesso orario, decidete voi.
4. **Non ho potuto aprire la Preview** da questo ambiente (rete bloccata): serve una verifica manuale, soprattutto su Safari/iPhone per il menu.
5. Restano aperte le domande della Fase 3: IVA su Mixing/Mastering/Rental, foto IMG-23…31.

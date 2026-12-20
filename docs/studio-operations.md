# Disponibilità della sala: come registrare rental confermati e blocchi interni

Studio Rental e Recording Sessions usano **la stessa sala**. Leggono quindi la stessa disponibilità:

- il calendario del checkout e quello dello Studio Rental chiamano entrambi `GET /api/availability`;
- la funzione `get_availability` considera ogni prenotazione attiva (`bookings`) e ogni periodo bloccato (`blackout_periods`);
- un vincolo del database (`bookings_no_overlap`) impedisce che due prenotazioni attive si sovrappongano, buffer compreso;
- la creazione di un hold dal sito rifiuta anche gli orari che toccano un periodo bloccato.

Il pubblico vede solo **Available / Unavailable / Closed**. Non vede mai nomi, motivi o il tipo di impegno.

> **Novità Phase 5.1 — Agenda tecnici.** Dopo l'approvazione e l'esecuzione della migrazione 5
> (`20261214000000_agenda.sql`), rental confermati, uso interno, manutenzioni e chiusure si gestiscono
> dalla pagina privata `studio-admin.html` (vedi «Agenda tecnici» in fondo), senza SQL. Le query qui
> sotto restano valide come procedura di emergenza.

> Queste istruzioni sono modelli da usare voi, nel SQL Editor di Supabase. Nessuna query di questo documento è stata eseguita.
> Provatele prima sullo staging.
> Gli orari si scrivono in ora di Barcellona, con la conversione `at time zone 'Europe/Madrid'` come negli esempi.

## 1. Rental confermato (dopo la vostra email di conferma)

Una richiesta di rental **non blocca nulla** finché non la confermate. Quando la confermate, registratela come prenotazione manuale. Da quel momento nessuna sessione di Recording può essere prenotata sopra.

Usate il pacchetto con la stessa durata: 2 h → `starter`, 4 h → `pro`, 6 h → `legend`. Il **Full day dura 8 ore** e non ha un pacchetto di 8 ore: registratelo come voce dell'Agenda tecnici (durata libera) oppure con `legend` (6 h) più una seconda prenotazione di 2 h subito dopo, così l'intera fascia resta occupata.

Prezzi rental attuali (IVA inclusa, fonte unica `api/_lib/catalog.js`): 2 h €39.89 · 4 h €74.89 · 6 h €109.89 · Full day (8 h) €149.89.

```sql
-- Esempio: rental di 4 ore, il 10 marzo 2027 dalle 12:30. Prezzo rental €74.89 (IVA inclusa).
insert into public.bookings (package_id, starts_at, status, source, customer_name, price_cents)
values ('pro', (date '2027-03-10' + time '12:30') at time zone 'Europe/Madrid',
        'confirmed', 'admin', 'Rental — nome cliente', 7489);
```

- Fine e buffer di 30 minuti vengono calcolati automaticamente.
- `customer_name` resta interno e non viene mai mostrato dal sito.
- Se l'orario si sovrappone a un'altra prenotazione, il database rifiuta l'inserimento con `bookings_no_overlap`: è la garanzia contro i doppi impegni.
- Per **annullare** un rental confermato:
  ```sql
  update public.bookings set status = 'cancelled' where id = '…';
  ```

## 2. Rental di una giornata intera, manutenzione, uso privato, blocchi operativi

Usate un periodo bloccato. Nel calendario pubblico appare come "Unavailable" (blocco parziale) o "Closed" (giornata intera). Non appare mai come prenotazione di un cliente.

```sql
-- Esempio: manutenzione il 12 marzo 2027 dalle 15:00 alle 19:00.
insert into public.blackout_periods (period, reason)
values (tstzrange((date '2027-03-12' + time '15:00') at time zone 'Europe/Madrid',
                  (date '2027-03-12' + time '19:00') at time zone 'Europe/Madrid'),
        'Manutenzione');
```

- `reason` è solo per voi. Non scriveteci dati personali dei clienti.
- Rimuovere un blocco: `delete from public.blackout_periods where id = '…';`

## 3. Regole

- Registrate **solo impegni reali**: rental confermati, sessioni private, manutenzione, chiusure.
- Niente blocchi ricorrenti senza un calendario operativo verificato.
- Niente prenotazioni o clienti finti per far sembrare lo studio più occupato.
- La preferenza interna per le sessioni assistite (sera, 19:00–23:00) **non è un limite pubblico**. Per applicarla online si cambiano gli orari di inizio dei pacchetti con una migrazione approvata (vedi `docs/phase3-report.md`, sezione 3). Le richieste per altri orari arrivano comunque dal form e le confermate voi.

## Verifica automatica

Il test `tests/integration/checkout.test.js`, caso "one room…", controlla su un database di test che:

- un rental confermato e un blocco di manutenzione rendano non disponibili gli orari sovrapposti di **tutti** i pacchetti;
- il checkout non possa sovrapporsi a loro;
- la risposta pubblica non contenga nomi, motivi o tipo di impegno.

## Agenda tecnici (`studio-admin.html`, Phase 5.1)

Pagina privata (noindex, non collegata dal sito). Ogni richiesta è verificata sul server
(`/api/admin/session`, `/api/admin/agenda`); la pagina non contiene dati propri.

**Attivazione (solo Preview, a cura di Carlo):**

1. In locale: `node scripts/admin-password.js --out-dir ~/mrkll-admin-secrets` → chiede la password due volte
   (senza mostrarla) e scrive, fuori dal repository e senza stamparli, i file `ADMIN_PASSWORD_HASH` (hash scrypt,
   non la password) e `ADMIN_SESSION_SECRET` (casuale). Procedura completa: `docs/admin-and-inquiries.md` §3.
2. Vercel → Settings → Environment Variables → ambiente **Preview**, tipo **Sensitive**: `ADMIN_USERNAME`
   (`admin`) e i due valori. Non incollarli mai in chat, commit o ticket. Poi cancellare la cartella.
3. Redeploy della Preview. Senza le tre variabili l'area staff risponde «not enabled» (503).
4. La migrazione 5 deve essere stata approvata ed eseguita sullo staging con il workflow protetto
   (dopo la migrazione 4).

**Uso:**

- Accesso con username (`admin`, finisce nel registro modifiche) + password. Sessione di 8 ore in un cookie
  `__Host-` HttpOnly/Secure/SameSite=Strict, token CSRF per ogni modifica. Cambiare password o segreto chiude
  tutte le sessioni.
- **Add entry** → tipo (Studio rental / Internal use / Maintenance / Closure), inizio, fine, nome o motivo,
  contatti e importo (solo rental) → **Review** → riepilogo → **Confirm**. Nulla viene salvato prima della conferma.
- Sovrapposizioni rifiutate dal database sotto lock, con messaggio che dice cosa occupa la sala
  (es. «Overlaps recording session MRK-… (10:00 – 14:30, cleaning buffer included)»). Nessuna sovrascrittura.
- Rental e uso interno bloccano la sala fino a 30 minuti dopo la fine (buffer di pulizia), come le sessioni online.
- Le sessioni pagate online e i pagamenti in corso sono visibili ma **non modificabili** qui (rimborsi da Stripe).
  Le festività (`Festiu …`) sono di sola lettura.
- **Cancel / Remove** → conferma → la fascia torna prenotabile online. Le voci annullate restano nel database
  (stato `cancelled`) e ogni creazione/modifica/annullamento resta in `admin_audit_log` (chi, quando, cosa;
  senza e-mail, telefono o note del cliente).
- Il calendario pubblico riceve solo «unavailable» e un livello di occupazione aggregato: mai nomi, motivi o note.

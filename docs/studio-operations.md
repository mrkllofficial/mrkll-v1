# Disponibilità della sala: come registrare rental confermati e blocchi interni

Studio Rental e Recording Sessions usano **la stessa sala**. Leggono quindi la stessa disponibilità:

- il calendario del checkout e quello dello Studio Rental chiamano entrambi `GET /api/availability`;
- la funzione `get_availability` considera ogni prenotazione attiva (`bookings`) e ogni periodo bloccato (`blackout_periods`);
- un vincolo del database (`bookings_no_overlap`) impedisce che due prenotazioni attive si sovrappongano, buffer compreso;
- la creazione di un hold dal sito rifiuta anche gli orari che toccano un periodo bloccato.

Il pubblico vede solo **Available / Unavailable / Closed**. Non vede mai nomi, motivi o il tipo di impegno.

> Queste istruzioni sono modelli da usare voi, nel SQL Editor di Supabase. Nessuna query di questo documento è stata eseguita.
> Provatele prima sullo staging.
> Gli orari si scrivono in ora di Barcellona, con la conversione `at time zone 'Europe/Madrid'` come negli esempi.

## 1. Rental confermato (dopo la vostra email di conferma)

Una richiesta di rental **non blocca nulla** finché non la confermate. Quando la confermate, registratela come prenotazione manuale. Da quel momento nessuna sessione di Recording può essere prenotata sopra.

Usate il pacchetto con la stessa durata: 2 h → `starter`, 4 h → `pro`, 6 h → `legend`.

```sql
-- Esempio: rental di 4 ore, il 10 marzo 2027 dalle 12:30. Prezzo rental €160.
insert into public.bookings (package_id, starts_at, status, source, customer_name, price_cents)
values ('pro', (date '2027-03-10' + time '12:30') at time zone 'Europe/Madrid',
        'confirmed', 'admin', 'Rental — nome cliente', 16000);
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

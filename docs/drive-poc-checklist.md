# Fase 5.2 — Google Drive PoC: checklist per Carlo

Questa checklist va seguita **prima** del test reale da ~2 GB. Il codice
della PoC è pronto e testato solo contro un Google **simulato**: finché il
test reale non passa, **nessuno può dire che l'integrazione con Google Drive
funziona**, e le fasi 5.3–5.5 restano ferme.

Regole che valgono per tutta la procedura:

- **Niente fatturazione.** Non attivare mai il billing su Google Cloud, non
  scegliere piani a pagamento, non comprare Google Workspace, Google One o
  servizi esterni. La Drive API in "Standard tier" è gratuita e non richiede
  il billing. Se Google, in qualunque punto, chiede una carta di credito:
  **fermati** e avvisami.
- **Niente segreti in chat.** Client secret, refresh token e password non
  vanno mai incollati in una chat, un commit, un ticket o un'email. Vanno solo
  nelle variabili d'ambiente di Vercel (Preview, "Sensitive").
- **Solo Preview.** Nessuna variabile in Production.
- **Solo file di prova.** Mai file di clienti durante la PoC.

---

## A. Account Google

1. Usa (o crea) l'account Google **dedicato a MRKLL** che deve possedere i
   file caricati dai clienti. È l'account a cui andrà la proprietà dei file.
2. Controlla lo spazio libero: un account gratuito ha 15 GB condivisi tra
   Gmail, Drive e Foto. Per il test servono ~2 GB liberi (il file di prova
   si può cancellare subito dopo).

## B. Progetto Google Cloud (senza billing)

1. Vai su **console.cloud.google.com** con l'account MRKLL.
2. Crea un progetto, ad es. `mrkll-uploads`. Se compare un invito ad
   attivare la prova gratuita / fatturazione: **ignora / chiudi**.
3. **API e servizi → Libreria** → cerca **Google Drive API** → **Abilita**.
4. Verifica in **Fatturazione** che il progetto risulti *senza account di
   fatturazione collegato*.

## C. Schermata di consenso OAuth

1. **API e servizi → Schermata consenso OAuth** (oppure "Google Auth
   Platform → Branding / Audience / Data access").
2. Tipo utente: **Esterno**.
3. Nome app: `MRKLL Studios`; email di assistenza e contatto: quelle MRKLL.
4. Ambiti (Data access): aggiungi **solo**
   `https://www.googleapis.com/auth/drive.file`
   (è un ambito *non sensibile*: l'app vede soltanto i file e la cartella che
   crea lei, mai il resto del Drive).
5. **Pubblica l'app ("In produzione")** nella sezione Audience / Stato
   pubblicazione. È importante: in modalità "Test" i refresh token
   **scadono dopo 7 giorni**. Con il solo ambito `drive.file` Google non
   richiede la verifica dell'app.

## D. Client OAuth

1. **API e servizi → Credenziali → Crea credenziali → ID client OAuth**.
2. Tipo di applicazione: **App desktop**. Nome: `MRKLL Drive (local setup)`.
3. Google mostra **Client ID** e **Client secret**. Tienili aperti in quella
   finestra o scarica il JSON sul tuo computer. Non incollarli da nessuna
   parte tranne che nei punti E ed F.

## E. Autorizzazione una tantum (sul tuo computer)

Serve Node.js 18 o superiore e una copia del repository sul branch
`claude/elegant-hawking-oukftc`.

```bash
node scripts/google-auth.js
```

Lo script chiede Client ID e Client secret (il secret non viene mostrato
mentre lo scrivi), apre il browser sulla pagina di consenso Google, riceve la
risposta su `127.0.0.1` (PKCE), crea nel Drive la cartella
**"MRKLL Client Uploads — TEST"** e stampa **solo nel tuo terminale**:

- l'account Google autorizzato (controlla che sia quello MRKLL);
- `GOOGLE_DRIVE_REFRESH_TOKEN`;
- `GOOGLE_DRIVE_FOLDER_ID`.

Se il browser avvisa "Google non ha verificato questa app": è previsto per
un'app appena pubblicata con ambito non sensibile → **Avanzate → Vai a MRKLL
Studios**. Lo script non salva nulla su disco.

## F. Variabili su Vercel (solo Preview, tutte "Sensitive")

Progetto `mrkll-v1` → **Settings → Environment Variables** → ambiente
**Preview** (eventualmente limitato al branch `claude/elegant-hawking-oukftc`):

| Variabile | Valore |
|---|---|
| `GOOGLE_OAUTH_CLIENT_ID` | Client ID del punto D |
| `GOOGLE_OAUTH_CLIENT_SECRET` | Client secret del punto D |
| `GOOGLE_DRIVE_REFRESH_TOKEN` | stampato dallo script (punto E) |
| `GOOGLE_DRIVE_FOLDER_ID` | stampato dallo script (punto E) |
| `DRIVE_POC_ENABLED` | `1` |
| `ADMIN_USERNAME` | `admin` (se non già impostata) |
| `ADMIN_PASSWORD_HASH` | da `node scripts/admin-password.js --out-dir …` (se non già impostata) |
| `ADMIN_SESSION_SECRET` | da `node scripts/admin-password.js --out-dir …` (se non già impostata) |

Poi **Redeploy** dell'ultima Preview del branch (le variabili valgono solo per
i deploy successivi).

## G. Test reale (~2 GB)

1. Crea sul tuo computer un file di prova di dati casuali (non un file
   cliente):
   - macOS / Linux: `head -c 2147483648 /dev/urandom > mrkll-poc-2GB.bin`
   - Windows (PowerShell, 32 blocchi da 64 MiB):
     `$r = New-Object Random; $b = New-Object byte[] 67108864; $f = [IO.File]::Create("$PWD\mrkll-poc-2GB.bin"); 1..32 | % { $r.NextBytes($b); $f.Write($b, 0, $b.Length) }; $f.Close()`
2. Apri la Preview → `/studio-admin.html` → accedi.
3. Apri `/studio-upload-test.html`, scegli il file, lascia spuntata
   l'interruzione automatica, premi **Start test**.
4. A circa il 40 % la pagina interrompe l'upload di proposito e lo riprende
   dopo 5 secondi. Facoltativo ma utile: durante l'upload spegni il Wi-Fi per
   ~20 secondi e riaccendilo, poi premi **Resume** se serve.
5. Alla fine la pagina mostra i controlli. **Mandami uno screenshot della
   sezione controlli e del log** (non contengono segreti né l'URL di sessione).

### Cosa dimostra ciascun controllo

| Controllo nella pagina | Requisito della PoC |
|---|---|
| "Session created by the server… the browser holds no Google token" | Il server crea la sessione in modo sicuro; il browser non riceve credenziali |
| Upload che avanza oltre il primo chunk | Google accetta richieste **CORS** dal browser verso l'URL di sessione |
| "Range header readable in the browser: yes/no" | Se *no*, la ripresa usa il server per chiedere l'offset (funziona comunque) |
| "Deliberate interruption at N bytes" + "Resumed: Google confirms N bytes… continuing from byte N" | Interruzione volontaria e **ripresa dall'offset corretto** |
| Size OK / MD5 OK | Dimensione e **MD5** calcolato nel browser = quelli che Google riporta |
| Owned by the MRKLL account: yes | Il file appartiene all'account MRKLL |
| In the test folder: yes | Il file è nella cartella di test |
| Tempo totale nel log | Indicazione realistica per i clienti |

6. Dopo lo screenshot, puoi cancellare il file di prova dal Drive (e svuotare
   il cestino) per liberare spazio.

## H. Se qualcosa non funziona

Non sostituisco nulla in silenzio: mi fermo e ti propongo un'alternativa.
I casi più probabili:

- **CORS rifiutato** (l'upload si blocca subito con un errore di rete): il
  browser non può parlare direttamente con Google. Alternative da valutare
  insieme: (a) upload tramite le funzioni Vercel in blocchi ≤ 4 MiB (limite
  Vercel 4,5 MB per richiesta; più lento e consuma tempo di esecuzione
  Vercel); (b) un servizio di storage dedicato — da discutere perché può
  avere costi.
- **`invalid_grant`**: refresh token revocato o scaduto (app rimasta in
  "Test", o password dell'account cambiata) → ripeti C.5 ed E.
- **`storageQuotaExceeded`**: spazio Drive insufficiente → libera spazio
  (non comprare spazio senza decidere insieme).
- **`DRIVE_NOT_CONFIGURED`**: manca una variabile al punto F o il redeploy.
- **404 sulla pagina API**: `DRIVE_POC_ENABLED` non è `1` su quella Preview.

## Dopo il test

Le fasi 5.3–5.5 (ordini, webhook Stripe per gli ordini, portale di upload con
link privato, gestione ordini nel pannello staff) sono ora implementate e
testate **solo con Google e Stripe simulati**. Il test reale del portale
definitivo è descritto in `docs/release-candidate-checklist.md`, punto 6.C:
usa le stesse variabili Google del punto F, più `ORDER_LINK_SECRET` e la
migrazione 6. La pagina di test `studio-upload-test.html` resta disattivata
ovunque `DRIVE_POC_ENABLED` non sia `1`.

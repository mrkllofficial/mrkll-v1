# MRKLL — Rifiniture del sito (senza redesign)

Obiettivo: lo stesso sito MRKLL, più rifinito. Palette, tipografia, layout, header, hero, footer,
card, pulsanti, immagini e animazioni sono **invariati**. Tutte le correzioni CSS sono in un solo
file, `css/refinements.css`, caricato per ultimo: rimuovendolo si torna al comportamento precedente.

## Correzioni di elementi rotti

| Problema (sito originale) | Correzione |
|---|---|
| Su telefono **nessuna navigazione**: il pulsante ☰ era nascosto da una regola `.hamburger{display:none}` posta dopo il blocco mobile | Il pulsante compare sotto i 900 px, come voleva il CSS originale |
| Il menu mobile non si poteva chiudere (solo scegliendo un link) | Pulsante × nello stesso rosso, tasto Esc, focus gestito |
| ☰ era un `<div>` (non raggiungibile da tastiera) | `<button>` con stesso aspetto, `aria-expanded` |
| Studios: pagina **larga il doppio** su ogni schermo (menu e WhatsApp dentro una sezione aperta e trasformata) | Sezioni chiuse prima del menu; spaziature invariate |
| Overflow orizzontale su Recording, Booking, Mixing, Mastering, Studios (mobile/tablet) | Griglie che collassano in una colonna (vedi sotto) |
| Recording: colonne 55% + 45% + 120 px di gap (più larghe del contenitore) | Stesse proporzioni, dentro il contenitore |
| Recording: pacchetti 3 × 360 px fissi (tagliati sotto i 1200 px) | Stesse card, vanno a capo su tablet/telefono |
| Studios: "How it works" in 4 colonne anche su telefono (regola successiva vinceva) | 1 colonna ≤ 900 px come previsto |
| Immagine Records rotta (`records-desktop.JPG` vs `.jpg`, Vercel distingue maiuscole) e `creative-direction-mobile.jpG` | Copie ottimizzate con nomi minuscoli |
| Ancore rotte: `#contact-info` (Mixing, Mastering, Checkout), `#contact` e `#services` (Recording) | CONTACT → `contact.html`; "Discuss your project" → `booking.html`; "Start your project" → `#packages` |
| WhatsApp → `wa.me/XXXXXXXXXXX` (link rotto) | Nascosto finché il numero non è in `js/site-config.js` |
| Form "REQUEST BOOKING" senza azione (non inviava nulla) | Invia a `/api/contact` (email allo studio), stessi campi e stile, messaggi di stato |
| Audio lab: pulsante ↺ lanciava un errore JS; durata "Infinity:NaN" | Corretti |
| `booking-success.html` diceva sempre "YOU'RE CONFIRMED" | Mostra lo stato reale dal server (stesso layout) |
| Mastering: passi copiati da Mixing ("Upload your stems", "MRKLL mixes your track") | Testo corretto per il mastering |
| Titoli delle schede: Booking/Mixing/Mastering si chiamavano "MRKLL Contact" | Titoli corretti |
| Menu STUDIOS senza accesso diretto ai servizi | Tendina MIXING / RECORDING / MASTERING (mouse, click, tastiera, touch); nel menu mobile un "+" accanto a STUDIOS apre le tre voci. STUDIOS continua ad aprire `studios.html`. Unica aggiunta visibile nell'header: una piccola freccia (10 px) accanto a STUDIOS |
| Studios → Services: le card Recording/Mixing/Mastering non erano cliccabili | L'intera card è un link alla pagina del servizio; stesso hover già esistente, anche da tastiera. Content Creation resta com'è (non ha una pagina) |
| Mastering: "ORDER MASTERING" puntava a `#` | Porta al modulo di richiesta `booking.html?service=mastering`, con il servizio già selezionato (aggiunte le voci Mixing e Mastering, già accettate dall'API) |
| Checkout: con l'API in errore il calendario restava vuoto con il messaggio generico "Booking is temporarily unavailable" | Stati distinti nel calendario: caricamento, mese senza date, errore temporaneo (TRY AGAIN), connessione assente, servizio non configurato (CONTACT US). Senza dati reali la griglia è nascosta e il riepilogo non mostra prezzi |

## Prestazioni e SEO

- Foto: 110 MB → 7,2 MB (JPEG) / meno in WebP; stessa inquadratura, lato lungo ≤ 2000 px
  (≤ 1080 px per le versioni mobile). Originali intatti in `images/`, esclusi dal deploy.
- `loading="lazy"` sotto la piega, `fetchpriority="high"` sull'immagine hero, `preload="metadata"`
  per l'audio (prima i 4 MP3 potevano essere scaricati subito).
- Font Bebas Neue e Inter self-hosted (stessi file di Google Fonts, solo latin/latin-ext):
  nessuna richiesta a Google (privacy UE), meno latenza.
- Rimossi `lucide@latest` (versione non fissata) e `wavesurfer.js` (non usato) da unpkg: le 4 icone
  sono SVG inline identici.
- Title, meta description, canonical, Open Graph/Twitter, JSON-LD Organization, `robots.txt`,
  `sitemap.xml`, pagina `404.html` nello stile del sito, `noindex` su checkout e conferma.
- Header di sicurezza in `vercel.json` (CSP stretta: solo risorse del sito, HSTS, X-Frame-Options,
  nosniff, Referrer-Policy, Permissions-Policy).

## Accessibilità

Focus da tastiera visibile in rosso, menu chiudibile e non raggiungibile quando chiuso, etichette
per i campi del form (invisibili), `aria-invalid` sui campi da correggere, stato del form e della
prenotazione annunciati ai lettori di schermo, `prefers-reduced-motion` rispettato, alt testuali
corretti, email del footer cliccabile.

## Da approvare (non fatto)

- Foto hero di Mixing e Mastering (oggi la foto di Contact; esistono `mixing.jpg`/`mastering.jpg`).
- La hero di Recording usa la foto di Studios (esiste `recording.jpg`).
- `js/recording.js` è una copia non usata di `js/audio-lab.js` (non cancellato).

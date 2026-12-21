# DRAFT — Privacy notice (WhatsApp forms, e-mail Project Request) — NOT PUBLISHED

Status: **draft for MRKLL's approval.** Nothing here is live. The published
notice is still `scripts/site/pages/privacy.html` (version 2026-12-20). After
approval, this text replaces the body of `privacy.html` and `PRIVACY_VERSION`
in `api/_lib/inquiry.js` gets the new date. `docs/` is not deployed
(`.vercelignore`).

Why a new version (21 December 2026, WhatsApp-only correction):
- Recording, Studio Rental, Mixing & Mastering, Contact (with MRKLL LIVE and
  venue enquiries) and Records (artists, producers, beatmakers) are now sent
  **by the customer on WhatsApp**. The website only writes the message out
  and opens WhatsApp; nothing from these forms reaches our server, no e-mail
  is sent and nothing is stored.
- Only the **Project Request** form (`booking.html`) is sent to our server
  and **e-mailed** to the studio inbox through Brevo, with a confirmation to
  the customer.
- The published notice still describes database storage of Contact and
  Records inquiries, a stored consent record and an IP-derived value kept
  with each inquiry. None of this happens any more for those forms, so the
  published text is **inaccurate until this draft (or MRKLL's own version)
  replaces it**.
- The consent labels of the Contact and Records forms were corrected in this
  change (they no longer say that MRKLL "stores" the details): "I have read
  the privacy notice and agree to send these details to MRKLL on WhatsApp so
  that MRKLL can review and answer my submission / inquiry."

To be completed by MRKLL before publishing (not invented here):
- legal name and tax number (NIF/CIF) of the business, and postal address;
- how long the studio keeps WhatsApp conversations and Project Request
  e-mails (the draft keeps the 24 months of the current notice: please
  confirm or change it);
- the mailbox provider of the studio inbox (e.g. the e-mail host of
  mrkll.com), to be named under "Who can see it";
- whether WhatsApp Business is used on a phone owned by the business, and by
  whom (to describe who reads WhatsApp messages).

---

## Privacy notice

Last updated: [date of approval]

### Who is responsible

MRKLL, Barcelona, Spain — [legal name, NIF/CIF, address to be added by
MRKLL]. For anything about your personal data, write to contact@mrkll.com.

### What we collect, and how it reaches us

- **Forms sent on WhatsApp — Recording sessions, Studio Rental, Mixing &
  Mastering, Contact (including MRKLL LIVE and venue enquiries) and
  Records.** When you press "Continue on WhatsApp", the website writes your
  request out (for example your name, e-mail address, phone number, the
  service, date, time and options, your links, description and notes) and
  opens WhatsApp with that message. **Nothing is sent until you press Send
  in WhatsApp**, and the website itself does not send, save or keep any of
  it. When you send it, the message reaches MRKLL's WhatsApp Business
  account (+34 644 136 936) and is handled by WhatsApp under its own terms.
- **Project Request form.** Your name, e-mail address, phone number (if you
  add it), the service and options you choose, and your notes are sent to
  our server and **e-mailed** to the studio inbox; you receive one
  confirmation e-mail with a summary. On our website we keep only the
  service, the date and time, the price and a reference (MRK-R-…) — never
  your name, e-mail, phone or notes — plus:
  - a short technical record of each e-mail sent, to avoid sending the same
    request twice: a one-way code computed from the request and whether the
    e-mail was delivered. It contains no name, address or message, and
    cannot be turned back into them;
  - to limit abuse, a one-way code derived from your internet address,
    stored with the request and **deleted after 2 days**. Your internet
    address itself is not stored.
- **Clothing reservations.** The "Reserve via WhatsApp" links open WhatsApp
  with a written reservation message; nothing is sent until you press Send.
- **Confirmed bookings and orders.** When we confirm a session or a Mixing &
  Mastering order with you, we record the name and the contact details you
  gave us for it, so that we can organise the session or the work and
  contact you about it.

### Why we use it

Only to answer your request or inquiry, prepare and organise a possible
session or project, and keep a record of our contact with you. A request is
not a booking: we contact you personally to confirm it. We do not send
newsletters or advertising, and we do not sell or share your data for
marketing.

Legal basis: the steps you ask us to take before a possible agreement, and
the agreement itself once a booking or order is confirmed (Art. 6(1)(b)
GDPR); and your consent, given with the checkbox on the Contact and Records
forms (Art. 6(1)(a) GDPR). You can withdraw your consent at any time. This
does not affect what was done before.

### Who can see it

Only the MRKLL team: WhatsApp messages in MRKLL's WhatsApp Business account,
Project Requests in the studio's e-mail inbox. The staff area for bookings
requires an individual sign-in. Our technical providers process data on our
behalf, under their data processing terms:
- Vercel: website hosting;
- Brevo: sending the Project Request e-mails. It keeps a technical record of
  sent e-mails for a limited period, under its own terms;
- Supabase: the database for the availability calendar, booking requests,
  bookings and orders;
- [studio mailbox provider: to be named by MRKLL].

WhatsApp (WhatsApp Ireland Limited / Meta) is not our processor: you choose
to send your message with it, under WhatsApp's own terms and privacy policy.
Where a provider processes data outside the European Economic Area, this
happens under the safeguards provided by the GDPR, such as the European
Commission's Standard Contractual Clauses.

### How long we keep it

WhatsApp conversations and Project Request e-mails: as long as needed to
answer and follow up your request, and no longer than [24 months — to be
confirmed by MRKLL] after our last contact. The abuse-prevention code of a
Project Request is deleted after 2 days; the duplicate-protection record
holds no personal data. If a request becomes a booking or a project, the
records that Spanish tax and commercial law require are kept for the period
the law sets. You can ask us to delete your details earlier.

### Your rights

You can ask to access, correct or delete your data, to restrict or object to
its use, and to receive it in a portable format, by writing to
contact@mrkll.com. If you think we have not handled your data correctly, you
can complain to the Spanish Data Protection Agency (Agencia Española de
Protección de Datos, www.aepd.es).

### Cookies and browser storage

This website uses no advertising or analytics cookies. It keeps a few
technical values in your browser only so that features work — for example
the dates and times you requested for a Studio Rental, so the calendar can
show them as "Requested from this device" (no name or contact details). The
staff area uses one sign-in cookie, for the MRKLL team only.

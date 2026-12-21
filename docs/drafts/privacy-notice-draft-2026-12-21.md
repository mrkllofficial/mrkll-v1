# DRAFT — Privacy notice (e-mail-only inquiries) — NOT PUBLISHED

Status: **draft for MRKLL's approval.** Nothing here is live. The published
notice is still `scripts/site/pages/privacy.html` (version 2026-12-20), and
the consent labels of the Contact and Records forms are unchanged. After
approval, this text replaces the body of `privacy.html`, `PRIVACY_VERSION` in
`api/_lib/inquiry.js` gets the new date, and the two consent labels get the
wording proposed at the end. `docs/` is not deployed (`.vercelignore`).

Why a new version: in the first public version the Contact and Records forms
no longer save inquiries in a database (the CRM, migration 14, is not
active). Each inquiry is e-mailed to the studio inbox through Brevo, and a
receipt is e-mailed to the sender. The published notice still describes
database storage, a stored consent record and an IP-derived value kept with
the inquiry. None of these happen in e-mail mode.

To be completed by MRKLL before publishing (not invented here):
- legal name and tax number (NIF/CIF) of the business, and postal address;
- how long the studio keeps inquiry e-mails in its mailbox (the draft below
  keeps the 24 months of the current notice: please confirm or change it);
- the mailbox provider of the studio inbox (e.g. the e-mail host of
  mrkll.com), to be named under "Who can see it".

---

## Privacy notice

Last updated: [date of approval]

### Who is responsible

MRKLL, Barcelona, Spain — [legal name, NIF/CIF, address to be added by
MRKLL]. For anything about your personal data, write to contact@mrkll.com.

### What we collect

- **Contact and Records forms.** Your name, your e-mail address and, if you
  add them, your artist or company name, Instagram handle, city, the service
  you are interested in, your project description, number of tracks,
  deadline, links, budget range and notes. The form sends them to us **by
  e-mail**: they are not saved in a database on our website.
- To prevent the same inquiry being sent twice, our server keeps a short
  technical record of each e-mail it sends: a one-way code computed from the
  inquiry and whether the e-mail was delivered. It contains no name, address
  or message, and cannot be turned back into them.
- To limit abuse of the forms, our server counts requests per connection for
  a few minutes, in memory only. Your internet address is not stored.
- **Booking and order requests (Recording, Studio Rental, Mixing &
  Mastering).** The request saved on our website holds only the service, the
  date and time and a reference (MRK-R-…), never your name, e-mail or phone.
  You send your details to us yourself on WhatsApp.
- **Confirmed bookings and orders.** When we confirm a session or a Mixing &
  Mastering order, we record the name and the contact details you gave us for
  it, so that we can organise the session or the work and contact you about
  it.

### Why we use it

Only to answer your inquiry, prepare and organise a possible session or
project, and keep a record of our contact with you. We send you one e-mail
confirming that we received your inquiry. We do not send newsletters or
advertising, and we do not sell or share your data for marketing.

Legal basis: the steps you ask us to take before a possible agreement, and
the agreement itself once a booking or order is confirmed (Art. 6(1)(b)
GDPR); and your consent, given with the checkbox on the form (Art. 6(1)(a)
GDPR). You can withdraw your consent at any time. This does not affect what
was done before.

### Who can see it

Only the MRKLL team. Inquiries arrive in the studio's e-mail inbox. The staff
area for bookings requires an individual sign-in. Our technical providers
process data on our behalf, under their data processing terms:
- Vercel: website hosting;
- Brevo: sending the e-mails. It keeps a technical record of sent e-mails for
  a limited period, under its own terms;
- Supabase: the database for booking requests, bookings and orders;
- [studio mailbox provider: to be named by MRKLL].

Where a provider processes data outside the European Economic Area, this
happens under the safeguards provided by the GDPR, such as the European
Commission's Standard Contractual Clauses. WhatsApp conversations are
governed by WhatsApp's own terms.

### How long we keep it

Inquiry e-mails: as long as needed to answer and follow up your inquiry, and
no longer than [24 months — to be confirmed by MRKLL] after our last contact.
The duplicate-protection record holds no personal data. If an inquiry
becomes a booking or a project, the records that Spanish tax and commercial
law require are kept for the period the law sets. You can ask us to delete
your details earlier.

### Your rights

You can ask to access, correct or delete your data, to restrict or object to
its use, and to receive it in a portable format, by writing to
contact@mrkll.com. If you think we have not handled your data correctly, you
can complain to the Spanish Data Protection Agency (Agencia Española de
Protección de Datos, www.aepd.es).

### Cookies and browser storage

This website uses no advertising or analytics cookies. It keeps a few
technical values in your browser only so that features work, for example to
avoid sending the same request twice. The staff area uses one sign-in
cookie, for the MRKLL team only.

---

## Proposed consent label (Contact and Records forms)

Current (published): "I have read the privacy notice and agree that MRKLL
stores and uses these details to review and answer my inquiry."

Proposed: "I have read the [privacy notice](privacy.html) and agree that
MRKLL receives these details by e-mail and uses them to review and answer my
inquiry."

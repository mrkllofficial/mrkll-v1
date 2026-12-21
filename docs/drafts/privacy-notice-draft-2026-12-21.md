# DRAFT — Privacy notice (e-mail-only inquiries and requests) — NOT PUBLISHED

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

Updated after review (same date): the booking and order forms (Recording,
Studio Rental, Mixing & Mastering, project request) now also send the
customer's name, e-mail, phone and notes **by e-mail** to the studio inbox
through Brevo, with a confirmation to the customer. The published notice
covers only the Contact and Records forms, so it does not describe this:
the text below does. WhatsApp is now only the fallback when a request
cannot be sent, plus the Clothing reservations.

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
- To prevent the same inquiry or request being sent twice, our server keeps
  a short technical record of each e-mail it sends: a one-way code computed
  from the inquiry or request and whether the e-mail was delivered. It contains no name, address
  or message, and cannot be turned back into them.
- To limit abuse of the forms, our server counts requests per connection for
  a few minutes, in memory only. Your internet address is not stored.
- **Booking and order requests (Recording, Studio Rental, Mixing &
  Mastering, project requests).** Your name, e-mail address, phone number
  (if you add it), the service, date, time and options you choose, and your
  notes. They are sent to us **by e-mail**, and you receive a confirmation
  with a summary. The request saved on our website holds only the service,
  the date and time, the price and a reference (MRK-R-…), never your name,
  e-mail, phone or notes.
- **WhatsApp.** Only if you choose it: to reserve a Clothing item, or to send
  a request on WhatsApp when the website could not send it. What you send
  there is governed by WhatsApp's terms and reaches us on WhatsApp.
- **Confirmed bookings and orders.** When we confirm a session or a Mixing &
  Mastering order, we record the name and the contact details you gave us for
  it, so that we can organise the session or the work and contact you about
  it.

### Why we use it

Only to answer your inquiry or request, prepare and organise a possible
session or project, and keep a record of our contact with you. We send you
one e-mail confirming that we received your inquiry or request. A request is
not a booking: we contact you personally to confirm it. We do not send newsletters or
advertising, and we do not sell or share your data for marketing.

Legal basis: the steps you ask us to take before a possible agreement, and
the agreement itself once a booking or order is confirmed (Art. 6(1)(b)
GDPR); and your consent, given with the checkbox on the form (Art. 6(1)(a)
GDPR). You can withdraw your consent at any time. This does not affect what
was done before.

### Who can see it

Only the MRKLL team. Inquiries and requests arrive in the studio's e-mail
inbox. The staff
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

Inquiry and request e-mails: as long as needed to answer and follow up your
inquiry or request, and no longer than [24 months — to be confirmed by MRKLL]
after our last contact.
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

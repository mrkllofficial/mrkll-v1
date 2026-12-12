/* MRKLL — public site settings (no secrets here: this file is public).
   whatsappNumber: international format, digits only, no "+" or spaces,
   e.g. "34600000000". While it is empty every WhatsApp button stays
   hidden, so visitors never reach a broken link. */
window.MRKLL_CONFIG = {
  whatsappNumber: "",
  // Sessions with a recording engineer: the checkout calendar shows only
  // start times from this hour (the owner is in the studio from 19:00).
  // Studio rental (no engineer) is not affected.
  assistedSessionsFrom: "19:00",
};

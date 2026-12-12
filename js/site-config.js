/* MRKLL — public site settings (no secrets here: this file is public).
   whatsappNumber: international format, digits only, no "+" or spaces,
   e.g. "34600000000". While it is empty every WhatsApp button stays
   hidden, so visitors never reach a broken link. */
window.MRKLL_CONFIG = {
  whatsappNumber: "",
  // Studio rental prices in euros, shown on studio-rental.html once approved
  // by MRKLL. While null the page says the price is confirmed personally.
  // Format (amounts in euros, per rental):
  // { "2": <2 hours>, "4": <4 hours>, "6": <6 hours>, day: <full day>, note: "<shown under the price>" }
  rentalRates: null,
};

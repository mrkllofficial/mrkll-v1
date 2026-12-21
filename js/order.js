/* MRKLL — Mixing & Mastering order request (order.html?service=<id>).
   Shows the service with its final price (VAT included) and the VAT in it. Two steps
   (js/whatsapp.js): the order request is registered on the server (the
   service only — no name, contact details or notes) and gets a reference;
   then the customer opens WhatsApp Business from the link shown and
   presses Send there. Nothing is paid on this website: MRKLL confirms the
   order and personally sends a private link for the files on WhatsApp (no upload on the website). Prices are display copy (js/order-config.js), kept
   in step with the server catalogue by the tests. */
(function () {
  "use strict";

  var cfg = window.MrkllOrders;
  var wa = window.MRKLLWhatsApp;
  var form = document.getElementById("orderForm");
  if (!form || !cfg || !wa) return;
  var $ = function (id) { return document.getElementById(id); };

  var params = new URLSearchParams(window.location.search);
  var serviceId = params.get("service") || "";
  var service = Object.prototype.hasOwnProperty.call(cfg.SERVICES, serviceId) ? cfg.SERVICES[serviceId] : null;

  function notice(text, tone) {
    var n = $("orderNotice");
    n.textContent = text;
    n.setAttribute("data-tone", tone || "");
    n.hidden = !text;
  }
  function say(text, tone) {
    $("orderStatus").textContent = text;
    $("orderStatus").setAttribute("data-tone", tone || "");
    $("orderStatus").removeAttribute("data-state");
  }

  if (!service) {
    notice("Choose a service first.", "error");
    var link = document.createElement("a");
    link.className = "btn btn--secondary";
    link.href = "mixing.html#order";
    link.textContent = "See Mixing & Mastering";
    $("orderNotice").appendChild(document.createTextNode(" "));
    $("orderNotice").appendChild(link);
    Array.prototype.forEach.call(form.elements, function (el) { el.disabled = true; });
    return;
  }

  // The price is final, VAT included; net and VAT are only a breakdown.
  var total = service.grossCents;
  var vat = cfg.vatIncluded(total);
  var net = total - vat;
  $("sum-title").textContent = service.name;
  $("sumNet").textContent = cfg.euros(net);
  $("sumVat").textContent = cfg.euros(vat);
  $("sumTotal").textContent = cfg.euros(total);
  $("sumTime").textContent = "Estimated time: " + service.time + " An estimate, not a guarantee.";
  $("sumBack").href = service.page + "#buy";
  $("orderPay").disabled = false;

  var LABELS = { name: "your name", email: "a valid e-mail", phone: "a valid phone number", trackTitle: "a shorter track title", artistName: "a shorter artist name", notes: "shorter notes", terms: "to confirm the order conditions" };

  function mark(fields) {
    Array.prototype.forEach.call(form.elements, function (el) {
      if (!el.name) return;
      if (fields.indexOf(el.name) >= 0) el.setAttribute("aria-invalid", "true");
      else el.removeAttribute("aria-invalid");
    });
    var first = form.elements[fields[0]];
    if (first && first.focus) first.focus();
  }

  function localCheck() {
    var bad = [];
    var name = form.elements.name.value.trim();
    var email = form.elements.email.value.trim();
    if (name.length < 2) bad.push("name");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) bad.push("email");
    ["phone", "artistName", "trackTitle", "notes"].forEach(function (n) {
      if (form.elements[n] && !form.elements[n].checkValidity()) bad.push(n);
    });
    if (!form.elements.terms.checked) bad.push("terms");
    return bad;
  }

  // The final request summary, shown with the reference once registered.
  function summary() {
    return [
      ["Service", service.name],
      ["Track", wa.clean(form.elements.trackTitle.value)],
      ["Date and time", "No studio date — done online after your files are checked"],
      ["Estimated time", service.time],
      ["Total", wa.priceSummary(total, vat)],
    ];
  }

  // The complete order request — e-mailed to the MRKLL team (and written
  // out for WhatsApp only if it cannot be sent) — with the
  // given reference (wa.PENDING_REF when there is none yet).
  function spec(ref) {
    var f = form.elements;
    var name = f.name.value, email = f.email.value, phone = f.phone.value;
    var artist = f.artistName ? f.artistName.value : "", track = f.trackTitle.value, notes = f.notes ? f.notes.value : "";
    return {
      title: "Mixing & Mastering",
      reference: ref || wa.PENDING_REF,
      details: [
        ["Service", service.name],
        ["Tracks", "1"],
        ["Artist", artist],
        ["Track title", track],
        ["Estimated time", service.time],
      ],
      price: wa.priceLines(total, vat),
      contact: [["Name", name], ["Email", email], ["Phone", phone]],
      notes: notes,
    };
  }

  // The same request as text (the WhatsApp fallback, and the change check).
  function compose(ref) {
    return wa.message(spec(ref));
  }

  var register = wa.createRequestFlow({ button: $("orderPay"), status: $("orderStatus"), form: form });

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    if (form.elements.website && form.elements.website.value) return; // anti-spam field filled in: not a person
    var bad = localCheck();
    if (bad.length) {
      mark(bad);
      say("Please add " + bad.map(function (f) { return LABELS[f]; }).join(", ") + ".", "error");
      return;
    }
    mark([]);
    register({ kind: "mix", serviceId: serviceId, variant: wa.clean(form.elements.trackTitle.value).toLowerCase(), summary: summary, spec: spec, compose: compose });
  });
})();

/* MRKLL — Mixing & Mastering order review (order.html?service=<id>).
   Shows the service with VAT and total, then asks the server to create the
   order and a Stripe Checkout session (POST /api/mix-orders?op=create) and
   goes to Stripe. The amount charged is set by the server, never here. */
(function () {
  "use strict";

  var cfg = window.MrkllOrders;
  var form = document.getElementById("orderForm");
  if (!form || !cfg) return;
  var $ = function (id) { return document.getElementById(id); };
  var startedAt = Date.now();
  var sending = false;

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

  var vat = cfg.vatOf(service.netCents);
  $("sum-title").textContent = service.name;
  $("sumNet").textContent = cfg.euros(service.netCents);
  $("sumVat").textContent = cfg.euros(vat);
  $("sumTotal").textContent = cfg.euros(service.netCents + vat);
  $("sumTime").textContent = "Estimated time: " + service.time + " An estimate, not a guarantee.";
  $("sumBack").href = service.page + "#buy";
  $("orderPay").textContent = "Continue to payment · " + cfg.euros(service.netCents + vat);
  $("orderPay").disabled = false;
  if (params.get("cancelled")) notice("Payment cancelled — nothing was charged. You can try again whenever you like.");

  var LABELS = { name: "your name", email: "a valid e-mail", phone: "a valid phone number", trackTitle: "a shorter track title", artistName: "a shorter artist name", terms: "to confirm the order conditions", serviceId: "a service" };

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
    if (!form.elements.terms.checked) bad.push("terms");
    return bad;
  }

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    if (sending) return;
    var bad = localCheck();
    if (bad.length) {
      mark(bad);
      say("Please add " + bad.map(function (f) { return LABELS[f]; }).join(", ") + ".", "error");
      return;
    }
    mark([]);
    sending = true;
    $("orderPay").disabled = true;
    say("Preparing secure payment…");
    fetch("/api/mix-orders?op=create", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        serviceId: serviceId,
        name: form.elements.name.value,
        email: form.elements.email.value,
        phone: form.elements.phone.value,
        trackTitle: form.elements.trackTitle.value,
        artistName: form.elements.artistName ? form.elements.artistName.value : "",
        terms: form.elements.terms.checked,
        website: form.elements.website.value,
        elapsedMs: Date.now() - startedAt,
      }),
    }).then(function (r) {
      return r.json().catch(function () { return null; }).then(function (j) { return { status: r.status, json: j }; });
    }).then(function (r) {
      if (r.status === 200 && r.json && r.json.url) {
        say("Redirecting to Stripe…", "ok");
        window.location.assign(r.json.url);
        return;
      }
      var err = (r.json && r.json.error) || {};
      if (err.fields && err.fields.length) mark(err.fields);
      var text = err.message || "The order could not be created. Please try again.";
      if (err.fields && err.fields.length) text += " (" + err.fields.map(function (f) { return LABELS[f] || f; }).join(", ") + ")";
      var d = err.diagnostic;
      if (d && d.reason) text += " [Preview diagnostic: " + d.reason + (d.providerStatus ? " · HTTP " + d.providerStatus : "") + (d.detail ? " · " + d.detail : "") + "]";
      say(text, "error");
      sending = false;
      $("orderPay").disabled = false;
    }, function () {
      say("No connection. Check your internet and try again.", "error");
      sending = false;
      $("orderPay").disabled = false;
    });
  });
})();

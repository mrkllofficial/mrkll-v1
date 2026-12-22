/* =====================================================================
   MRKLL — Request a Project (booking.html): a prepared e-mail.

   The one form for proposals: MRKLL Records, artist submissions and
   collaborations, producers and beatmakers, MRKLL LIVE, venues, creative
   projects, collaborations and anything else for MRKLL.

   "Prepare my email" checks the form, writes the e-mail (recipient,
   subject, message) and opens the customer's own e-mail app with it
   (a mailto: link). The customer reviews it and presses Send there.
   The website sends nothing and stores nothing: no server call, no
   e-mail service. The page never says the project was sent — it cannot
   know — and always shows the recipient, the subject and the whole
   message to copy, for when no e-mail app opens.

   The recipient(s) come from the form's data-mail-to / data-mail-cc
   attributes, written by the site generator (scripts/site/build.js,
   PROJECT_MAIL_TO / PROJECT_MAIL_CC). The customer's e-mail address is
   part of the message as contact information; the e-mail itself is sent
   from whatever account their e-mail app uses.

   Pure functions plus the page wiring. Works in the browser
   (window.MRKLLProjectRequest) and in Node (require) for the unit tests.
   ===================================================================== */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.MRKLLProjectRequest = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var CATEGORIES = {
    records: { label: "MRKLL Records proposal", about: "with a proposal for MRKLL Records" },
    artist: { label: "Artist submission or collaboration", about: "about an artist submission or collaboration" },
    producer: { label: "Producer or beatmaker collaboration", about: "about a collaboration as a producer or beatmaker" },
    live: { label: "MRKLL LIVE proposal", about: "with a proposal for MRKLL LIVE" },
    venue: { label: "Venue enquiry", about: "with an enquiry from a venue" },
    creative: { label: "Creative project", about: "about a creative project" },
    collaboration: { label: "Collaboration", about: "about a possible collaboration" },
    other: { label: "Proposal", about: "with a proposal for MRKLL" },
  };

  var READY = "Your email is ready. Review the message and press Send in your email application to submit your project to MRKLL.";
  var NOT_SENT_YET = "Not sent yet — press Send in your email application";
  var EMAIL_RE = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/;
  var CONTROL = /[\u0000-\u0009\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

  // One line: spaces collapsed.
  function line(value, max) {
    var text = String(value == null ? "" : value).replace(CONTROL, "").replace(/\s+/g, " ").trim();
    return max && text.length > max ? text.slice(0, max) : text;
  }

  // Several lines, as typed: line breaks kept, at most one empty line in a row.
  function text(value) {
    var t = String(value == null ? "" : value).replace(/\r\n?/g, "\n").replace(CONTROL, "");
    t = t.split("\n").map(function (l) { return l.replace(/[ \t\u00A0]+$/g, ""); }).join("\n");
    return t.replace(/\n{3,}/g, "\n\n").trim();
  }

  // "a@x.com, b@x.com" → ["a@x.com", "b@x.com"] (invalid entries dropped).
  function addresses(value) {
    return String(value || "").split(/[,;\s]+/).filter(function (a) { return EMAIL_RE.test(a); });
  }

  /* compose(fields, recipients) → { to: [..], cc: [..], subject, body }
       fields = { name, email, phone, category, organisation, city, subject,
                  description, links (one per line), timing, notes }
       recipients = { to: "a@…, b@…", cc: "c@…" }
     The customer's own words are kept exactly (line breaks included);
     empty fields are left out. Nothing is invented. */
  function compose(fields, recipients) {
    var f = fields || {};
    var cat = CATEGORIES[f.category] || CATEGORIES.other;
    var name = line(f.name, 100);
    var subject = line(f.subject, 150);
    var details = [
      ["Category", cat.label],
      ["Artist, project or company", line(f.organisation, 120)],
      ["City", line(f.city, 100)],
      ["Timing", line(f.timing, 120)],
    ].filter(function (r) { return r[1]; });
    var links = text(f.links).split(/\s+/).filter(Boolean);
    var contact = [line(f.email, 254), line(f.phone, 30)].filter(Boolean);

    var parts = [];
    parts.push("Hello MRKLL team,");
    parts.push("My name is " + name + " and I'm writing to you " + cat.about + ".");
    parts.push(text(f.description));
    var more = details.map(function (r) { return "- " + r[0] + ": " + r[1]; });
    if (links.length) more.push("- " + (links.length > 1 ? "Links" : "Link") + ":\n" + links.map(function (l) { return "  " + l; }).join("\n"));
    if (more.length) parts.push("A few more details:\n" + more.join("\n"));
    var notes = text(f.notes);
    if (notes) parts.push("Additional information:\n" + notes);
    if (contact.length) parts.push("You can reach me at " + contact.join(" or ") + ".");
    parts.push("Best regards,\n" + name);

    var to = addresses(recipients && recipients.to);
    var cc = addresses(recipients && recipients.cc).filter(function (a) { return to.indexOf(a) < 0; });
    return {
      to: to,
      cc: cc,
      subject: cat.label + ": " + subject + " — " + name,
      body: parts.filter(Boolean).join("\n\n"),
    };
  }

  // The mailto: link (RFC 6068): addresses as they are, subject and body
  // percent-encoded, line breaks as CRLF (%0D%0A).
  function mailtoUrl(mail) {
    var query = [];
    if (mail.cc && mail.cc.length) query.push("cc=" + mail.cc.join(","));
    query.push("subject=" + encodeURIComponent(mail.subject));
    query.push("body=" + encodeURIComponent(String(mail.body).replace(/\r?\n/g, "\r\n")));
    return "mailto:" + mail.to.join(",") + "?" + query.join("&");
  }

  /* ---------------- page wiring (browser only) ---------------- */

  var LABELS = {
    name: "your name",
    email: "a valid e-mail",
    phone: "a valid phone number",
    category: "what your project is about",
    organisation: "a shorter artist, project or company name",
    city: "a shorter city",
    subject: "a subject",
    description: "a description of your project (20+ characters)",
    links: "valid links (https://…), up to 5",
    timing: "a shorter timing",
    notes: "shorter additional information",
  };

  function isLink(t) {
    return /^https?:\/\/[^\s/$.?#][^\s]*$/i.test(t);
  }

  function el(tag, className, content) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (content) node.textContent = content;
    return node;
  }

  // Opens the e-mail app: a click on a mailto: link, from the customer's
  // own press. If nothing opens, the copy panel below is the way.
  function openMail(url) {
    try {
      var a = document.createElement("a");
      a.href = url;
      a.setAttribute("data-mail-open", "auto");
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (e) { /* the visible button still works */ }
  }

  function copy(value, button) {
    function done(ok) {
      var label = button.getAttribute("data-label");
      button.textContent = ok ? "Copied" : "Select and copy it below";
      setTimeout(function () { button.textContent = label; }, 2000);
    }
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(value).then(function () { done(true); }, function () { done(false); });
        return;
      }
    } catch (e) { /* fall through */ }
    done(false);
  }

  function copyButton(label, value) {
    var b = el("button", "btn btn--secondary btn--small", label);
    b.type = "button";
    b.setAttribute("data-label", label);
    b.setAttribute("data-copy", label.replace(/^Copy /, "").toLowerCase());
    b.addEventListener("click", function () { copy(value, b); });
    return b;
  }

  // The status: what to do now, and everything needed to send it by hand.
  function showReady(status, mail, url) {
    status.textContent = "";
    status.setAttribute("data-tone", "ok");
    status.setAttribute("data-state", "email");
    status.appendChild(el("strong", "", "Your email is ready. "));
    status.appendChild(el("span", "request-final-lead",
      "Review the message and press Send in your email application to submit your project to MRKLL. Nothing reaches us until you do."));
    var box = el("div", "request-final mail-final");
    box.setAttribute("data-request-final", "email");
    var dl = el("dl", "request-final-list");
    [["To", mail.to.join(", ")], ["Cc", mail.cc.join(", ")], ["Subject", mail.subject], ["Status", NOT_SENT_YET]]
      .filter(function (r) { return r[1]; })
      .forEach(function (r) {
        var row = el("div", "request-final-row");
        row.appendChild(el("dt", "", r[0]));
        var dd = el("dd", "", r[1]);
        dd.setAttribute("data-mail-" + r[0].toLowerCase(), "");
        row.appendChild(dd);
        dl.appendChild(row);
      });
    box.appendChild(dl);
    var again = el("a", "btn btn--primary", "Open email app");
    again.href = url;
    again.setAttribute("data-mail-open", "");
    var row = el("div", "wa-open-row");
    row.appendChild(again);
    box.appendChild(row);
    box.appendChild(el("p", "request-final-note",
      "No email app opened? Copy the address, the subject and the message below, and send them from your own email account."));
    var tools = el("div", "mail-copy");
    tools.appendChild(copyButton("Copy address", mail.to.concat(mail.cc).join(", ")));
    tools.appendChild(copyButton("Copy subject", mail.subject));
    tools.appendChild(copyButton("Copy message", mail.body));
    box.appendChild(tools);
    var label = el("label", "mail-body-label", "Your message");
    label.setAttribute("for", "projectMailBody");
    box.appendChild(label);
    var body = el("textarea", "mail-body");
    body.id = "projectMailBody";
    body.readOnly = true;
    body.rows = 12;
    body.value = mail.body;
    body.setAttribute("data-mail-body", "");
    box.appendChild(body);
    status.appendChild(box);
    return again;
  }

  var LEGACY = {
    "mixing:beat-vocals": "mixing-beat-vocals.html", "mixing:stems": "mixing-full-stems.html",
    "mixmaster:beat-vocals": "mixing-beat-vocals.html#buy", "mixmaster:stems": "mixing-full-stems.html#buy",
    "mastering:standard": "mastering.html#buy", "mastering:": "mastering.html", "mixmaster:": "mixing.html#order",
  };
  var LEGACY_SERVICE = { recording: "recording", mixing: "mixing", content: "content", other: "other" };

  function setup(form) {
    var status = form.querySelector("[data-form-status]");
    var button = form.querySelector('button[type="submit"]');
    if (!status) return;
    var recipients = { to: form.getAttribute("data-mail-to"), cc: form.getAttribute("data-mail-cc") };
    var shownBody = null;

    // Old links to the former studio request form (booking.html?service=…)
    // go where those services are requested now: the product pages for
    // mixing and mastering, the Contact form (WhatsApp) for the rest.
    try {
      var legacy = new URLSearchParams(window.location.search);
      var service = legacy.get("service");
      var target = service && LEGACY[service + ":" + (legacy.get("offer") || "")];
      if (!target && service && LEGACY_SERVICE[service]) target = "contact.html?service=" + LEGACY_SERVICE[service] + "#contactForm";
      if (target) { window.location.replace(target); return; }
    } catch (e) { /* stay on this form */ }

    // booking.html?category=live (from the LIVE page, Records, Contact…)
    // chooses the category; ?subject= proposes a subject.
    try {
      var q = new URLSearchParams(window.location.search);
      var select = form.elements.category;
      var wanted = q.get("category");
      if (wanted && CATEGORIES[wanted] && select && !select.value) select.value = wanted;
      var subj = q.get("subject");
      if (subj && form.elements.subject && !form.elements.subject.value) form.elements.subject.value = line(subj, 150);
    } catch (e) { /* old browsers: nothing preselected */ }

    // A value the browser restored into the links field that points at
    // this website is not a link of the customer's own.
    if (form.elements.links && form.elements.links.value.indexOf(window.location.host) >= 0) form.elements.links.value = "";

    function value(n) {
      var f = form.elements[n];
      return f && typeof f.value === "string" ? f.value : "";
    }

    function fields() {
      return Array.prototype.filter.call(form.elements, function (f) {
        return f.name && f.name !== "website" && !f.disabled && f.tagName !== "BUTTON";
      });
    }

    function say(t, tone) {
      status.textContent = t;
      status.removeAttribute("data-state");
      if (tone) status.setAttribute("data-tone", tone); else status.removeAttribute("data-tone");
    }

    function invalid() {
      var bad = fields().filter(function (f) { return !f.checkValidity(); }).map(function (f) { return f.name; });
      if (line(value("name")).length < 2 && bad.indexOf("name") < 0) bad.push("name");
      if (text(value("description")).length < 20 && bad.indexOf("description") < 0) bad.push("description");
      var list = text(value("links")).split(/\s+/).filter(Boolean);
      if ((list.length > 5 || list.some(function (l) { return !isLink(l); })) && bad.indexOf("links") < 0) bad.push("links");
      return bad;
    }

    function current() {
      return compose({
        name: value("name"), email: value("email"), phone: value("phone"), category: value("category"),
        organisation: value("organisation"), city: value("city"), subject: value("subject"),
        description: value("description"), links: value("links"), timing: value("timing"), notes: value("notes"),
      }, recipients);
    }

    form.addEventListener("submit", function (event) {
      event.preventDefault();
      if (form.elements.website && form.elements.website.value) return; // filled by a bot
      var bad = invalid();
      fields().forEach(function (f) {
        if (bad.indexOf(f.name) >= 0) f.setAttribute("aria-invalid", "true"); else f.removeAttribute("aria-invalid");
      });
      if (bad.length) {
        say("Please add " + bad.map(function (n) { return LABELS[n] || n; }).join(", ") + ".", "error");
        var first = form.elements[bad[0]];
        if (first && first.focus) first.focus();
        return;
      }
      var mail = current();
      if (!mail.to.length) { say("The MRKLL address is missing from this page. Please contact us on WhatsApp.", "error"); return; }
      var url = mailtoUrl(mail);
      openMail(url); // synchronous: from the customer's own press
      var again = showReady(status, mail, url);
      shownBody = mail.body + "\u0000" + mail.subject;
      if (button) {
        button.disabled = true;
        setTimeout(function () { button.disabled = false; }, 2000);
      }
      if (again && again.focus) { try { again.focus({ preventScroll: true }); } catch (e) { again.focus(); } }
    });

    // A change after the e-mail was prepared: the old one is withdrawn, so
    // the page never shows a message that differs from the form.
    function changed(event) {
      var f = event.target;
      if (f && f.getAttribute && f.getAttribute("aria-invalid") === "true" && f.checkValidity()) {
        f.removeAttribute("aria-invalid");
        if (status.getAttribute("data-tone") === "error" && !form.querySelector('[aria-invalid="true"]')) say("", "");
      }
      if (shownBody && status.getAttribute("data-state") === "email" && f && f.name && f.name !== "website") {
        var mail = current();
        if (mail.body + "\u0000" + mail.subject !== shownBody) {
          shownBody = null;
          status.textContent = "You changed your project. Press “Prepare my email” again to write out the updated email.";
          status.setAttribute("data-state", "changed");
          status.removeAttribute("data-tone");
        }
      }
    }
    form.addEventListener("input", changed);
    form.addEventListener("change", changed);
  }

  if (typeof document !== "undefined") {
    Array.prototype.forEach.call(document.querySelectorAll("form[data-project-form]"), setup);
  }

  return {
    CATEGORIES: CATEGORIES,
    READY: READY,
    NOT_SENT_YET: NOT_SENT_YET,
    addresses: addresses,
    compose: compose,
    mailtoUrl: mailtoUrl,
  };
});

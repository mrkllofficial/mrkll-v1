/* MRKLL — Equipment explorer (Studios).
   Progressive enhancement: without JavaScript every category is shown as a
   list with its own heading. With JavaScript the categories become tabs
   (WAI-ARIA tabs pattern: arrow keys, Home, End) and one panel is shown at
   a time. Each item is a native <details> element, so its technical details
   open and close with the keyboard and screen readers without extra code.
   Contract with the page: [data-gear] > [role=tablist] > [role=tab]
   (aria-controls = panel id) and .gear-panel elements. */
(function () {
  "use strict";

  var root = document.querySelector("[data-gear]");
  if (!root) return;
  var list = root.querySelector("[role=tablist]");
  var tabs = Array.prototype.slice.call(root.querySelectorAll("[role=tab]"));
  if (!list || !tabs.length) return;

  function panelOf(tab) { return document.getElementById(tab.getAttribute("aria-controls")); }

  function select(tab, focus) {
    tabs.forEach(function (t) {
      var on = t === tab;
      t.setAttribute("aria-selected", on ? "true" : "false");
      t.tabIndex = on ? 0 : -1;
      var panel = panelOf(t);
      if (panel) panel.hidden = !on;
    });
    if (focus) tab.focus();
  }

  tabs.forEach(function (tab, i) {
    var panel = panelOf(tab);
    if (panel) { panel.setAttribute("role", "tabpanel"); panel.tabIndex = 0; }
    tab.addEventListener("click", function () { select(tab, false); });
    tab.addEventListener("keydown", function (e) {
      var next = null;
      if (e.key === "ArrowRight") next = tabs[(i + 1) % tabs.length];
      else if (e.key === "ArrowLeft") next = tabs[(i - 1 + tabs.length) % tabs.length];
      else if (e.key === "Home") next = tabs[0];
      else if (e.key === "End") next = tabs[tabs.length - 1];
      if (next) { e.preventDefault(); select(next, true); }
    });
  });

  root.classList.add("is-tabbed");
  list.hidden = false;
  select(tabs[0], false);
})();

const hamburger = document.getElementById("hamburger");
const mobileMenu = document.getElementById("mobileMenu");
const mobileMenuClose = document.getElementById("mobileMenuClose");

function setMenu(open){

    if(!mobileMenu) return;

    mobileMenu.classList.toggle("active", open);
    document.body.classList.toggle("menu-open", open);

    if(hamburger){
        hamburger.setAttribute("aria-expanded", String(open));
        hamburger.setAttribute("aria-label", open ? "Close menu" : "Open menu");
    }

    if(open && mobileMenuClose){
        // focus after the slide starts, so the menu is visible
        setTimeout(() => mobileMenuClose.focus(), 50);
    }else if(!open && hamburger && mobileMenu.contains(document.activeElement)){
        hamburger.focus();
    }

}

if(hamburger && mobileMenu){

    hamburger.addEventListener("click", () => {

        setMenu(!mobileMenu.classList.contains("active"));

    });

    if(mobileMenuClose){
        mobileMenuClose.addEventListener("click", () => setMenu(false));
    }

    // A link to another page leaves the menu open: the next page replaces it
    // directly. Closing it first would uncover the current page for a moment
    // before the new one appears (the page-change flash). Only links to a
    // section of this same page close the menu.
    // While the next page loads, the chosen entry turns red: the tap is
    // acknowledged and the menu does not look stuck.
    mobileMenu.querySelectorAll("a").forEach(link => {
        link.addEventListener("click", event => {
            if(link.hash && link.pathname === window.location.pathname){ setMenu(false); return; }
            if(event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            mobileMenu.querySelectorAll(".is-going").forEach(a => a.classList.remove("is-going"));
            link.classList.add("is-going");
        });
    });

    // Coming back with the Back button (page restored from the cache): the
    // menu is closed at once, without the closing animation.
    window.addEventListener("pageshow", event => {
        if(!event.persisted) return;
        mobileMenu.querySelectorAll(".is-going").forEach(a => a.classList.remove("is-going"));
        if(!mobileMenu.classList.contains("active")) return;
        mobileMenu.classList.add("no-transition");
        setMenu(false);
        requestAnimationFrame(() => requestAnimationFrame(() => mobileMenu.classList.remove("no-transition")));
    });

    document.addEventListener("keydown", event => {
        if(event.key === "Escape" && mobileMenu.classList.contains("active")){
            setMenu(false);
        }
    });

}

/* =========================
   STUDIOS DROPDOWN (desktop header)
   Two separate controls, the same with mouse, touch and keyboard:
   - the word STUDIOS is a link to studios.html;
   - the arrow opens and closes the menu (Recording, Mixing, Mastering).
   Hover does not open the menu, so a click on the arrow always does what
   it shows. Keyboard: Enter / Space / ArrowDown on the arrow, arrows inside
   the menu, Escape closes and returns focus. The menu also closes on an
   outside click, when focus leaves it and when an item is chosen.
========================= */

document.querySelectorAll("[data-nav-dropdown]").forEach(dropdown => {

    const toggle = dropdown.querySelector(".nav-dropdown-toggle");
    const menu = dropdown.querySelector(".nav-dropdown-menu");
    if(!toggle || !menu) return;

    const items = Array.from(menu.querySelectorAll("a"));

    const isOpen = () => dropdown.classList.contains("open");

    function setOpen(open, focus){
        dropdown.classList.toggle("open", open);
        toggle.setAttribute("aria-expanded", String(open));
        toggle.setAttribute("aria-label", open ? "Hide Studios services" : "Show Studios services");
        if(open && focus === "first") items[0].focus();
        if(open && focus === "last") items[items.length - 1].focus();
    }

    toggle.addEventListener("click", () => setOpen(!isOpen()));

    toggle.addEventListener("keydown", event => {
        if(event.key === "ArrowDown" || event.key === "ArrowUp"){
            event.preventDefault();
            setOpen(true, event.key === "ArrowDown" ? "first" : "last");
        }
    });

    menu.addEventListener("keydown", event => {
        const index = items.indexOf(document.activeElement);
        let next = null;
        if(event.key === "ArrowDown") next = (index + 1) % items.length;
        if(event.key === "ArrowUp") next = (index - 1 + items.length) % items.length;
        if(event.key === "Home") next = 0;
        if(event.key === "End") next = items.length - 1;
        if(next !== null){
            event.preventDefault();
            items[next].focus();
        }
    });

    items.forEach(item => item.addEventListener("click", () => setOpen(false)));

    dropdown.addEventListener("focusout", event => {
        if(event.relatedTarget && !dropdown.contains(event.relatedTarget)) setOpen(false);
    });

    document.addEventListener("click", event => {
        if(isOpen() && !dropdown.contains(event.target)) setOpen(false);
    });

    document.addEventListener("keydown", event => {
        if(event.key !== "Escape" || !isOpen()) return;
        const hadFocus = dropdown.contains(document.activeElement);
        setOpen(false);
        if(hadFocus) toggle.focus();
    });

});

/* STUDIOS sub-menu inside the mobile menu (touch) */
document.querySelectorAll(".mobile-submenu-toggle").forEach(button => {

    const list = document.getElementById(button.getAttribute("aria-controls"));
    if(!list) return;

    button.addEventListener("click", () => {
        const open = button.getAttribute("aria-expanded") !== "true";
        button.setAttribute("aria-expanded", String(open));
        button.setAttribute("aria-label", open ? "Hide Studios services" : "Show Studios services");
        list.hidden = !open;
    });

});

/* =========================
   WHATSAPP (js/site-config.js)
========================= */

(() => {

    const config = window.MRKLL_CONFIG || {};
    const number = String(config.whatsappNumber || "").replace(/\D/g, "");

    if(number.length < 8 || number.length > 15) return; // not configured: buttons stay hidden

    document.querySelectorAll("[data-whatsapp]").forEach(link => {
        link.href = "https://wa.me/" + number;
        link.rel = "noopener";
        link.hidden = false;
    });
    document.querySelectorAll("[data-whatsapp-row]").forEach(row => { row.hidden = false; });

})();


/* =========================
   REVEAL ON SCROLL
   Elements with data-reveal (or the children of data-reveal-group) fade
   up once when they enter the viewport. Without JavaScript, without
   IntersectionObserver or with reduced motion, everything stays visible.
========================= */

(() => {

    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if(reduced || !("IntersectionObserver" in window)) return;

    // Back / Forward: the page comes back where it was left, fully visible.
    const nav = performance.getEntriesByType ? performance.getEntriesByType("navigation")[0] : null;
    if(nav && nav.type === "back_forward") return;

    // Where the visitor lands: the top of the page, or the section named in
    // the address (recording.html#packages). Everything above the bottom of
    // that first screen is shown as it is, without an entrance animation.
    let landing = window.scrollY;
    const anchor = window.location.hash ? document.getElementById(decodeURIComponent(window.location.hash.slice(1))) : null;
    if(anchor) landing = Math.max(landing, anchor.getBoundingClientRect().top + window.scrollY - 120);
    const firstScreenBottom = landing + window.innerHeight;

    const targets = [];
    document.querySelectorAll("[data-reveal]").forEach(el => targets.push(el));
    document.querySelectorAll("[data-reveal-group]").forEach(group => {
        Array.from(group.children).forEach((child, i) => {
            child.style.setProperty("--delay", Math.min(i, 6) * 0.07 + "s");
            targets.push(child);
        });
    });

    const observer = new IntersectionObserver(entries => {
        entries.forEach(entry => {
            if(!entry.isIntersecting) return;
            entry.target.classList.add("is-visible");
            observer.unobserve(entry.target);
        });
    }, { rootMargin: "0px 0px -8% 0px", threshold: 0.08 });

    targets.forEach(el => {
        // On (or above) the first screen: no animation, no flash.
        if(el.getBoundingClientRect().top + window.scrollY < firstScreenBottom) return;
        el.classList.add("reveal-on");
        observer.observe(el);
    });

})();

/* =========================
   SAME-PAGE LINKS
   Smooth scrolling only when a link points to a section of the page that is
   already open. Opening another page at a section (recording.html#packages)
   jumps straight there, without scrolling through the page first.
========================= */

document.addEventListener("click", event => {
    const link = event.target.closest && event.target.closest("a[href*='#']");
    if(!link || link.classList.contains("skip-link")) return; // native jump + focus
    if(link.pathname !== window.location.pathname || !link.hash || link.hash === "#") return;
    if(event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const target = document.getElementById(decodeURIComponent(link.hash.slice(1)));
    if(!target) return;
    event.preventDefault();
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    target.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
    history.pushState(null, "", link.hash);
});

const navbar = document.querySelector(".navbar");

const updateNavbar = () => {
    if(navbar) navbar.classList.toggle("scrolled", window.scrollY > 30);
};

window.addEventListener("scroll", updateNavbar, { passive: true });
updateNavbar();

/* =========================
   ACTIVE PAGE
========================= */

const current = window.location.pathname
    .split("/")
    .pop()
    .split("?")[0]
    .split("#")[0];

const navLinks = document.querySelectorAll(".nav-link");

let activePage = current;

const STUDIO_PAGES = ["booking.html", "checkout.html", "mixing.html", "recording.html", "mastering.html"];

if (STUDIO_PAGES.includes(current)){
    activePage = "studios.html";
}

const hrefPage = link => (link.getAttribute("href") || "").split("/").pop();

navLinks.forEach(link => {

    if(hrefPage(link) === activePage){

        link.classList.add("active");

        // STUDIOS pill (link + chevron) shows the active state as a whole
        const dropdown = link.closest(".nav-dropdown");
        if(dropdown) dropdown.classList.add("is-active");

    }

});

// The current service page inside the STUDIOS menus (desktop and mobile)
document.querySelectorAll(".nav-dropdown-menu a, .mobile-submenu-list a").forEach(link => {

    if(current && hrefPage(link) === current){
        link.classList.add("active");
        link.setAttribute("aria-current", "page");
    }

});

/*======================================
CHECKOUT
======================================*/
// The booking calendar and WhatsApp booking request live in js/booking.js
// (loaded only by checkout.html), driven by the real availability API.

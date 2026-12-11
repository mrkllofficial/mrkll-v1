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

    mobileMenu.querySelectorAll("a").forEach(link => {
        link.addEventListener("click", () => setMenu(false));
    });

    document.addEventListener("keydown", event => {
        if(event.key === "Escape" && mobileMenu.classList.contains("active")){
            setMenu(false);
        }
    });

}

/* =========================
   STUDIOS DROPDOWN (desktop header)
   Mouse: opens on hover. Click / tap on the chevron: opens and stays open.
   Keyboard: Enter / Space / ArrowDown on the chevron, arrows inside the
   menu, Escape closes and returns focus. Closes on an outside click, on
   leaving the menu with Tab, and when an item is chosen.
========================= */

document.querySelectorAll("[data-nav-dropdown]").forEach(dropdown => {

    const toggle = dropdown.querySelector(".nav-dropdown-toggle");
    const menu = dropdown.querySelector(".nav-dropdown-menu");
    if(!toggle || !menu) return;

    const items = Array.from(menu.querySelectorAll("a"));
    const hoverDevice = window.matchMedia("(hover: hover) and (pointer: fine)");
    let closeTimer = null;
    let pinned = false; // opened by click / keyboard: hover-out does not close it

    const isOpen = () => dropdown.classList.contains("open");

    function setOpen(open, focus){
        clearTimeout(closeTimer);
        if(!open) pinned = false;
        dropdown.classList.toggle("open", open);
        toggle.setAttribute("aria-expanded", String(open));
        if(open && focus === "first") items[0].focus();
        if(open && focus === "last") items[items.length - 1].focus();
    }

    dropdown.addEventListener("mouseenter", () => {
        if(hoverDevice.matches) setOpen(true);
    });

    dropdown.addEventListener("mouseleave", () => {
        if(!hoverDevice.matches || pinned) return;
        closeTimer = setTimeout(() => setOpen(false), 200);
    });

    toggle.addEventListener("click", () => {
        if(isOpen() && !pinned && hoverDevice.matches){
            pinned = true; // already open from hover: a click keeps it open
            return;
        }
        const open = !isOpen();
        setOpen(open);
        pinned = open;
    });

    toggle.addEventListener("keydown", event => {
        if(event.key === "ArrowDown" || event.key === "ArrowUp"){
            event.preventDefault();
            setOpen(true, event.key === "ArrowDown" ? "first" : "last");
            pinned = true;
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
        // Already on screen at load: no animation, no flash.
        if(el.getBoundingClientRect().top < window.innerHeight) return;
        el.classList.add("reveal-on");
        observer.observe(el);
    });

})();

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
// The booking calendar and Stripe checkout live in js/booking.js
// (loaded only by checkout.html), driven by the real availability API.

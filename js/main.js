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
   SCROLL REVEAL
========================= */
const sections = document.querySelectorAll("section");

sections.forEach(section=>{
    section.classList.add("reveal");
});

const revealOnScroll = () => {

    sections.forEach(section=>{

        const top = section.getBoundingClientRect().top;

        if(top < window.innerHeight * 0.9){

            section.classList.add("active");

        }

    });

};

window.addEventListener("scroll", revealOnScroll);

revealOnScroll();

const navbar = document.querySelector(".navbar");

window.addEventListener("scroll",()=>{

    if(window.scrollY>30){

        navbar.classList.add("scrolled");

    }else{

        navbar.classList.remove("scrolled");

    }

});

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

if (
    current === "booking.html" ||
    current === "mixing.html" ||
    current === "mastering.html"
){
    activePage = "studios.html";
}

navLinks.forEach(link => {

    if(link.getAttribute("href") === activePage){

        link.classList.add("active");

    }

});

/*======================================
CHECKOUT
======================================*/
// The booking calendar and Stripe checkout live in js/booking.js
// (loaded only by checkout.html), driven by the real availability API.

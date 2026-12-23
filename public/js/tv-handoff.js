/* TV mode's phone handoff (plan 178): a "Phone" button that shows this page as a QR code, so a phone can open it.
   Part of the opt-in "tv" feature (public/js/app.js loads it only after ?tv=1), and the button shows only while
   :root.ov-tv is on, so phones and desktops never see it. The code holds the page's address and nothing else: the
   query and the #part are dropped (a sign-in token, a ticket or ?tv=1 never reaches the phone), except a numeric ?t=
   (the time in a replay), and a page whose address could hold a key is not offered at all. The QR code is made on
   this device by Shared's ov-qr.js (loaded on the first press, feature "tv-qr"): nothing is sent anywhere. */
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else { root.ovTvHandoff = api; api.install(root.document); }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';
    // A path part that looks like a key: an API token (hbt_), an agent stream's secret (ags_) or a JWT (eyJ…).
    const KEY_PART = /^(?:hbt_|ags_|eyJ)/i;
    // The one query kept: a replay's time, as 90, 90s, 1:30 or 1h2m3s.
    const TIME = /^[0-9][0-9hms:.]{0,11}$/;

    /** The address a phone may open for `href`: origin and path (and a time), or null when it must not be shared. */
    function handoffUrl(href) {
        let u;
        try { u = new URL(String(href)); } catch { return null; }
        if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
        if (u.username || u.password) return null;
        for (const part of u.pathname.split('/')) {
            let p = part;
            try { p = decodeURIComponent(part); } catch { return null; }
            if (KEY_PART.test(p)) return null;
        }
        // The page's own URL without its query and #part. Never new URL(pathname, origin): a path that starts with //
        // (openvibe.live//evil.example/x answers the shell) would be read as another host's address.
        const out = new URL(u.href);
        out.search = '';
        out.hash = '';
        const t = u.searchParams.get('t');
        if (t && TIME.test(t)) out.searchParams.set('t', t);
        return out.href;
    }

    /** The link as a person reads it under the code: no https://, no trailing slash. */
    function shownLink(link) {
        return String(link).replace(/^https?:\/\//, '').replace(/\/$/, '');
    }

    /** The QR code's markup for a link, dark on white so every phone camera reads it; null when it cannot be made. */
    function qrMarkup(link, OVQR) {
        if (!link || !OVQR || typeof OVQR.svg !== 'function') return null;
        try { return OVQR.svg(link, { ecc: 'M', margin: 2, dark: '#0b0f17', light: '#ffffff' }); } catch { return null; }
    }

    function el(doc, tag, cls, text) {
        const n = doc.createElement(tag);
        if (cls) n.className = cls;
        if (text) n.textContent = text;
        return n;
    }

    const GLYPH = '<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" '
        + 'stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/>'
        + '<rect x="4" y="14" width="6" height="6" rx="1"/><path d="M14 14h2v2h-2zM18 18h2v2h-2zM14 18h2M18 14h2"/></svg>';

    function loadQr(win) {
        if (win.OVQR) return Promise.resolve(win.OVQR);
        if (!win.ov || typeof win.ov.load !== 'function') return Promise.resolve(null);
        return win.ov.load('tv-qr').then(() => win.OVQR || null, () => null);
    }

    function dialogOf(doc, isBackKey) {
        let dlg = doc.querySelector('dialog.ov-tv-handoff');
        if (dlg) return dlg;
        dlg = el(doc, 'dialog', 'ov-tv-handoff');
        dlg.setAttribute('aria-labelledby', 'ov-tv-handoff-h');
        const h = el(doc, 'h2', 'ov-tv-handoff-h', 'Open this page on your phone');
        h.id = 'ov-tv-handoff-h';
        const art = el(doc, 'div', 'ov-tv-handoff-art');
        art.setAttribute('role', 'img');
        const link = el(doc, 'p', 'ov-tv-handoff-link');
        const note = el(doc, 'p', 'ov-tv-handoff-note', 'Point your phone\'s camera at the code. It holds only this page\'s address, never your sign-in.');
        const close = el(doc, 'button', 'ov-tv-handoff-close', 'Close');
        close.type = 'button';
        close.addEventListener('click', () => dlg.close());
        // A TV remote's Back closes the code instead of leaving the page (tv-nav.js skips a handled key).
        dlg.addEventListener('keydown', (e) => { if (isBackKey(e)) { e.preventDefault(); dlg.close(); } });
        dlg.append(h, art, link, note, close);
        doc.body.appendChild(dlg);
        return dlg;
    }

    /** Opens the dialog with the code for the page shown now. */
    function open(doc) {
        const win = doc.defaultView;
        const tv = win.ovTv || {};
        const dlg = dialogOf(doc, (e) => (tv.isBackKey ? tv.isBackKey(e) : e.key === 'GoBack'));
        const art = dlg.querySelector('.ov-tv-handoff-art'), linkEl = dlg.querySelector('.ov-tv-handoff-link');
        const link = handoffUrl(win.location.href);
        const press = (dlg.__ovPress || 0) + 1;
        dlg.__ovPress = press;
        art.replaceChildren();
        linkEl.textContent = link ? shownLink(link) : '';
        art.setAttribute('aria-label', link ? `A QR code for ${shownLink(link)}` : 'No QR code');
        if (!link) art.textContent = 'This page cannot be opened on a phone from here.';
        else {
            art.textContent = 'Making the code…';
            loadQr(win).then((OVQR) => {
                // A later press owns the dialog now. Not "the address changed": a page that rewrites its own address
                // (/broadcast → /@name/studio) would leave "Making the code…" up for good under the link it shows.
                if (dlg.__ovPress !== press) return;
                const markup = qrMarkup(link, OVQR);
                if (markup) art.innerHTML = markup;   // made by ov-qr.js from the link, which it escapes
                else art.textContent = 'The code could not be made. Type the address below instead.';
            });
        }
        if (!dlg.open) dlg.showModal();
        dlg.querySelector('.ov-tv-handoff-close').focus();
    }

    function install(doc) {
        if (!doc || !doc.body || doc.__ovTvHandoff) return;
        doc.__ovTvHandoff = true;
        const btn = el(doc, 'button', 'ov-tv-handoff-btn');
        btn.type = 'button';
        btn.setAttribute('aria-haspopup', 'dialog');
        btn.innerHTML = `${GLYPH}<span>Phone</span>`;
        btn.title = 'Open this page on your phone';
        btn.addEventListener('click', () => open(doc));
        doc.body.appendChild(btn);
        // Shown only in TV mode: ?tv=0 on an in-app move removes .ov-tv without a reload, and the button goes with it.
        const sync = () => {
            const on = doc.documentElement.classList.contains('ov-tv');
            btn.hidden = !on;
            const dlg = doc.querySelector('dialog.ov-tv-handoff');
            if (!on && dlg && dlg.open) dlg.close();
        };
        sync();
        new doc.defaultView.MutationObserver(sync).observe(doc.documentElement, { attributes: true, attributeFilter: ['class'] });
        // Back or a link to another page: the code would show the old page, so it closes.
        doc.defaultView.addEventListener('popstate', () => { const d = doc.querySelector('dialog.ov-tv-handoff'); if (d && d.open) d.close(); });
    }

    return { handoffUrl, shownLink, qrMarkup, open, install };
});

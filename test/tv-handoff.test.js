'use strict';
/**
 * TV mode's phone handoff (plan 178): in TV mode a "Phone" button shows this page as a QR code (Shared's ov-qr.js,
 * made on the device) so a phone can open it. The code holds the page's address only: no query or #part (so no
 * sign-in token, ticket or ?tv=1), except a replay's numeric ?t=, and a page whose path could hold a key is not
 * offered. Outside TV mode the button is hidden, and nothing loads at all unless the browser opted in with ?tv=1.
 *
 *   node test/tv-handoff.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const PUB = path.join(__dirname, '..', 'public');
const handoff = require('../public/js/tv-handoff');
const OVQR = require('openvibe-shared/ov-qr');

let passed = 0;
async function check(name, fn) { await fn(); passed++; console.log(`  ✓ ${name}`); }

// A small DOM: enough for install() and open() (elements, classes, dialogs, one MutationObserver).
function fakePage({ tv = true, href = 'https://openvibe.live/@ann', qr = OVQR, loads = [] } = {}) {
    const observers = [];
    class El {
        constructor(tag) { this.tagName = tag.toUpperCase(); this.children = []; this.attrs = {}; this.on = {}; this.className = ''; this.text = ''; this.html = ''; this.hidden = false; this.open = false; }
        setAttribute(k, v) { this.attrs[k] = String(v); }
        getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
        addEventListener(t, f) { (this.on[t] = this.on[t] || []).push(f); }
        fire(t, e = {}) { e.preventDefault = () => { e.defaultPrevented = true; }; for (const f of this.on[t] || []) f(e); return e; }
        appendChild(n) { this.children.push(n); return n; }
        append(...ns) { ns.forEach((n) => this.appendChild(n)); }
        replaceChildren() { this.children = []; this.text = ''; this.html = ''; }
        set textContent(v) { this.children = []; this.text = String(v); this.html = ''; }
        get textContent() { return this.text; }
        set innerHTML(v) { this.html = String(v); this.text = ''; }
        get innerHTML() { return this.html; }
        showModal() { this.open = true; }
        close() { this.open = false; }
        focus() { doc.activeElement = this; }
        click() { this.fire('click'); }
        querySelector(sel) {
            const [tag, cls] = sel.split('.');
            for (const c of this.children) {
                if ((!tag || c.tagName === tag.toUpperCase()) && ` ${c.className} `.includes(` ${cls} `)) return c;
                const deeper = c.querySelector(sel);
                if (deeper) return deeper;
            }
            return null;
        }
    }
    const classes = new Set(tv ? ['ov-tv'] : []);
    const win = {
        location: { href },
        OVQR: null,
        ov: { load: (name) => { loads.push(name); win.OVQR = qr; return Promise.resolve(); } },
        MutationObserver: class { constructor(cb) { this.cb = cb; } observe() { observers.push(this.cb); } },
        on: {},
        addEventListener(t, f) { (this.on[t] = this.on[t] || []).push(f); },
    };
    const doc = {
        defaultView: win,
        body: new El('body'),
        activeElement: null,
        createElement: (tag) => new El(tag),
        querySelector(sel) { return this.body.querySelector(sel); },
        documentElement: {
            classList: {
                contains: (c) => classes.has(c),
                toggle: (c, on) => { if (on) classes.add(c); else classes.delete(c); observers.forEach((cb) => cb()); },
            },
        },
    };
    return { doc, win, loads };
}
const tick = () => new Promise((r) => setImmediate(r));

(async () => {
    await check('the link is the page\'s address only: no query, no #part, so no sign-in token and no ?tv=1', () => {
        assert.strictEqual(handoff.handoffUrl('https://openvibe.live/@ann?token=hbt_abc&tv=1#access_token=eyJx.y.z'), 'https://openvibe.live/@ann');
        assert.strictEqual(handoff.handoffUrl('https://openvibe.live/?code=123&state=abc'), 'https://openvibe.live/');
        assert.strictEqual(handoff.handoffUrl('https://openvibe.live/search?q=cats'), 'https://openvibe.live/search');
        assert.strictEqual(handoff.handoffUrl('http://localhost:3000/rundown/x#y'), 'http://localhost:3000/rundown/x');
    });

    await check('a replay keeps its time, and only a time', () => {
        assert.strictEqual(handoff.handoffUrl('https://openvibe.live/stream/12?t=90&tv=1'), 'https://openvibe.live/stream/12?t=90');
        assert.strictEqual(handoff.handoffUrl('https://openvibe.live/stream/12?t=1h2m3s'), 'https://openvibe.live/stream/12?t=1h2m3s');
        assert.strictEqual(handoff.handoffUrl('https://openvibe.live/stream/12?t=hbt_secret'), 'https://openvibe.live/stream/12');
        assert.strictEqual(handoff.handoffUrl('https://openvibe.live/stream/12?t=9999999999999'), 'https://openvibe.live/stream/12');
    });

    await check('a page whose path could hold a key, a login in the address, or a non-web link is never offered', () => {
        assert.strictEqual(handoff.handoffUrl('https://openvibe.live/agent/ags_s3cret'), null);
        assert.strictEqual(handoff.handoffUrl('https://openvibe.live/x/hbt_abc/y'), null);
        assert.strictEqual(handoff.handoffUrl('https://openvibe.live/x/%65yJhbGciOi'), null, 'an encoded JWT');
        assert.strictEqual(handoff.handoffUrl('https://openvibe.live/x/%E0%A4%A'), null, 'a path that does not decode');
        assert.strictEqual(handoff.handoffUrl('https://ann:pw@openvibe.live/'), null);
        assert.strictEqual(handoff.handoffUrl('javascript:alert(1)'), null);
        assert.strictEqual(handoff.handoffUrl('not a url'), null);
    });

    await check('a path that starts with // stays on this site: the code never names another host', () => {
        assert.strictEqual(handoff.handoffUrl('https://openvibe.live//evil.example/login'), 'https://openvibe.live//evil.example/login');
        assert.strictEqual(handoff.handoffUrl('https://openvibe.live/\\evil.example/login?t=5&x=1'), 'https://openvibe.live//evil.example/login?t=5');
        for (const href of ['https://openvibe.live//evil.example/', 'https://openvibe.live///evil.example', 'http://localhost:3000//a.b/c']) {
            assert.strictEqual(new URL(handoff.handoffUrl(href)).origin, new URL(href).origin, href);
        }
    });

    await check('the code is made by Shared\'s ov-qr.js, dark on white, from the clean link', () => {
        const link = handoff.handoffUrl('https://openvibe.live/@ann?token=x');
        const svg = handoff.qrMarkup(link, OVQR);
        assert.strictEqual(svg, OVQR.svg('https://openvibe.live/@ann', { ecc: 'M', margin: 2, dark: '#0b0f17', light: '#ffffff' }));
        assert.match(svg, /^<svg [^>]*viewBox/);
        assert.strictEqual(handoff.qrMarkup(link, null), null, 'ov-qr.js did not load');
        assert.strictEqual(handoff.qrMarkup(null, OVQR), null);
        assert.strictEqual(handoff.shownLink(link), 'openvibe.live/@ann');
        assert.strictEqual(handoff.shownLink('https://openvibe.live/'), 'openvibe.live');
    });

    await check('the Phone button shows only in TV mode, and ?tv=0 hides it and closes the code', async () => {
        const off = fakePage({ tv: false });
        handoff.install(off.doc);
        assert.strictEqual(off.doc.querySelector('button.ov-tv-handoff-btn').hidden, true, 'hidden outside TV mode');

        const { doc } = fakePage();
        handoff.install(doc);
        handoff.install(doc);
        const btns = doc.body.children.filter((c) => c.className === 'ov-tv-handoff-btn');
        assert.strictEqual(btns.length, 1, 'installed once');
        const btn = btns[0];
        assert.strictEqual(btn.hidden, false);
        assert.strictEqual(btn.type, 'button');
        assert.strictEqual(btn.getAttribute('aria-haspopup'), 'dialog');
        assert.match(btn.innerHTML, /<span>Phone<\/span>/);
        btn.click();
        await tick();
        assert.ok(doc.querySelector('dialog.ov-tv-handoff').open);
        doc.documentElement.classList.toggle('ov-tv', false);
        assert.strictEqual(btn.hidden, true);
        assert.ok(!doc.querySelector('dialog.ov-tv-handoff').open, 'leaving TV mode closes the code');
    });

    await check('pressing it shows the clean link as a code, loading ov-qr.js once, with Close focused', async () => {
        const { doc, win, loads } = fakePage({ href: 'https://openvibe.live/@ann?token=hbt_abc#access_token=x' });
        handoff.install(doc);
        doc.querySelector('button.ov-tv-handoff-btn').click();
        const dlg = doc.querySelector('dialog.ov-tv-handoff');
        assert.ok(dlg.open);
        assert.strictEqual(dlg.getAttribute('aria-labelledby'), 'ov-tv-handoff-h');
        assert.strictEqual(doc.activeElement, dlg.querySelector('button.ov-tv-handoff-close'));
        await tick();
        const art = dlg.querySelector('div.ov-tv-handoff-art');
        assert.strictEqual(art.innerHTML, handoff.qrMarkup('https://openvibe.live/@ann', OVQR));
        assert.strictEqual(art.getAttribute('aria-label'), 'A QR code for openvibe.live/@ann');
        assert.strictEqual(dlg.querySelector('p.ov-tv-handoff-link').textContent, 'openvibe.live/@ann');
        assert.deepStrictEqual(loads, ['tv-qr']);
        const all = JSON.stringify([art.innerHTML, dlg.querySelector('p.ov-tv-handoff-link').textContent]);
        assert.ok(!/hbt_|token|access/.test(all), 'no token anywhere in the dialog');

        dlg.querySelector('button.ov-tv-handoff-close').click();
        assert.ok(!dlg.open, 'Close closes it');
        win.location.href = 'https://openvibe.live/@bob';
        doc.querySelector('button.ov-tv-handoff-btn').click();
        await tick();
        assert.strictEqual(dlg.querySelector('p.ov-tv-handoff-link').textContent, 'openvibe.live/@bob', 'the page shown now');
        assert.deepStrictEqual(loads, ['tv-qr'], 'ov-qr.js is not loaded twice');
        dlg.close();
        doc.querySelector('button.ov-tv-handoff-btn').click();
        win.on.popstate.forEach((f) => f());
        assert.ok(!dlg.open, 'Back to another page closes it');
    });

    await check('the remote\'s Back is tv-nav.js\'s: it closes the code, focus goes back to Phone, the page stays', async () => {
        const tv = require('../public/js/tv-nav');
        const { doc, win } = fakePage();
        // What tv-nav.js reads of the page: the open dialogs, boxes, and history.
        const proto = doc.createElement('div').constructor.prototype;
        Object.assign(proto, {
            hasAttribute(k) { return k in this.attrs; },
            matches(sel) { return sel === ':modal' ? this.open : false; },
            closest(sel) { return /dialog/.test(sel) && this.tagName === 'DIALOG' ? this : (this.parent ? this.parent.closest(sel) : null); },
            contains(n) { for (let c = n; c; c = c.parent) if (c === this) return true; return false; },
            getBoundingClientRect() { return this.tagName !== 'DIALOG' || this.open ? { left: 0, top: 0, right: 100, bottom: 50, width: 100, height: 50 } : { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; },
            dispatchEvent(ev) { this.fire(ev.type, ev); return !ev.defaultPrevented; },
        });
        const append = proto.appendChild;
        proto.appendChild = function (n) { n.parent = this; return append.call(this, n); };
        doc.querySelectorAll = (sel) => {
            const all = [];
            (function walk(n) { for (const c of n.children) { all.push(c); walk(c); } })(doc.body);
            return /dialog/.test(sel) ? all.filter((n) => n.tagName === 'DIALOG' && (!/\[open\]/.test(sel) || n.open)) : [];
        };
        win.Event = class { constructor(type, o = {}) { this.type = type; this.cancelable = !!o.cancelable; } };
        win.history = { length: 3, back() { win.wentBack = true; } };
        handoff.install(doc);
        const btn = doc.querySelector('button.ov-tv-handoff-btn');
        btn.focus();
        btn.click();
        const dlg = doc.querySelector('dialog.ov-tv-handoff');
        const close = dlg.querySelector('button.ov-tv-handoff-close');
        tv.track(doc, close, btn);   // the focusin that moved focus from Phone into the dialog
        await tick();
        // The key goes to Close, bubbles through the dialog, and reaches tv-nav.js's document listener.
        const e = { key: 'GoBack', keyCode: 0 };
        e.preventDefault = () => { e.defaultPrevented = true; };
        for (const f of dlg.on.keydown || []) f(e);
        tv.onKey(e, doc);
        assert.ok(!dlg.open, 'Back closed the code');
        assert.ok(e.defaultPrevented && !win.wentBack, 'and not the page');
        assert.strictEqual(doc.activeElement, btn, 'focus is back on the Phone button, not lost in the closed dialog');
    });

    await check('a page that rewrites its address while ov-qr.js loads still gets the code for the link it shows', async () => {
        let release;
        const { doc, win } = fakePage({ href: 'https://openvibe.live/broadcast', qr: OVQR });
        win.ov.load = () => new Promise((r) => { release = () => { win.OVQR = OVQR; r(); }; });
        handoff.install(doc);
        doc.querySelector('button.ov-tv-handoff-btn').click();
        win.location.href = 'https://openvibe.live/@ann/studio';   // showStudioAddress()'s replaceState: no popstate
        release();
        await tick();
        const dlg = doc.querySelector('dialog.ov-tv-handoff');
        const link = dlg.querySelector('p.ov-tv-handoff-link').textContent;
        assert.strictEqual(link, 'openvibe.live/broadcast');
        assert.strictEqual(dlg.querySelector('div.ov-tv-handoff-art').innerHTML, handoff.qrMarkup('https://openvibe.live/broadcast', OVQR),
            'the code matches the link under it, not "Making the code…" for good');
    });

    await check('an earlier press that finishes late never draws over a later one', async () => {
        const pending = [];
        const { doc, win } = fakePage({ href: 'https://openvibe.live/@ann' });
        win.ov.load = () => new Promise((r) => pending.push(() => { win.OVQR = OVQR; r(); }));
        handoff.install(doc);
        const btn = doc.querySelector('button.ov-tv-handoff-btn');
        btn.click();
        const dlg = doc.querySelector('dialog.ov-tv-handoff');
        dlg.close();
        win.location.href = 'https://openvibe.live/@bob';
        btn.click();
        pending[1]();
        await tick();
        pending[0]();
        await tick();
        assert.strictEqual(dlg.querySelector('div.ov-tv-handoff-art').innerHTML, handoff.qrMarkup('https://openvibe.live/@bob', OVQR));
        assert.strictEqual(dlg.querySelector('p.ov-tv-handoff-link').textContent, 'openvibe.live/@bob');
    });

    await check('a page that must not be shared says so and draws no code', async () => {
        const { doc, loads } = fakePage({ href: 'https://openvibe.live/agent/ags_s3cret' });
        handoff.install(doc);
        doc.querySelector('button.ov-tv-handoff-btn').click();
        await tick();
        const dlg = doc.querySelector('dialog.ov-tv-handoff');
        assert.strictEqual(dlg.querySelector('div.ov-tv-handoff-art').innerHTML, '');
        assert.match(dlg.querySelector('div.ov-tv-handoff-art').textContent, /cannot be opened on a phone/);
        assert.strictEqual(dlg.querySelector('p.ov-tv-handoff-link').textContent, '');
        assert.deepStrictEqual(loads, []);
    });

    await check('wiring: part of the opt-in tv feature, ov-qr.js from Shared on the first press, no route loads either', () => {
        const reg = JSON.parse(fs.readFileSync(path.join(PUB, 'features.json'), 'utf8'));
        assert.ok(reg.features.tv.js.includes('/js/tv-handoff.js'));
        assert.deepStrictEqual(reg.features['tv-qr'], { js: ['/shared/ov-qr.js'] });
        for (const r of reg.routes) assert.ok(!r.features.includes('tv') && !r.features.includes('tv-qr'), `route ${r.path}`);
        const index = fs.readFileSync(path.join(PUB, 'index.html'), 'utf8');
        assert.ok(!index.includes('tv-handoff.js'), 'not an eager tag');
        const css = fs.readFileSync(path.join(PUB, 'css', 'tv.css'), 'utf8');
        for (const cls of ['.ov-tv-handoff-btn', '.ov-tv-handoff-close']) {
            const rule = css.slice(css.indexOf(`:root.ov-tv ${cls} {`)).split('}')[0];
            assert.match(rule, /min-height: 44px/, `${cls} is a 44 px target`);
        }
        assert.ok(!fs.readFileSync(path.join(PUB, 'js', 'tv-handoff.js'), 'utf8').includes('function matrix'), 'the QR maker is Shared\'s, not a copy');
    });

    console.log(`tv-handoff: ${passed} passed`);
})().catch((e) => { console.error(e); process.exit(1); });

'use strict';
// Content labels (L1, plan 387) with Shared's real ov-labels.js: after a sign-out the last person's own 18+ stream is
// behind the 18+ gate again, on the cards already drawn and on a page drawn again. Live's navbar runs auth: 'external',
// so ov-labels.js keeps the account it saw when it loaded; an owner mark it reads (data-ov-labels-owner) would keep
// calling that stream "theirs" for whoever uses the device next. Live decides whose it is itself (data-ov-labels-by).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { parseHTML } = require('linkedom');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const app = read('public/js/app.js');
const from = app.indexOf('const OV_LABEL_NAMES = ');
const marker = app.indexOf("window.addEventListener('openvibe-auth-changed', () => { try { ovSyncLabelOwners(); }");
assert.ok(from > 0 && marker > from, 'app.js has the label helpers and their sign-in listener');
const helpers = app.slice(from, app.indexOf('\n', marker));
const sharedLabels = read('node_modules/openvibe-shared/ov-labels.js');

function page({ signedInAs }) {
    const { document } = parseHTML('<!doctype html><html><head></head><body><main id="m"></main></body></html>');
    const store = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; };
    const listeners = {};
    const window = {
        addEventListener: (t, f) => { (listeners[t] = listeners[t] || []).push(f); },
        dispatchEvent: (e) => (listeners[e.type] || []).forEach((f) => f(e)),
        // What Live's navbar (ov-navbar-live.js) tells Shared when ov-labels.js loads; it sends no auth event after.
        OpenVibeNavbar: { session: signedInAs ? { token: 't', user: { username: signedInAs, subject_id: `usr_${signedInAs}` } } : { token: null, user: null } },
    };
    const sessionStorage = store();
    // The viewer's label choices, already read this session (ov-labels.js's own cache): 18+ shows, so only the gate acts.
    if (signedInAs) sessionStorage.setItem('ov_label_prefs', JSON.stringify({ subject: `usr_${signedInAs}`, at: Date.now(), prefs: { '18+': 'show' } }));
    const ctx = {
        window, document, sessionStorage, localStorage: store(), console,
        getComputedStyle: () => ({ position: 'relative' }),
        fetch: () => { throw new Error('no network in this test'); },
    };
    vm.createContext(ctx);
    vm.runInContext(`var currentUser = ${JSON.stringify(signedInAs ? { username: signedInAs } : null)};
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
${helpers}
this.live = { ovLabelsAttr, ovMarkLabels, setUser: (u) => { currentUser = u; } };`, ctx);
    vm.runInContext(sharedLabels, ctx);
    assert.ok(window.OVLabels, 'Shared ov-labels.js started');
    const main = document.getElementById('m');
    const carol = { username: 'carol', content_labels: { labels: ['18+'] } };
    const dave = { username: 'dave', is_nsfw: 1 };
    return {
        document,
        draw() {
            main.innerHTML = `<a id="carol"${ctx.live.ovLabelsAttr(carol)}><div data-ov-labels-media></div></a><a id="dave"${ctx.live.ovLabelsAttr(dave)}><div data-ov-labels-media></div></a><div id="player"></div>`;
            ctx.live.ovMarkLabels(document.getElementById('player'), carol, { opened: true });
            window.OVLabels.apply();
        },
        // logout() / a late sign-in: currentUser changes, then onAuthChange() sends openvibe-auth-changed.
        become(user) {
            ctx.live.setUser(user ? { username: user } : null);
            window.dispatchEvent({ type: 'openvibe-auth-changed', detail: { user: user ? { username: user } : null } });
        },
        gated: (id) => String(document.getElementById(id).getAttribute('data-ov-gate') || '').split(',').includes('adult'),
        marked: (id) => document.getElementById(id).hasAttribute('data-ov-labels'),
    };
}

// Carol is signed in when the page and ov-labels.js load: her own 18+ stream is hers, Dave's is behind the gate.
{
    const p = page({ signedInAs: 'carol' });
    p.draw();
    for (const id of ['carol', 'player']) {
        assert.ok(!p.marked(id) && !p.gated(id), `${id}: the streamer's own 18+ stream is not marked or gated for her`);
    }
    assert.ok(p.marked('dave') && p.gated('dave'), 'another streamer\'s 18+ stream is gated');
    assert.strictEqual(p.document.querySelectorAll('[data-ov-labels-owner]').length, 0, 'no owner mark Shared would read with a stale account');

    // She signs out (no reload): the cards and the player already drawn are hers no longer.
    p.become(null);
    for (const id of ['carol', 'player', 'dave']) assert.ok(p.marked(id) && p.gated(id), `${id}: gated again after the sign-out`);
    assert.ok(p.document.getElementById('player').hasAttribute('data-ov-gate-opened'), 'the player asks at once, as on its own page');

    // The same account event again (a retry, a refreshed token): nothing changes.
    p.become(null);
    for (const id of ['carol', 'player', 'dave']) assert.ok(p.marked(id) && p.gated(id), `${id}: still gated after the event came twice`);

    // The page is drawn again signed out (the home re-mounts on the account change).
    p.draw();
    for (const id of ['carol', 'player', 'dave']) assert.ok(p.marked(id) && p.gated(id), `${id}: gated when drawn again signed out`);
}

// Signed out when the page loads, Carol signs in later (a silent sign-in): hers come free, Dave's stay gated.
{
    const p = page({ signedInAs: null });
    p.draw();
    for (const id of ['carol', 'player', 'dave']) assert.ok(p.marked(id) && p.gated(id), `${id}: gated for a signed-out visitor`);
    p.become('carol');
    for (const id of ['carol', 'player']) assert.ok(!p.marked(id) && !p.gated(id), `${id}: free once its streamer signs in`);
    assert.ok(p.marked('dave') && p.gated('dave'), 'another streamer\'s stays gated after the sign-in');
    // Then Dave signs in on the same device instead of Carol: Carol's is gated again, Dave's is his.
    p.become('dave');
    for (const id of ['carol', 'player']) assert.ok(p.marked(id) && p.gated(id), `${id}: gated again for the next account`);
    assert.ok(!p.marked('dave') && !p.gated('dave'), 'the new account\'s own stream is theirs');
}

console.log('labels-signout-shared: sign-out, a repeated event, a redraw, a late sign-in and a switch with Shared\'s ov-labels.js');

'use strict';
// The call bar on every page but Chat (plan card 44, CHAT-UX-02): its Leave hid the bar with the focus inside it, so the
// focus dropped to the body and the next Tab started from the top of the page; and it said "Disconnect" for every room.
// Now a Leave, or a call that ends, with the focus in the bar gives the focus to the page under it, and Leave names the
// room it leaves ("Leave Hangout"), also after a switch.
//   node test/voice-dock-leave.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { parseHTML } = require('linkedom');

const root = path.join(__dirname, '..');
const js = fs.readFileSync(path.join(root, 'public/js/voice-channels.js'), 'utf8');
const fragment = fs.readFileSync(path.join(root, 'public/fragments/chat.html'), 'utf8');
const index = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public/css/features/voice.css'), 'utf8');
const dockHtml = index.slice(index.indexOf('<div id="vc-mini-bar"'), index.indexOf('<!-- vibes.js'));
assert.ok(dockHtml.includes('vc-mini-leave'), 'the call bar is in index.html');

const { window, document } = parseHTML(`<!doctype html><html><body>
<main id="app">
<section id="page-home" class="page active"><a id="home-link" href="/x">A link</a></section>
<section id="page-chat" class="page">${fragment}</section>
</main>
${dockHtml}</body></html>`);

// linkedom keeps no focus: a focused node that is hidden (the bar is display:none after a call) or leaves the page
// gives the focus back to the body, as in a browser.
let focused = null;
const isShown = (el) => { for (let n = el; n && n.style; n = n.parentElement) if (n.style.display === 'none') return false; return true; };
Object.defineProperty(document, 'activeElement', {
    configurable: true,
    get: () => (focused && focused.isConnected && isShown(focused) ? focused : document.body),
});
Object.getPrototypeOf(window.HTMLElement.prototype).focus = function focus() { focused = this; };
window.HTMLElement.prototype.focus = function focus() { focused = this; };

const callState = { joined: false, connecting: false, channelId: null, inputMode: 'open', peers: new Map(), cameraOff: true };
const calls = [];
const ctx = {
    window, document, console, navigator: { mediaDevices: { enumerateDevices: async () => [] } }, clearTimeout, setInterval, clearInterval, callState,
    setTimeout: () => 0, localStorage: { getItem: () => null, setItem: () => {} },
    fetch: async () => ({ ok: true, json: async () => ({ channels: [] }) }),
    toast: () => {}, _saveCallUserSettings: () => {}, _applyLocalAudioGate: () => {}, updateChatModeVoiceOption: () => {},
    _createParticipantTile: (p) => { const el = document.createElement('div'); el.className = 'call-participant-tile'; el.dataset.peerId = String(p.peerId); return el; },
    joinCall: async () => { calls.push(['join', callState.channelId]); callState.connecting = false; callState.joined = true; },
    // call.js: leaveCall (Leave, a kick, the relay gone) redraws the call, which in a voice channel is vcRenderUI.
    leaveCall: () => {
        calls.push(['leave', callState.channelId]);
        callState.joined = false; callState.connecting = false;
        if (callState.vcMode) ctx.vcRenderUI();
    },
};
Object.defineProperty(document, 'readyState', { configurable: true, get: () => 'loading' });   // no boot fetches
vm.createContext(ctx);
vm.runInContext(`${js}\nthis.vc = { vcApplyChannels, vcSelectChannel, vcLeave, vcSetFullCall, vcUpdateMiniBar, vcState };`, ctx);
const { vc } = ctx;
const settle = () => new Promise(setImmediate);
// Nodes are compared, never printed: a failed strictEqual would print the whole page.
const same = (a, b, msg) => assert.ok(a === b, `${msg} (focus on ${a && (a.id || a.className || a.tagName)})`);
const dock = document.getElementById('vc-mini-bar');
const leave = document.getElementById('vc-mini-leave');
const home = document.getElementById('page-home');
const room = (id, name, mode = 'mic') => ({ id, name, mode, participantCount: 0, participants: [] });
const join = async (id) => { vc.vcSelectChannel(id); await settle(); assert.ok(callState.joined && callState.channelId === id, `in ${id}`); };

(async () => {
    assert.ok(leave, 'the bar\'s Leave has an id');
    assert.strictEqual(leave.getAttribute('aria-label'), 'Leave the call', 'before any call it says Leave, not Disconnect');
    vc.vcApplyChannels([room('pub', 'Public', 'cam_optional'), room('hang', 'Hangout')]);

    // On the home page, in a call: the bar shows, and its Leave names the room.
    await join('pub');
    assert.strictEqual(dock.style.display, '', 'the call bar shows off the Chat page');
    assert.strictEqual(leave.getAttribute('aria-label'), 'Leave Public');
    assert.strictEqual(leave.title, 'Leave Public');

    // A switch (an invite takes the same door): Leave names the new room, never the old one.
    await join('hang');
    assert.deepStrictEqual(calls, [['join', 'pub'], ['leave', 'pub'], ['join', 'hang']], 'one call at a time');
    assert.strictEqual(document.getElementById('vc-mini-channel-name').textContent, 'Hangout');
    assert.strictEqual(leave.getAttribute('aria-label'), 'Leave Hangout', 'after a switch Leave names the new room');

    // The room drops out of the list while you are in it (a push, a private room): the bar keeps its name.
    vc.vcApplyChannels([room('pub', 'Public', 'cam_optional')]);
    vc.vcUpdateMiniBar();
    assert.strictEqual(leave.getAttribute('aria-label'), 'Leave Hangout', 'the joined room\'s name stays');
    assert.strictEqual(document.getElementById('vc-mini-channel-name').textContent, 'Hangout');

    // Leave from the keyboard: the bar hides, and the page under it takes the focus, not the body.
    leave.focus();
    vc.vcLeave();
    assert.strictEqual(dock.style.display, 'none', 'the bar hides');
    assert.strictEqual(callState.channelId, null);
    same(document.activeElement, home, 'after Leave the focus is on the page');
    assert.strictEqual(home.getAttribute('tabindex'), '-1', 'the page can hold the focus without joining the Tab order');

    // A call that ends by itself (a kick, the relay gone) with the focus on the bar's Mute: the same.
    vc.vcApplyChannels([room('pub', 'Public', 'cam_optional'), room('hang', 'Hangout')]);
    await join('pub');
    assert.strictEqual(leave.getAttribute('aria-label'), 'Leave Public', 'a new call names its own room');
    document.getElementById('vc-mini-mute').focus();
    ctx.leaveCall();
    assert.strictEqual(dock.style.display, 'none');
    same(document.activeElement, home, 'a call that ended with the focus in the bar gives it to the page');

    // The whole call over the page (the bar grown to the window): Leave closes it and gives the focus to the page.
    await join('hang');
    vc.vcSetFullCall(true);
    assert.match(dock.className, /\bvc-full\b/);
    leave.focus();
    vc.vcLeave();
    assert.doesNotMatch(dock.className, /\bvc-full\b/, 'the whole call closes');
    assert.strictEqual(dock.getAttribute('aria-modal'), 'false');
    same(document.activeElement, home, 'after Leave from the whole call the focus is on the page');

    // A Leave pressed elsewhere (the focus on a link on the page) leaves the focus where it is.
    await join('pub');
    const link = document.getElementById('home-link');
    link.focus();
    vc.vcLeave();
    same(document.activeElement, link, 'the focus stays where it was');
    assert.strictEqual(leave.getAttribute('aria-label'), 'Leave Public', 'the hidden bar is renamed at the next call');
    await join('hang');
    assert.strictEqual(leave.getAttribute('aria-label'), 'Leave Hangout');

    // The bar's buttons are 44 px targets on touch and wrap rather than run off a phone.
    assert.match(css, /@media \(pointer: coarse\) \{\s*\.vc-mini-btn \{ min-width: 44px; min-height: 44px; \}\s*\.vc-mini-controls \{ flex-wrap: wrap; \}/);
    console.log('voice dock leave: all checks passed');
})().catch((err) => { console.error(err); process.exitCode = 1; });

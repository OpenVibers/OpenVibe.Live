'use strict';
// A voice call on /chat from the keyboard (plan card 44, CHAT-UX-02): Join and Leave keep the focus where a keyboard
// user can see it, and so does a switch from one room to another. Before, the chip pressed to join was redrawn without
// the focus, and Leave hid its own panel with the focus inside it: both dropped the focus to the page, and the next Tab
// started again from the top. Leave also said "Disconnect" for every room.
//   node test/voice-call-focus.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { parseHTML } = require('linkedom');

const root = path.join(__dirname, '..');
const js = fs.readFileSync(path.join(root, 'public/js/voice-channels.js'), 'utf8');
const fragment = fs.readFileSync(path.join(root, 'public/fragments/chat.html'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public/css/features/chatpage.css'), 'utf8');

const { window, document } = parseHTML(`<!doctype html><html><body><section id="page-chat" class="page active">${fragment}</section></body></html>`);

// linkedom keeps no focus: the browser's rule here is the one that matters (a focused node that leaves the page, or is
// hidden with its panel, gives the focus back to the body).
let focused = null;
const isShown = (el) => { for (let n = el; n && n.style; n = n.parentElement) if (n.style.display === 'none') return false; return true; };
Object.defineProperty(document, 'activeElement', {
    configurable: true,
    get: () => (focused && focused.isConnected && isShown(focused) ? focused : document.body),
});
Object.getPrototypeOf(window.HTMLElement.prototype).focus = function focus() { focused = this; };
window.HTMLElement.prototype.focus = function focus() { focused = this; };

const callState = { joined: false, connecting: false, channelId: null, inputMode: 'open', peers: new Map() };
const calls = [];
const ctx = {
    window, document, console, navigator: { mediaDevices: { enumerateDevices: async () => [] } }, setTimeout, clearTimeout, setInterval, clearInterval, callState,
    toast: () => {}, _saveCallUserSettings: () => {}, _applyLocalAudioGate: () => {},
    joinCall: async () => { calls.push(['join', callState.channelId]); callState.connecting = false; callState.joined = true; },
    leaveCall: () => { calls.push(['leave', callState.channelId]); callState.joined = false; callState.connecting = false; },
};
Object.defineProperty(document, 'readyState', { configurable: true, get: () => 'loading' });   // no boot fetches
vm.createContext(ctx);
vm.runInContext(`${js}\nthis.vc = { vcApplyChannels, vcSelectChannel, vcLeave, vcState };`, ctx);
const { vc } = ctx;
const settle = () => new Promise(setImmediate);
// Nodes are compared, never printed: a failed strictEqual would print the whole page.
const same = (a, b, msg) => assert.ok(a === b, `${msg} (focus on ${a && (a.id || a.className || a.tagName)})`);
const chip = (id) => document.querySelector(`#vc-channel-list > .vc-channel-item[data-channel-id="${id}"]`);
const leave = document.getElementById('vc-btn-leave');
const panel = document.getElementById('vc-connected-panel');

(async () => {
    vc.vcApplyChannels([
        { id: 'pub', name: 'Public', mode: 'cam_optional', permanent: true, participantCount: 1, participants: [{ peerId: 1, displayName: 'Ana' }] },
        { id: 'hang', name: 'Hangout', mode: 'mic', participantCount: 0, participants: [] },
    ]);
    assert.ok(chip('pub') && chip('hang'), 'both rooms are chips');

    // Join from the keyboard: Enter on the chip. The chip is redrawn as joined and keeps the focus.
    chip('pub').focus();
    chip('pub').onkeydown({ key: 'Enter', preventDefault() {} });
    await settle();
    assert.strictEqual(callState.channelId, 'pub');
    assert.match(chip('pub').className, /\bjoined\b/, 'the chip shows the room you are in');
    same(document.activeElement, chip('pub'), 'after Join the focus stays on the joined room');
    assert.strictEqual(panel.style.display, '', 'the call panel is open');
    assert.strictEqual(leave.getAttribute('aria-label'), 'Leave Public', 'Leave names the room');

    // A server push redraws the joined chip (someone else came in): the focus stays on it.
    vc.vcApplyChannels([
        { id: 'pub', name: 'Public', mode: 'cam_optional', permanent: true, participantCount: 2, participants: [{ peerId: 1, displayName: 'Ana' }, { peerId: 2, displayName: 'Bo' }] },
        { id: 'hang', name: 'Hangout', mode: 'mic', participantCount: 0, participants: [] },
    ]);
    same(document.activeElement, chip('pub'), 'a list update does not take the focus away');

    // Switch rooms from the keyboard: the old call is left first, the new room is joined and holds the focus.
    chip('hang').focus();
    chip('hang').onkeydown({ key: ' ', preventDefault() {} });
    await settle();
    assert.deepStrictEqual(calls, [['join', 'pub'], ['leave', 'pub'], ['join', 'hang']], 'one call at a time: left, then joined');
    assert.strictEqual(callState.channelId, 'hang');
    assert.doesNotMatch(chip('pub').className, /\bjoined\b/, 'the old room is no longer marked');
    assert.match(chip('hang').className, /\bjoined\b/);
    same(document.activeElement, chip('hang'), 'after a switch the focus is on the new room');
    assert.strictEqual(leave.getAttribute('aria-label'), 'Leave Hangout', 'Leave names the new room');
    assert.strictEqual(document.getElementById('vc-btn-camera').style.display, 'none', 'a voice-only room has no camera button');

    // Leave from the keyboard: the panel hides, and the focus goes back to the room's chip, where Join was.
    leave.focus();
    assert.strictEqual(document.activeElement, leave);
    vc.vcLeave();
    assert.strictEqual(panel.style.display, 'none', 'the panel closes');
    assert.strictEqual(callState.channelId, null);
    assert.ok(!document.querySelector('#vc-channel-list > .vc-channel-item.joined'), 'no room still marked as joined');
    same(document.activeElement, chip('hang'), 'after Leave the focus is back on the room left');

    // And Join works again after it, in the first room, by pointer this time.
    chip('pub').onclick();
    await settle();
    assert.strictEqual(callState.channelId, 'pub');
    same(document.activeElement, chip('hang'), 'joining a room by pointer leaves the focus where it was');

    // A Leave that is not from the panel (kicked, or the dock on another page) does not move the focus.
    const create = document.querySelector('.vc-create-btn');
    create.focus();
    vc.vcLeave();
    same(document.activeElement, create, 'the focus stays where it was');

    // Leave looks focused the way a chip does, and is a 44 px target on touch.
    assert.match(css, /\.vc-ctrl-btn:focus-visible \{ outline: 2px solid var\(--accent\); outline-offset: 2px; \}/);
    assert.match(css, /@media \(pointer: coarse\) \{\s*\.vc-ctrl-btn \{ width: 44px; height: 44px; \}/);
    console.log('voice call focus: all checks passed');
})().catch((err) => { console.error(err); process.exitCode = 1; });

'use strict';
// A voice call on /chat from the keyboard (plan card 44, CHAT-UX-02): Join and Leave keep the focus where a keyboard
// user can see it, and so does a switch from one room to another. Before, the chip pressed to join was redrawn without
// the focus, and Leave hid its own panel with the focus inside it: both dropped the focus to the page, and the next Tab
// started again from the top. Leave also said "Disconnect" for every room.
// poll-push-reorder-and-remove: a list update that moves the focused chip (a reorder) or takes its room away kept the
// focus nowhere; it stays on the same room, or goes to its neighbour, or to the + button when the list is empty.
// refusal-outage-switch-retry: a join refused while pending, or stopped because the relay is down, hid the panel with
// the focus in it and could leave the chat in Voice mode; now the focus goes back to the room's Join, everything says
// disconnected, and a retry joins.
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
// A node that leaves the document even for a moment (moved by insertBefore, or removed) loses the focus in a browser.
const dropsFocus = (node) => { if (focused && node && node.contains && node.contains(focused)) focused = null; };
for (let proto = window.HTMLElement.prototype; proto; proto = Object.getPrototypeOf(proto)) {
    for (const name of ['insertBefore', 'appendChild']) {
        if (!Object.prototype.hasOwnProperty.call(proto, name)) continue;
        const orig = proto[name];
        proto[name] = function (node, ...rest) { if (node && node.isConnected) dropsFocus(node); return orig.call(this, node, ...rest); };
    }
    for (const name of ['remove', 'replaceWith']) {
        if (!Object.prototype.hasOwnProperty.call(proto, name)) continue;
        const orig = proto[name];
        proto[name] = function (...args) { dropsFocus(this); return orig.apply(this, args); };
    }
}

const callState = { joined: false, connecting: false, channelId: null, inputMode: 'open', peers: new Map() };
const calls = [];
// The chat page's mode menu (chat.js updateChatModeVoiceOption): Voice can be picked only while in a call, and a call
// that ends sends the chat back to global.
const chat = { mode: 'global', voiceOption: false };
// The fades' timers run when the test says so (no waiting).
const timers = [];
const runTimers = () => { while (timers.length) timers.shift()(); };
// How the next join goes; by default it connects. call.js's joinCall sets connecting at once, and its leaveCall redraws
// the call (_renderCallUI → vcRenderUI in a voice channel).
let joinHow = null;
let pollList = [];
const ctx = {
    window, document, console, navigator: { mediaDevices: { enumerateDevices: async () => [] } }, clearTimeout, setInterval, clearInterval, callState,
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    fetch: async () => ({ ok: true, json: async () => ({ channels: pollList }) }),
    toast: () => {}, _saveCallUserSettings: () => {}, _applyLocalAudioGate: () => {},
    updateChatModeVoiceOption: (enabled) => { chat.voiceOption = enabled; if (!enabled && chat.mode === 'voice') chat.mode = 'global'; },
    joinCall: async () => {
        calls.push(['join', callState.channelId]);
        callState.connecting = true;
        const how = joinHow; joinHow = null;
        if (how) return how();
        callState.connecting = false; callState.joined = true;
    },
    leaveCall: () => {
        calls.push(['leave', callState.channelId]);
        callState.joined = false; callState.connecting = false;
        if (callState.vcMode) ctx.vcRenderUI();
    },
};
Object.defineProperty(document, 'readyState', { configurable: true, get: () => 'loading' });   // no boot fetches
vm.createContext(ctx);
vm.runInContext(`${js}\nthis.vc = { vcApplyChannels, vcFetchChannels, vcSelectChannel, vcLeave, vcState };`, ctx);
const { vc } = ctx;
const settle = () => new Promise(setImmediate);
// Nodes are compared, never printed: a failed strictEqual would print the whole page.
const same = (a, b, msg) => assert.ok(a === b, `${msg} (focus on ${a && (a.id || a.className || a.tagName)})`);
const chip = (id) => document.querySelector(`#vc-channel-list > .vc-channel-item[data-channel-id="${id}"]:not(.is-leaving)`);
const order = () => [...document.querySelectorAll('#vc-channel-list > .vc-channel-item:not(.is-leaving)')].map((el) => el.dataset.channelId);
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

    // ── poll-push-reorder-and-remove ──
    const room = (id, name, n = 0) => ({ id, name, mode: 'mic', participantCount: n, participants: [] });
    vc.vcApplyChannels([room('pub', 'Public'), room('hang', 'Hangout'), room('game', 'Games')]);
    runTimers();
    chip('hang').focus();
    // A push reorders the rooms and moves the focused chip: the focus stays on the same room.
    vc.vcApplyChannels([room('game', 'Games', 3), room('hang', 'Hangout'), room('pub', 'Public')]);
    assert.deepStrictEqual(order(), ['game', 'hang', 'pub']);
    same(document.activeElement, chip('hang'), 'a push that reorders keeps the focus on the same room');
    // The poll does the same, with the focused room redrawn and moved at once.
    pollList = [room('hang', 'Hangout', 1), room('game', 'Games', 3), room('pub', 'Public')];
    await vc.vcFetchChannels();
    assert.deepStrictEqual(order(), ['hang', 'game', 'pub']);
    same(document.activeElement, chip('hang'), 'a poll that redraws and reorders keeps the focus on the same room');
    // The focused room goes away: the focus goes to the chip now in its place, not to the one fading out.
    vc.vcApplyChannels([room('game', 'Games', 3), room('pub', 'Public')]);
    same(document.activeElement, chip('game'), 'a removed room gives the focus to its neighbour');
    // The last room in the list goes: the focus goes to the one before it.
    chip('pub').focus();
    vc.vcApplyChannels([room('game', 'Games', 3)]);
    same(document.activeElement, chip('game'), 'the last room removed gives the focus to the one before');
    // No room left: the button that creates one.
    vc.vcApplyChannels([]);
    same(document.activeElement, create, 'an empty list gives the focus to the + button');
    // A room that comes back while its chip is still fading out gets a live chip, which the fade does not take away.
    vc.vcApplyChannels([room('game', 'Games', 3)]);
    assert.ok(chip('game'), 'the room that came back has a chip that is not fading');
    runTimers();
    assert.deepStrictEqual(order(), ['game'], 'the fade removed only the old chip');
    assert.ok(chip('game').style.pointerEvents !== 'none', 'the room is clickable');

    // ── refusal-outage-switch-retry ──
    vc.vcApplyChannels([room('pub', 'Public'), room('hang', 'Hangout')]);
    runTimers();
    const status = () => document.querySelector('#vc-connected-panel .vc-connected-badge').className;
    const disconnected = (msg) => {
        assert.strictEqual(panel.style.display, 'none', `${msg}: the panel is closed`);
        assert.strictEqual(callState.vcMode, false, `${msg}: not in voice-channel mode`);
        assert.strictEqual(callState.channelId, null, `${msg}: no channel`);
        assert.strictEqual(callState.connecting, false, `${msg}: not connecting`);
        assert.match(status(), /is-idle/, `${msg}: the status says idle`);
        assert.strictEqual(chat.mode, 'global', `${msg}: the chat is not left in Voice mode`);
        assert.strictEqual(chat.voiceOption, false, `${msg}: Voice cannot be picked`);
        assert.ok(!document.querySelector('#vc-channel-list > .vc-channel-item.joined'), `${msg}: no room marked joined`);
    };
    const inRoom = async (id) => {
        chip(id).focus();
        chip(id).onkeydown({ key: 'Enter', preventDefault() {} });
        await settle();
        assert.ok(callState.joined && callState.channelId === id, `in ${id}`);
        chat.mode = 'voice'; // the viewer talks in the room's chat
    };

    // In Public, switch to Hangout from the keyboard; the relay is down (call.js: no ICE list → leaveCall, and joinCall
    // returns as if it had worked).
    await inRoom('pub');
    joinHow = async () => { ctx.leaveCall(); };
    chip('hang').focus();
    chip('hang').onkeydown({ key: 'Enter', preventDefault() {} });
    await settle();
    disconnected('relay down on a switch');
    same(document.activeElement, chip('hang'), 'the focus is on the room tried');
    assert.match(chip('hang').getAttribute('aria-label'), /^Join Hangout/, 'and it offers Join');

    // A join still pending when the relay turns out to be down, with the focus moved into the panel meanwhile.
    let release;
    joinHow = () => new Promise((resolve) => { release = () => { ctx.leaveCall(); resolve(); }; });
    chip('hang').focus();
    chip('hang').onkeydown({ key: 'Enter', preventDefault() {} });
    await settle();
    assert.strictEqual(panel.style.display, '', 'the panel opens while connecting');
    leave.focus();
    release();
    await settle();
    disconnected('relay down while pending');
    same(document.activeElement, chip('hang'), 'the focus goes back to the room\'s Join, not to the page');

    // A join that fails outright (joinCall throws while connecting) from a switch: nothing stays half-open.
    await inRoom('pub');
    joinHow = async () => { throw new Error('refused'); };
    chip('hang').focus();
    chip('hang').onkeydown({ key: 'Enter', preventDefault() {} });
    await settle();
    disconnected('a join that throws');
    same(document.activeElement, chip('hang'), 'the focus is on the room tried');

    // The server refuses a pending join (call.js: an error before welcome → vcLeave) with the focus in the panel.
    joinHow = () => new Promise(() => {});   // waits for the welcome
    chip('hang').focus();
    chip('hang').onkeydown({ key: 'Enter', preventDefault() {} });
    await settle();
    document.getElementById('vc-btn-mute').focus();
    vc.vcLeave();
    disconnected('refused while pending');
    same(document.activeElement, chip('hang'), 'the focus goes back to the room\'s Join');

    // A kick or a call that ends while in the room (leaveCall from call.js), the focus in the panel.
    await inRoom('pub');
    leave.focus();
    ctx.leaveCall();
    disconnected('the call ended');
    same(document.activeElement, chip('pub'), 'the focus goes back to the room\'s Join');

    // And a retry joins.
    chip('hang').focus();
    chip('hang').onkeydown({ key: 'Enter', preventDefault() {} });
    await settle();
    assert.ok(callState.joined && callState.channelId === 'hang', 'a retry joins');
    assert.strictEqual(panel.style.display, '', 'the panel is open');
    assert.match(status(), /is-connecting|is-connected/);
    assert.strictEqual(chat.voiceOption, true, 'Voice can be picked again');
    same(document.activeElement, chip('hang'), 'the focus is on the joined room');

    // Leave looks focused the way a chip does, and is a 44 px target on touch.
    assert.match(css, /\.vc-ctrl-btn:focus-visible \{ outline: 2px solid var\(--accent\); outline-offset: 2px; \}/);
    assert.match(css, /@media \(pointer: coarse\) \{\s*\.vc-ctrl-btn \{ width: 44px; height: 44px; \}/);
    console.log('voice call focus: all checks passed');
})().catch((err) => { console.error(err); process.exitCode = 1; });

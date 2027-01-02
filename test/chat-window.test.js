'use strict';
// The floating Global Chat window (public/js/chat-window.js): OpenVibe.Chat's own page in it, for an anon too, and
// Live's own list wherever the frame does not work.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

const el = (cls = '') => {
    const classes = new Set(cls.split(' ').filter(Boolean));
    const e = { style: { setProperty: (k, v) => e.said.push([k, v]) }, said: [], kids: [], isConnected: false, classList: { add: (...c) => c.forEach((x) => classes.add(x)), remove: (...c) => c.forEach((x) => classes.delete(x)), contains: (c) => classes.has(c), toggle: (c, on) => (on ? classes.add(c) : classes.delete(c), on) },
        appendChild(k) { e.kids.push(k); k.isConnected = true; k.up = e; return k; }, remove() { e.isConnected = false; if (e.up) e.up.kids = e.up.kids.filter((x) => x !== e); }, querySelector: () => null };
    return e;
};
function page({ ends = false, viewport, innerHeight } = {}) {
    const body = el('fcw-body'), widget = el(), heard = {}, went = [], mounts = [];
    widget.querySelector = (s) => (s === '.fcw-body' ? body : null);
    const frame = { contentWindow: { posted: [], postMessage(m, o) { this.posted.push([m, o]); } } };
    const root = { document: { getElementById: (id) => (id === 'floating-chat-widget' ? widget : null), createElement: () => el() },
        addEventListener: (n, fn) => { heard[n] = fn; }, removeEventListener: (n) => { delete heard[n]; },
        OpenVibeChatEmbed: { mount(host, o) { const h = { frame, gone: 0, destroy() { h.gone++; } }; mounts.push({ host, o, h }); return h; } }, visualViewport: viewport, innerHeight };
    new Function('window', 'getStoredAuthToken', 'doLogin', 'fcwMinimize', 'navigate', '_chatHopWouldEndBroadcast', 'toast', 'console', read('public/js/chat-window.js'))(
        root, () => 'person-token', () => went.push('login'), () => went.push('minimized'), (p) => went.push(p), () => ends, (t) => went.push(['toast', t]), { info() {} });
    return { root, widget, body, heard, went, mounts, frame, chat: root.OVLiveChatWindow };
}

{
    const p = page();
    assert.strictEqual(p.chat.mount(), true);
    assert.strictEqual(p.chat.mount(), true);
    assert.strictEqual(p.mounts.length, 1, 'opened twice: one frame');
    const { o } = p.mounts[0];
    assert.deepStrictEqual([o.base, o.path, o.shell, o.token()], ['https://openvibe.chat', '/', 'channel', 'person-token']);
    assert.ok(p.widget.classList.contains('is-chat-app') && !p.widget.classList.contains('is-chat-ready'));
    o.onReady(); assert.ok(p.widget.classList.contains('is-chat-ready'));
    o.onEscape(); assert.deepStrictEqual(p.went, ['minimized']);

    const say = (data, over = {}) => p.heard.message({ origin: 'https://openvibe.chat', source: p.frame.contentWindow, data, ...over });
    say({ type: 'ov-chat-hello' });
    assert.deepStrictEqual(p.frame.contentWindow.posted, [[{ type: 'ov-chat-capabilities', navigate: true }, 'https://openvibe.chat']]);
    say({ type: 'ov-chat-navigate', href: 'https://openvibe.live/@maticus' }, { origin: 'https://evil.example' });
    say({ type: 'ov-chat-navigate', href: 'https://openvibe.live/@maticus' }, { source: {} });
    say({ type: 'ov-chat-navigate', href: 'https://evil.example/@maticus' });
    say({ type: 'ov-chat-navigate', href: 'javascript:alert(1)' });
    say({ type: 'ov-chat-navigate', href: 'https://openvibe.live/admin' });
    assert.strictEqual(p.went.length, 1, 'only a Live channel, only from the frame');
    say({ type: 'ov-chat-navigate', href: 'https://openvibe.live/@maticus' });
    assert.strictEqual(p.went[1], '/@maticus', 'opens in this page, which keeps the window');

    p.heard['openvibe-auth-changed']();
    assert.deepStrictEqual([p.mounts.length, p.mounts[0].h.gone, p.body.kids.length], [2, 1, 1], 'another account: a new frame in the place of the old one');
}
{
    const p = page();
    p.chat.mount();
    p.mounts[0].o.onFallback('no answer');
    assert.ok(!p.widget.classList.contains('is-chat-app') && !p.body.kids.length && !p.heard.message, 'Live\'s own list is back');
    assert.strictEqual(p.chat.mount(), false, 'and is not taken away again on the next opening');
    p.mounts[0].o.onReady(); assert.ok(!p.widget.classList.contains('is-chat-ready'), 'nor by a page that came up late');
    assert.ok(!p.mounts[0].o.keepRoom, 'a browser that keeps no sign-in in a frame gets Live\'s list, not a room to read only');
}
{
    // A phone's keyboard: the window learns the height it leaves; a page zoomed by hand does not count as one.
    const v = { height: 321.4, scale: 1, addEventListener: (n, fn) => { v.on = fn; }, removeEventListener: (n, fn) => { if (v.on === fn) v.on = null; } };
    const p = page({ viewport: v, innerHeight: 321 }), keyboard = () => p.widget.classList.contains('is-keyboard');
    assert.strictEqual(typeof v.on, 'function', 'listens from the start, before any frame');
    p.chat.mount();
    assert.ok(!keyboard(), 'a low window with no keyboard keeps where it was dragged');
    v.height = 300; v.on(); assert.ok(!keyboard(), 'a browser bar is not a keyboard');
    v.height = 150; v.on(); assert.ok(keyboard(), 'a keyboard: the window stays above it');
    v.scale = 2; v.height = 75; v.on(); assert.ok(keyboard(), 'a zoom changes nothing');
    assert.deepStrictEqual(p.widget.said.filter((x, i, a) => !i || x[1] !== a[i - 1][1]), [['--fcw-vh', '321px'], ['--fcw-vh', '300px'], ['--fcw-vh', '150px']]);
    p.chat.unmount(); assert.strictEqual(typeof v.on, 'function', 'Live\'s own list, back after the frame, still follows the keyboard');
    v.scale = 1; v.height = 321; v.on(); assert.ok(!keyboard(), 'the keyboard gone: the window is free again');
}
{
    const p = page({ ends: true });
    p.chat.mount();
    p.heard.message({ origin: 'https://openvibe.chat', source: p.frame.contentWindow, data: { type: 'ov-chat-navigate', href: 'https://openvibe.live/@maticus' } });
    assert.ok(Array.isArray(p.went[0]) && /live in this tab/.test(p.went[0][1]) && p.went.length === 1, 'a broadcast in this tab is not ended by a link');
}
{
    const f = JSON.parse(read('public/features.json')).features.chatWindow;
    assert.deepStrictEqual(f.js, ['/shared/ov-chat-embed.js', '/js/chat-window.js']);
    const chat = read('public/js/chat.js'), toggle = chat.slice(chat.indexOf('function fcwToggle()'), chat.indexOf('function fcwMinimize()'));
    assert.match(toggle, /\n        ov\.load\('chatWindow'\)/, 'loaded when the window opens, whoever opens it');
    assert.ok(!/chat-window|ov-chat-embed/.test(read('public/index.html')), 'no page pays for it before');
}
console.log('chat window: all checks passed');

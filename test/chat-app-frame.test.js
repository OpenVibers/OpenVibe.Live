/**
 * /chat is OpenVibe.Chat's own app in a frame, with Live's voice channels above it (public/js/app-chatpage.js
 * _chatAppMount; the owner, 2026-12-11: "Just use openvibe.chat … On openvibe.live, you should use the same freaking
 * thing, but also have a voice channel at the top"):
 *   - the frame opens Chat's /embed/app, and Live's own chat stays hidden and unconnected;
 *   - the person's token goes only to Chat's origin, only when the frame itself says hello;
 *   - a frame that cannot keep the sign-in, or never answers, gives way to Live's own chat;
 *   - ?classic=1 keeps Live's own chat.
 *
 *   node test/chat-app-frame.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-chatpage.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'features', 'chatpage.css'), 'utf8');

/** Just enough DOM for the chat page's frame code. */
function el(tag) {
    const node = {
        tagName: tag.toUpperCase(), children: [], parentElement: null, attrs: {}, hidden: false, textContent: '', isConnected: false,
        classList: {
            set: new Set(),
            add(c) { this.set.add(c); }, remove(c) { this.set.delete(c); }, contains(c) { return this.set.has(c); },
        },
        setAttribute(k, v) { this.attrs[k] = String(v); },
        append(...kids) { for (const k of kids) { k.parentElement = this; k.isConnected = this.isConnected; this.children.push(k); } },
        insertBefore(k, ref) { k.parentElement = this; k.isConnected = this.isConnected; const i = this.children.indexOf(ref); this.children.splice(i < 0 ? this.children.length : i, 0, k); },
        remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((c) => c !== this); this.parentElement = null; this.isConnected = false; },
        querySelector(sel) {
            const cls = sel.replace(/^.*\./, '');
            const walk = (n) => { for (const c of n.children) { if (c.classList.contains(cls)) return c; const f = walk(c); if (f) return f; } return null; };
            return walk(this);
        },
    };
    Object.defineProperty(node, 'className', { get() { return [...node.classList.set].join(' '); }, set(v) { node.classList.set = new Set(String(v).split(/\s+/).filter(Boolean)); } });
    return node;
}

function setup({ search = '', token = 'tok.en.1' } = {}) {
    const layout = el('div'); layout.className = 'chat-voice-layout'; layout.isConnected = true;
    const voice = el('div'); voice.className = 'vc-sidebar';
    const main = el('div'); main.className = 'global-chat-main';
    layout.append(voice, main);
    const posted = [];
    const listeners = {};
    const timers = [];
    const calls = { initChat: 0, ai: 0 };
    const navs = [];
    const frameWin = { postMessage: (msg, origin) => posted.push({ msg, origin }) };
    const document = {
        querySelector: (sel) => (sel === '#page-chat .chat-voice-layout' ? layout : null),
        createElement: (tag) => {
            const n = el(tag);
            if (tag === 'iframe') n.contentWindow = frameWin;
            return n;
        },
    };
    const location = { search, assign: (p) => navs.push(p) };
    const window = {
        addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); },
        location,
    };
    const ctx = vm.createContext({
        window, document, location, URL, console: { info() {}, log() {}, warn() {}, error() {} },
        getStoredAuthToken: () => token,
        withChatUi: (fn) => fn(),
        initChat: () => { calls.initChat++; },
        api: async () => ({}),
        setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
        clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].cleared = true; },
        setInterval: () => 0, clearInterval: () => {},
    });
    vm.runInContext(src, ctx);
    // The AI strip's poll is not what this test is about.
    ctx.loadGlobalChatAi = () => { calls.ai++; };
    return { ctx, layout, main, posted, listeners, timers, calls, frameWin, navs, fire: (type, e) => (listeners[type] || []).forEach((fn) => fn(e)) };
}

// The frame opens Chat's app; Live's chat stays hidden and unconnected.
{
    const t = setup();
    t.ctx.loadChatPage();
    const wrap = t.layout.children.find((c) => c.classList.contains('chat-app-frame'));
    assert.ok(wrap, 'the frame is in the page');
    const frame = wrap.children.find((c) => c.tagName === 'IFRAME');
    assert.strictEqual(frame.src, 'https://openvibe.chat/embed/app?path=%2F');
    assert.match(frame.attrs.allow, /microphone/, 'calls inside Chat can use the microphone');
    assert.ok(t.layout.classList.contains('is-app'));
    assert.strictEqual(t.main.hidden, true);
    assert.strictEqual(t.calls.initChat, 0, "Live's own chat is not connected");
    assert.ok(t.layout.children.indexOf(wrap) > t.layout.children.findIndex((c) => c.classList.contains('vc-sidebar')), 'the voice channels stay above it');
    t.ctx.loadChatPage();
    assert.strictEqual(t.layout.children.filter((c) => c.classList.contains('chat-app-frame')).length, 1, 'coming back does not add a second frame');
    console.log('✅ /chat opens OpenVibe.Chat in a frame under the voice channels; Live chat stays unconnected');

    // The token: only to Chat's origin, only to the frame itself.
    t.fire('message', { origin: 'https://evil.example', source: t.frameWin, data: { type: 'ov-chat-hello' } });
    t.fire('message', { origin: 'https://openvibe.chat', source: {}, data: { type: 'ov-chat-hello' } });
    assert.strictEqual(t.posted.length, 0, 'another site, or another window, gets nothing');
    t.fire('message', { origin: 'https://openvibe.chat', source: t.frameWin, data: { type: 'ov-chat-hello' } });
    const tokenMsg = t.posted.find((m) => m.msg.type === 'ov-chat-token');
    assert.strictEqual(JSON.stringify(tokenMsg), JSON.stringify({ msg: { type: 'ov-chat-token', token: 'tok.en.1' }, origin: 'https://openvibe.chat' }));
    const capMsg = t.posted.find((m) => m.msg.type === 'ov-chat-capabilities');
    assert.strictEqual(JSON.stringify(capMsg), JSON.stringify({ msg: { type: 'ov-chat-capabilities', navigate: true }, origin: 'https://openvibe.chat' }));
    assert.strictEqual(t.posted.length, 2, 'the token and the navigation capability, nothing else');
    assert.ok(t.posted.every((m) => m.origin === 'https://openvibe.chat'), 'only to Chat’s origin');
    t.fire('message', { origin: 'https://openvibe.chat', source: t.frameWin, data: { type: 'ov-chat-ready', signed_in: true } });
    assert.ok(!wrap.classList.contains('is-ready'), 'the sign-in step stays out of sight');
    t.fire('message', { origin: 'https://openvibe.chat', source: t.frameWin, data: { type: 'ov-chat-hello', path: '/' } });
    assert.ok(wrap.classList.contains('is-ready'), "Chat's own page fades in");
    assert.strictEqual(t.calls.initChat, 0);
    console.log('✅ the token goes only to openvibe.chat, only when the frame itself asks');
}

// 12-16 (the owner: "feels less like an iframe and lazily thrown in … more built into the site and page"): the frame gets
// this page's look before the token, only Chat's origin, only the theme's colours; it has no box of its own.
{
    const t = setup();
    const root = { classList: { contains: () => false } };
    t.ctx.document.documentElement = root;
    const values = { '--bg-primary': '#0b1220', '--accent': 'rgb(45, 212, 191)', '--border': 'rgba(255,255,255,.08)', '--secret': 'nope' };
    t.ctx.getComputedStyle = () => ({ colorScheme: 'dark', getPropertyValue: (k) => values[k] || '' });
    t.ctx.loadChatPage();
    t.fire('message', { origin: 'https://openvibe.chat', source: t.frameWin, data: { type: 'ov-chat-hello', path: '/embed/app' } });
    assert.strictEqual(t.posted.length, 3);
    const look = t.posted[0];
    assert.strictEqual(look.origin, 'https://openvibe.chat');
    assert.strictEqual(look.msg.type, 'ov-chat-theme', 'the look first');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(look.msg.vars)), { '--bg-primary': '#0b1220', '--border': 'rgba(255,255,255,.08)', '--border-color': 'rgba(255,255,255,.08)', '--accent': 'rgb(45, 212, 191)' }, 'the theme colours only');
    assert.strictEqual(look.msg.scheme, 'dark');
    assert.strictEqual(look.msg.blend, true, "this page's background shows through");
    assert.strictEqual(t.posted[1].msg.type, 'ov-chat-token');
    assert.strictEqual(JSON.stringify(t.posted[2].msg), JSON.stringify({ type: 'ov-chat-capabilities', navigate: true }), 'then the navigation capability');
    const wrap = t.layout.children.find((c) => c.classList.contains('chat-app-frame'));
    assert.ok(!wrap.classList.contains('is-ready'), 'the sign-in step is not shown');
    assert.match(css, /\.chat-app-frame \{[^}]*border: 0; border-radius: 0; background: none; \}/, 'no box');
    assert.match(css, /\.chat-app-frame iframe \{[^}]*opacity: 0;/);
    assert.match(css, /\.chat-app-frame\.is-ready iframe \{ opacity: 1; \}/);
    const wait = wrap.children.find((c) => c.classList.contains('chat-app-wait'));
    assert.ok(wait.children.some((c) => c.classList.contains('ov-mark')), 'the mark waits');
    console.log("✅ the frame takes this page's look and has no box of its own");
}

// An embedded link to a Live channel changes the top-level page, unless this tab is broadcasting.
{
    const t = setup();
    t.ctx.loadChatPage();
    const toasts = [];
    t.ctx.toast = (m) => toasts.push(m);
    const link = (href) => ({ origin: 'https://openvibe.chat', source: t.frameWin, data: { type: 'ov-chat-navigate', href } });
    t.fire('message', { origin: 'https://evil.example', source: t.frameWin, data: { type: 'ov-chat-navigate', href: 'https://openvibe.live/@alex/irl' } });
    t.fire('message', { origin: 'https://openvibe.chat', source: {}, data: { type: 'ov-chat-navigate', href: 'https://openvibe.live/@alex/irl' } });
    assert.deepStrictEqual(t.navs, [], 'another site, or another window, cannot navigate');
    t.fire('message', link('https://openvibe.live/@alex/irl'));
    assert.deepStrictEqual(t.navs, ['/@alex/irl'], 'the channel path is navigated at the top level');
    t.fire('message', link('https://openvibe.live/@alex/irl?stream=42'));
    t.fire('message', link('https://openvibe.live/@alex/irl#about'));
    assert.deepStrictEqual(t.navs, ['/@alex/irl', '/@alex/irl?stream=42', '/@alex/irl#about'], 'the query and fragment are kept');
    const beforeBlocked = t.navs.slice();
    t.fire('message', link('https://evil.example/@alex'));
    t.fire('message', link('https://openvibe.live/not-a-channel'));
    assert.deepStrictEqual(t.navs, beforeBlocked, 'only a plain Live channel path navigates');
    t.ctx._chatHopWouldEndBroadcast = () => true;
    t.fire('message', link('https://openvibe.live/@alex/irl'));
    assert.deepStrictEqual(t.navs, beforeBlocked, 'a live broadcast is not ended by an embedded link');
    assert.strictEqual(toasts.length, 1, 'the reason is shown');
    console.log('✅ an embedded Live link changes the top-level page, and never during a broadcast');
}

// "Sign in" inside Chat is Live's own sign-in.
{
    const t = setup({ token: null });
    let logins = 0;
    t.ctx.doLogin = () => { logins++; };
    t.ctx.loadChatPage();
    t.fire('message', { origin: 'https://evil.example', source: t.frameWin, data: { type: 'ov-chat-signin' } });
    assert.strictEqual(logins, 0, 'only Chat may ask');
    t.fire('message', { origin: 'https://openvibe.chat', source: t.frameWin, data: { type: 'ov-chat-signin' } });
    assert.strictEqual(logins, 1);
    console.log("✅ Chat's Sign in is Live's own sign-in");
}

// A frame that cannot keep the sign-in (no cookie in a frame): Live's own chat.
{
    const t = setup();
    t.ctx.loadChatPage();
    t.fire('message', { origin: 'https://openvibe.chat', source: t.frameWin, data: { type: 'ov-chat-hello' } });
    t.fire('message', { origin: 'https://openvibe.chat', source: t.frameWin, data: { type: 'ov-chat-ready', signed_in: false } });
    assert.ok(!t.layout.children.some((c) => c.classList.contains('chat-app-frame')), 'the frame is gone');
    assert.ok(!t.layout.classList.contains('is-app'));
    assert.strictEqual(t.main.hidden, false);
    assert.strictEqual(t.calls.initChat, 1, "Live's own chat connects instead");
    t.ctx.loadChatPage();
    assert.strictEqual(t.calls.initChat, 2, 'and stays the chat on this visit');
    console.log('✅ a frame that keeps no sign-in gives way to Live chat');
}

// Signed out: the frame opens read-only and stays.
{
    const t = setup({ token: null });
    t.ctx.loadChatPage();
    t.fire('message', { origin: 'https://openvibe.chat', source: t.frameWin, data: { type: 'ov-chat-hello' } });
    assert.strictEqual(JSON.stringify(t.posted[0].msg), JSON.stringify({ type: 'ov-chat-token', token: null }));
    t.fire('message', { origin: 'https://openvibe.chat', source: t.frameWin, data: { type: 'ov-chat-ready', signed_in: false } });
    assert.ok(t.layout.classList.contains('is-app'), 'signed out, Chat is still the chat (Global is public to read)');
    console.log('✅ signed out: Chat opens to read, no fallback');
}

// No answer at all: Live's own chat after the wait.
{
    const t = setup();
    t.ctx.loadChatPage();
    const wait = t.timers.find((x) => x.ms === 12000);
    assert.ok(wait, 'a 12 s wait for the hello');
    wait.fn();
    assert.strictEqual(t.calls.initChat, 1);
    assert.strictEqual(t.main.hidden, false);
    console.log('✅ a frame that never answers gives way to Live chat after 12 s');
}

// ?classic=1 keeps Live's own chat.
{
    const t = setup({ search: '?classic=1' });
    t.ctx.loadChatPage();
    assert.strictEqual(t.calls.initChat, 1);
    assert.ok(!t.layout.classList.contains('is-app'));
    console.log('✅ ?classic=1 keeps Live chat');
}

// The layout: voice channels as a strip above the frame, the frame fills the rest.
assert.match(css, /\.chat-voice-layout\.is-app \{ flex-direction: column;/);
assert.match(css, /\.chat-voice-layout\.is-app \.vc-channel-list \{[^}]*overflow-x: auto;[^}]*overflow-y: hidden;/);
assert.match(css, /\.chat-app-frame \{[^}]*flex: 1 1 auto;[^}]*min-height: 0;/);
// Live's own chat is display: flex, which beats [hidden]: the app layout hides it by class (12-11: it squeezed the frame).
assert.match(css, /\.chat-voice-layout\.is-app > \.global-chat-main \{ display: none; \}/);
console.log('✅ the voice channels are a strip above the frame, which fills the rest');

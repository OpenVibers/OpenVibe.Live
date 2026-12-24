'use strict';

/** /chat uses the actual pinned Shared embed, with only the Live link and layout policy in this app. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..');
const shared = path.dirname(require.resolve('openvibe-shared/frame'));
const src = fs.readFileSync(path.join(root, 'public/js/app-chatpage.js'), 'utf8');
const embed = fs.readFileSync(path.join(shared, 'ov-chat-embed.js'), 'utf8');
const style = fs.readFileSync(path.join(root, 'public/css/features/chatpage.css'), 'utf8');

function el(tag) {
    const events = new Map();
    const n = {
        tagName: tag.toUpperCase(), children: [], parentElement: null, attrs: {}, hidden: false, isConnected: false,
        classList: { values: new Set(), add(c) { this.values.add(c); }, remove(c) { this.values.delete(c); }, contains(c) { return this.values.has(c); } },
        setAttribute(k, v) { this.attrs[k] = String(v); },
        getAttribute(k) { return this.attrs[k] || null; },
        removeAttribute(k) { delete this.attrs[k]; },
        contains(node) { return node === this || this.children.some(child => child.contains(node)); },
        addEventListener(type, fn) { if (!events.has(type)) events.set(type, new Set()); events.get(type).add(fn); },
        removeEventListener(type, fn) { events.get(type)?.delete(fn); },
        dispatchEvent(event) { for (const fn of events.get(event.type) || []) fn.call(this, event); return !event.defaultPrevented; },
        append(...kids) { for (const k of kids) this.appendChild(k); },
        appendChild(k) { k.parentElement = this; k.isConnected = this.isConnected; this.children.push(k); return k; },
        insertBefore(k, ref) { k.parentElement = this; k.isConnected = this.isConnected; this.children.splice(this.children.indexOf(ref), 0, k); },
        remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(c => c !== this); this.parentElement = null; this.isConnected = false; },
        querySelector(sel) {
            const cls = sel.startsWith('.') ? sel.slice(1) : '';
            const check = node => cls ? node.classList.contains(cls) : node.tagName === sel.toUpperCase();
            for (const c of this.children) {
                if (check(c)) return c;
                const match = c.querySelector(sel); if (match) return match;
            }
            return null;
        },
    };
    Object.defineProperty(n, 'className', { set(v) { this.classList.values = new Set(v.split(/\s+/)); } });
    return n;
}
const origin = 'https://openvibe.chat';
const settle = () => new Promise(setImmediate);
function setup({ search = '', token = 'fixture-person-a', includeEmbed = true } = {}) {
    const layout = el('div'); layout.isConnected = true;
    const voice = el('aside'); voice.className = 'vc-sidebar';
    const main = el('div'); main.className = 'global-chat-main';
    layout.append(voice, main);
    const posts = [], timers = new Map(), intervals = new Map(), listeners = new Map(), navigations = [], toasts = [];
    const calls = { classic: 0, ai: 0, login: 0 };
    const html = el('html'); const head = el('head');
    const page = el('section'); page.className = 'page active';
    const document = {
        documentElement: html, head, currentScript: { src: 'https://openvibe.live/shared/ov-chat-embed.js?v=example' },
        getElementById: id => (id === 'page-chat' ? page : head.children.find(el => el.id === id)),
        querySelector: sel => sel === '#page-chat .chat-voice-layout' ? layout : null,
        createElement: tag => {
            const n = el(tag);
            if (tag === 'iframe') n.contentWindow = { postMessage: (msg, to) => posts.push({ msg, to, frame: n }) };
            return n;
        },
    };
    const location = { search, assign: href => navigations.push(href) };
    const values = { '--bg-primary': '#0b1220', '--accent': 'rgb(45, 212, 191)', '--border': '#333', '--secret': 'not-shared' };
    const window = {
        document, location,
        getComputedStyle: () => ({ colorScheme: 'dark', getPropertyValue: k => values[k] || '' }),
        addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
        removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    };
    let seq = 0;
    const ctx = vm.createContext({
        window, document, location, URL, console: { info() {} }, getStoredAuthToken: () => token,
        withChatUi: fn => fn(), initChat: () => { calls.classic++; }, doLogin: () => { calls.login++; }, toast: m => toasts.push(m),
        setTimeout(fn, ms) { timers.set(++seq, { fn, ms }); return seq; },
        clearTimeout: id => timers.delete(id),
        setInterval(fn, ms) { intervals.set(++seq, { fn, ms }); return seq; },
        clearInterval: id => intervals.delete(id),
    });
    if (includeEmbed) vm.runInContext(embed, ctx, { filename: 'shared/ov-chat-embed.js' });
    vm.runInContext(src, ctx, { filename: 'app-chatpage.js' });
    ctx.loadGlobalChatAi = () => { calls.ai++; };
    const frame = () => layout.querySelector('iframe');
    const fire = (type, data) => [...(listeners.get(type) || [])].forEach(fn => fn(data));
    const message = (data, from = origin, sender = frame()?.contentWindow) => fire('message', { origin: from, source: sender, data });
    return { ctx, layout, main, voice, page, frame, posts, intervals, timers, listeners, calls, location, navigations, toasts, head, message, fire,
        setToken: v => { token = v; } };
}
const plain = v => JSON.parse(JSON.stringify(v));

(async () => {
    const t = setup();
    t.ctx.loadChatPage();
    const first = t.frame();
    assert.equal(first.src, 'https://openvibe.chat/embed/app?path=%2F');
    assert.match(first.attrs.allow, /microphone/);
    assert.equal(first.referrerPolicy, 'origin');
    assert.match(t.head.children[0].href, /^https:\/\/openvibe\.live\/shared\/ov-chat-embed\.css\?v=[a-f0-9]{12}$/);
    assert.ok(t.layout.children.indexOf(t.layout.querySelector('.chat-app-frame')) > t.layout.children.indexOf(t.voice));
    assert.ok(t.layout.classList.contains('is-app') && t.main.hidden);
    assert.equal(t.calls.classic, 0);
    assert.ok(t.layout.querySelector('.ov-mark'), 'Shared provides the waiting mark');
    t.ctx.loadChatPage();
    assert.equal(t.frame(), first, 'returning to the route preserves the existing frame');

    const hello = { type: 'ov-chat-hello', path: '/embed/app' };
    t.message(hello, 'https://other.example');
    t.message(hello, origin, {});
    await settle();
    assert.equal(t.posts.length, 0, 'do not answer a different origin or window');
    t.message(hello);
    await settle();
    assert.deepEqual(t.posts.map(p => p.msg.type).sort(), ['ov-chat-capabilities', 'ov-chat-theme', 'ov-chat-token']);
    assert.ok(t.posts.every(p => p.to === origin && p.frame === first), 'every post uses the exact Chat origin and frame');
    assert.equal(t.posts[0].msg.type, 'ov-chat-theme', 'theme arrives before the token');
    assert.deepEqual(plain(t.posts[0].msg), {
        type: 'ov-chat-theme', vars: { '--bg-primary': '#0b1220', '--border': '#333', '--border-color': '#333', '--accent': 'rgb(45, 212, 191)' },
        scheme: 'dark', blend: true, shell: 'app',
    });
    assert.equal(t.posts.find(p => p.msg.type === 'ov-chat-token').msg.token, 'fixture-person-a');
    assert.equal(t.posts.find(p => p.msg.type === 'ov-chat-capabilities').msg.navigate, true);
    t.message({ type: 'ov-chat-ready', signed_in: true });
    assert.ok(!t.layout.querySelector('.ov-chat-embed').classList.contains('is-ready'), 'bootstrap page stays hidden');
    t.message({ type: 'ov-chat-hello', path: '/messages' });
    assert.ok(t.layout.querySelector('.ov-chat-embed').classList.contains('is-ready'));
    assert.ok(t.layout.querySelector('.chat-app-frame').classList.contains('is-ready'), 'the Live host layout is still supported');

    const nav = href => ({ type: 'ov-chat-navigate', href });
    t.message(nav('https://openvibe.live/@alex/irl'), 'https://other.example');
    t.message(nav('https://openvibe.live/@alex/irl'), origin, {});
    t.message(nav('https://other.example/@alex'));
    t.message(nav('https://openvibe.live/not-a-channel'));
    assert.deepEqual(t.navigations, []);
    t.message(nav('https://openvibe.live/@alex/irl?stream=42#about'));
    assert.deepEqual(t.navigations, ['/@alex/irl?stream=42#about']);
    t.ctx._chatHopWouldEndBroadcast = () => true;
    t.message(nav('https://openvibe.live/@alex/irl'));
    assert.deepEqual(t.navigations, ['/@alex/irl?stream=42#about']);
    assert.match(t.toasts[0], /stop your broadcast/);

    t.message({ type: 'ov-chat-signin' }, 'https://other.example');
    assert.equal(t.calls.login, 0);
    t.message({ type: 'ov-chat-signin' });
    assert.equal(t.calls.login, 1);
    await settle();
    const renewal = [...t.intervals.values()].find(i => i.ms === 30 * 60 * 1000);
    assert.ok(renewal, 'Shared renews session credentials at the existing cadence');
    t.setToken('fixture-person-a-renewed');
    renewal.fn(); await settle();
    assert.equal(t.posts.at(-1).msg.token, 'fixture-person-a-renewed');
    const before = t.posts.length;
    t.setToken(null);
    t.fire('openvibe-auth-changed');
    assert.notEqual(t.frame(), first, 'account change opens a fresh iframe');
    assert.equal(t.listeners.get('message').size, 2, 'old host and Shared listeners are gone');
    assert.equal(t.intervals.size, 1, 'old refresh interval is gone');
    assert.equal(t.timers.size, 1, 'new handshake has its own timeout');
    t.message(hello, origin, first.contentWindow);
    await settle();
    assert.equal(t.posts.length, before, 'the old frame gets no credentials');
    t.message(hello);
    await settle();
    assert.equal(t.posts.at(-1).msg.token, null);
    t.message({ type: 'ov-chat-ready', signed_in: false });
    assert.ok(t.layout.classList.contains('is-app'), 'signed-out Chat stays as public read-only');

    for (const reason of ['no answer', 'stored session refused']) {
        const f = setup();
        f.ctx.loadChatPage();
        if (reason === 'no answer') {
            const timeout = [...f.timers.values()].find(timer => timer.ms === 12000);
            assert.ok(timeout);
            timeout.fn();
        } else {
            f.message(hello); await settle();
            f.message({ type: 'ov-chat-ready', signed_in: false });
        }
        assert.equal(f.frame(), null);
        assert.ok(!f.layout.classList.contains('is-app') && !f.main.hidden);
        assert.equal(f.calls.classic, 1);
        assert.equal(f.listeners.get('message').size, 0, 'no message handler behind the classic fallback');
        f.ctx.loadChatPage();
        assert.equal(f.calls.classic, 2, 'the fallback stays for this visit');
    }

    // The person left /chat (a channel is in front) before Chat gave up: Live's Global chat must not take over that
    // channel's chat box. It starts when they come back to /chat.
    for (const leave of ['no answer', 'stored session refused']) {
        const away = setup();
        away.ctx.loadChatPage();
        away.page.classList.remove('active');
        if (leave === 'no answer') [...away.timers.values()].find(timer => timer.ms === 12000).fn();
        else { away.message(hello); await settle(); away.message({ type: 'ov-chat-ready', signed_in: false }); }
        assert.equal(away.frame(), null);
        assert.equal(away.calls.classic, 0, leave + ': no Global chat while another page is in front');
        assert.equal(away.calls.ai, 0);
        away.page.classList.add('active');
        away.ctx.loadChatPage();
        assert.equal(away.calls.classic, 1, leave + ': Live chat starts on the way back to /chat');
    }

    for (const options of [{ search: '?classic=1' }, { includeEmbed: false }]) {
        const classic = setup(options);
        classic.ctx.loadChatPage();
        assert.equal(classic.calls.classic, 1);
        assert.equal(classic.frame(), null);
    }
    t.location.search = '?classic=1';
    t.ctx.loadChatPage();
    assert.equal(t.frame(), null, 'a route change to classic removes an already mounted frame');
    assert.ok(!t.main.hidden);
    assert.match(style, /\.chat-voice-layout\.is-app \{ flex-direction: column;/);
    assert.match(style, /\.chat-voice-layout\.is-app \.vc-channel-list \{[^}]*overflow-x: auto;[^}]*overflow-y: hidden;/);
    assert.match(style, /\.chat-app-frame \{[^}]*flex: 1 1 auto;[^}]*min-height: 0;/);
    assert.match(style, /\.chat-voice-layout\.is-app > \.global-chat-main \{ display: none; \}/);
    console.log('chat-app-frame: real Shared mount, theme and account lifecycle; Live links, fallback, classic and voice layout verified');
})().catch(e => { console.error(e); process.exitCode = 1; });

'use strict';
/**
 * DVR chat replay (plan-dvr §5): while the channel player is rewound, the chat sidebar shows the stream's public
 * chat and broadcast timeline events up to the video's stream second, advancing with it, seeking back/forward with
 * the video (including earlier parts), caching one replay read per stream, and returning to live chat on Go live.
 * Chat timestamps are UTC 'YYYY-MM-DD HH:MM:SS' text and are parsed on the client; the panel uses textContent only.
 *
 *   node test/dvr-chat-replay.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'public/js/dvr-chat-replay.js'), 'utf8');
const aiMark = fs.readFileSync(require('openvibe-shared/files').path('chat-ai-mark-client.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public/css/features/channel.css'), 'utf8');
const features = JSON.parse(fs.readFileSync(path.join(root, 'public/features.json'), 'utf8')).features;

const els = {};
function makeEl(tag, id = '') {
    const e = {
        tagName: String(tag).toUpperCase(),
        children: [],
        parentNode: null,
        hidden: false,
        textContent: '',
        attrs: {},
        _classes: new Set(),
        _listeners: {},
        scrollHeight: 1000,
        scrollTop: 0,
        clientHeight: 120,
        classList: {
            add(...names) { for (const n of names) e._classes.add(n); },
            remove(...names) { for (const n of names) e._classes.delete(n); },
            contains(name) { return e._classes.has(name); },
        },
        get className() { return [...e._classes].join(' '); },
        set className(v) { e._classes = new Set(String(v || '').split(/\s+/).filter(Boolean)); },
        setAttribute(k, v) { e.attrs[k] = String(v); if (k === 'id') e.id = String(v); },
        appendChild(child) {
            if (child.parentNode) child.parentNode.removeChild(child);
            child.parentNode = e;
            e.children.push(child);
            return child;
        },
        removeChild(child) {
            const i = e.children.indexOf(child);
            if (i >= 0) { e.children.splice(i, 1); child.parentNode = null; }
            return child;
        },
        insertBefore(child, ref) {
            if (child.parentNode) child.parentNode.removeChild(child);
            const i = e.children.indexOf(ref);
            child.parentNode = e;
            if (i < 0) e.children.push(child); else e.children.splice(i, 0, child);
            return child;
        },
        querySelector(sel) {
            if (!sel.startsWith('.')) return null;
            const cls = sel.slice(1);
            const walk = (n) => {
                for (const c of n.children) {
                    if (c.classList && c.classList.contains(cls)) return c;
                    if (c.children && c.children.length) { const r = walk(c); if (r) return r; }
                }
                return null;
            };
            return walk(e);
        },
        addEventListener(type, fn) { (e._listeners[type] ||= []).push(fn); },
    };
    Object.defineProperty(e, 'id', {
        configurable: true,
        get() { return e._id || ''; },
        set(v) { e._id = String(v); if (v) els[String(v)] = e; },
    });
    Object.defineProperty(e, 'firstChild', { get() { return e.children[0] || null; } });
    if (id) e.id = id;
    return e;
}

const page = makeEl('section', 'page-channel');
page.classList.add('page', 'active');
const sidebar = makeEl('div', 'chat-sidebar');
const liveMessages = makeEl('div', 'chat-messages');
sidebar.appendChild(liveMessages);
const video = { currentTime: 60 };
els['video-element'] = video;

const intervals = [];
const fetchCalls = [];
const winListeners = {};
const docListeners = {};
function fire(type, event) { for (const fn of (winListeners[type] || [])) fn(event || {}); }
let replayReply = { ok: true, status: 200, body: { messages: [], events: [] } };
const ctx = {
    console, Math, Number, String, Date, JSON, Array, Set, Object, Promise, Error, RegExp, encodeURIComponent,
    document: {
        hidden: false,
        getElementById: (id) => els[id] || null,
        createElement: (tag) => makeEl(tag),
        createTextNode: (text) => ({ textContent: String(text), classList: { contains() { return false; } }, children: [], parentNode: null }),
        addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); },
    },
    window: { addEventListener(type, fn) { (winListeners[type] ||= []).push(fn); } },
    setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; },
    fetch: async (url, init) => {
        fetchCalls.push({ url, init });
        return {
            ok: replayReply.ok,
            status: replayReply.status,
            json: async () => replayReply.body,
        };
    },
    authHeaders: () => ({ Authorization: 'Bearer test-token' }),
    dvrState: {
        active: true, isLive: true, streamId: 500, streamStartTime: 0, activeAt: null, playingPart: null, earlier: [],
    },
};
vm.createContext(ctx);
vm.runInContext(aiMark, ctx);
vm.runInContext(src, ctx);
const tick = () => vm.runInContext('_dvrChatReplayTick()', ctx);
const flush = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

const startMs = Date.UTC(2026, 11, 18, 10, 0, 0);
const at = (sec) => new Date(startMs + sec * 1000).toISOString().replace('T', ' ').slice(0, 19);
const MESSAGES = [
    { id: 1, timestamp: at(120), username: 'alice', display_name: 'Alice', message: 'early part message', message_type: 'chat' },
    { id: 2, timestamp: at(700), username: 'carol', display_name: 'Carol', message: 'hello at 700', message_type: 'chat' },
    { id: 3, timestamp: at(760), username: 'alice', display_name: 'Alice', message: 'hello at 760', message_type: 'chat' },
    { id: 4, timestamp: at(770), username: 'bob', display_name: 'Bob', message: 'future 770', message_type: 'chat' },
    { id: 5, timestamp: at(768), username: 'eve', display_name: 'Eve', message: '<img src=x onerror=alert(1)>', message_type: 'chat' },
    { id: 6, timestamp: at(765), username: 'del', display_name: 'Deleted', message: 'should not show', message_type: 'chat', is_deleted: 1 },
    { id: 7, timestamp: at(766), username: 'filt', display_name: 'Filtered', message: 'should not show either', message_type: 'chat', is_filtered: 1 },
    { id: 8, timestamp: at(765), username: 'don', display_name: 'Donation', message: 'not a chat row', message_type: 'donation' },
];
const EVENTS = [{ id: 7, kind: 'reconnect', gap_s: 12, timestamp: new Date(startMs + 765000).toISOString() }];
replayReply = { ok: true, status: 200, body: { messages: MESSAGES, events: EVENTS } };

// ── Pure helpers ───────────────────────────────────────────────────────────
assert.strictEqual(vm.runInContext(`_dvrChatReplayMs('2026-12-18 10:00:00')`, ctx), startMs, 'chat text timestamps are parsed as UTC');
assert.strictEqual(vm.runInContext(`_dvrChatReplayMs('2026-12-18T10:00:00Z')`, ctx), startMs, 'ISO timestamps work too');
assert.ok(Number.isNaN(vm.runInContext(`_dvrChatReplayMs('not-a-time')`, ctx)));
assert.strictEqual(vm.runInContext('_dvrChatReplayClock(65)', ctx), '1:05');
assert.strictEqual(vm.runInContext('_dvrChatReplayClock(3725)', ctx), '1:02:05');
assert.strictEqual(vm.runInContext(`_dvrChatReplayStreamSec({ active: true, isLive: true }, { currentTime: 10 })`, ctx), null, 'live: no replay clock');
assert.strictEqual(vm.runInContext(`_dvrChatReplayStreamSec({ active: true, isLive: false, activeAt: 709 }, { currentTime: 10 })`, ctx), 719);
assert.strictEqual(vm.runInContext(`_dvrChatReplayStreamSec({ active: true, isLive: false, activeAt: 709, playingPart: { at: 28 } }, { currentTime: 100 })`, ctx), 128, 'an earlier part maps through its own stream offset');
assert.strictEqual(vm.runInContext(`_dvrChatReplayEventText({ kind: 'source', from_source: 'camera', to_source: 'screen' })`, ctx), 'Stream source is now screen');
assert.strictEqual(vm.runInContext(`_dvrChatReplayEventText({ kind: 'device', to_device: 'phone' })`, ctx), 'Stream device is now phone');
assert.strictEqual(vm.runInContext(`_dvrChatReplayEventText({ kind: 'orientation', orientation: 'landscape' })`, ctx), 'Stream orientation is now landscape');
assert.strictEqual(vm.runInContext(`_dvrChatReplayEventText({ kind: 'reconnect', gap_s: 12 })`, ctx), 'Stream reconnected after 0:12');

(async () => {
    // The channel feature registers the script; the embed/popout pages do not load it.
    assert.ok(features.channel.js.includes('/js/dvr-chat-replay.js'), 'channel feature loads the DVR chat replay script');
    assert.match(css, /\.chat-sidebar\.dvr-chat-replaying > \.chat-messages/);
    assert.match(css, /\.dvr-chat-replay-list \{/);
    assert.ok(!/innerHTML/.test(src), 'chat replay renders user text with textContent only');
    assert.strictEqual(intervals.length, 1);
    assert.strictEqual(intervals[0].ms, 500);
    assert.strictEqual(fetchCalls.length, 0, 'live chat does not fetch replay data');

    // ── Entering rewind loads the stream's replay once and shows rows up to the video moment ──
    ctx.dvrState = { active: true, isLive: false, streamId: 500, streamStartTime: startMs, activeAt: 709, playingPart: null, earlier: [] };
    video.currentTime = 60; // stream 769
    tick();
    await flush();
    assert.strictEqual(fetchCalls.length, 1);
    assert.strictEqual(fetchCalls[0].url, '/api/chat/500/replay');
    assert.strictEqual(fetchCalls[0].init.credentials, 'same-origin');
    assert.strictEqual(fetchCalls[0].init.headers.Accept, 'application/json');
    assert.strictEqual(fetchCalls[0].init.headers.Authorization, 'Bearer test-token');
    assert.ok(sidebar.classList.contains('dvr-chat-replaying'), 'live chat is swapped for replay while rewound');
    const panel = els['dvr-chat-replay'];
    assert.ok(panel && panel.hidden === false, 'the replay panel is shown');
    const list = panel.querySelector('.dvr-chat-replay-list');
    const timeEl = panel.querySelector('.dvr-chat-replay-time');
    assert.strictEqual(timeEl.textContent, 'Up to 12:49');
    const texts = () => list.children.map((row) => row.className.includes('is-event')
        ? row.textContent : row.children.map((c) => c.textContent).join(' | '));
    assert.strictEqual(list.children.length, 5, 'messages and events up to stream second 769 are shown');
    assert.deepStrictEqual(texts(), [
        'Alice | early part message',
        'Carol | hello at 700',
        'Alice | hello at 760',
        'Stream reconnected after 0:12',
        'Eve | <img src=x onerror=alert(1)>',
    ], 'deleted, filtered, non-chat and future rows are excluded; event rows are in time order');
    assert.strictEqual(list.children[4].children[1].textContent, '<img src=x onerror=alert(1)>', 'HTML in a message stays plain text');
    assert.ok(list.children[3].classList.contains('is-event'));

    // ── Playing forward appends the next message without another request ──
    video.currentTime = 70; // stream 779
    tick();
    assert.strictEqual(fetchCalls.length, 1, 'the stream replay is cached for the session');
    assert.strictEqual(list.children.length, 6);
    assert.strictEqual(timeEl.textContent, 'Up to 12:59');
    assert.deepStrictEqual(texts()[5], 'Bob | future 770');
    assert.ok(list.scrollTop >= list.scrollHeight - list.clientHeight, 'advancing keeps the live edge of replay scrolled into view');

    // ── Seeking back removes rows after the new moment ──
    video.currentTime = 10; // stream 719
    tick();
    assert.deepStrictEqual(texts(), ['Alice | early part message', 'Carol | hello at 700']);
    assert.strictEqual(timeEl.textContent, 'Up to 11:59');

    // ── An earlier recording part uses that part's stream offset ──
    ctx.dvrState.playingPart = { at: 28 };
    video.currentTime = 100; // stream 128
    tick();
    assert.deepStrictEqual(texts(), ['Alice | early part message']);

    // ── Same-timestamp rows keep stable source order (9 before 10, not lexical keys) ──
    const sameTime = JSON.parse(JSON.stringify(vm.runInContext(`_dvrChatReplayBuild({ messages: [
        { id: 9, timestamp: '2026-12-18 10:11:40', username: 'nine', message: 'nine', message_type: 'chat' },
        { id: 10, timestamp: '2026-12-18 10:11:40', username: 'ten', message: 'ten', message_type: 'chat' },
    ], events: [] }, ${startMs})`, ctx)));
    assert.deepStrictEqual(sameTime.map((m) => m.key), ['m:9', 'm:10'], 'same-timestamp rows preserve source order');

    // ── Go live restores live chat and invalidates the cache; rewinding again fetches fresh rows ──
    ctx.dvrState = { active: true, isLive: true, streamId: 500, streamStartTime: startMs, activeAt: 709, playingPart: null, earlier: [] };
    tick();
    assert.ok(!sidebar.classList.contains('dvr-chat-replaying'), 'Go live restores live chat');
    assert.strictEqual(panel.hidden, true);
    replayReply = { ok: true, status: 200, body: { messages: [
        ...MESSAGES.filter((m) => m.id !== 2),
        { id: 20, timestamp: at(775), username: 'new', display_name: 'New', message: 'new 775', message_type: 'chat' },
    ], events: EVENTS } };
    ctx.dvrState.isLive = false;
    video.currentTime = 70; // stream 779
    tick();
    await flush();
    assert.strictEqual(fetchCalls.length, 2, 'returning to live invalidates the cached replay');
    assert.strictEqual(fetchCalls[1].url, '/api/chat/500/replay');
    assert.ok(!texts().some((t) => t.includes('hello at 700')), 'a deleted message is gone after re-entering rewind');
    assert.ok(texts().some((t) => t === 'New | new 775'), 'a new message appears after re-entering rewind');

    // ── While rewound, a stale successful read refreshes on its own and compares displayed fields ──
    replayReply = { ok: true, status: 200, body: { messages: [
        ...MESSAGES.filter((m) => m.id !== 2),
        { id: 20, timestamp: at(775), username: 'new', display_name: 'New', message: 'new 775 edited', message_type: 'chat' },
        { id: 21, timestamp: at(776), username: 'fresh', display_name: 'Fresh', message: 'refreshed 776', message_type: 'chat' },
    ], events: EVENTS } };
    vm.runInContext('dvrChatReplayState.fetchedAt = Date.now() - 16000', ctx);
    tick();
    await flush();
    assert.strictEqual(fetchCalls.length, 3, 'a stale replay refreshes while rewound');
    assert.ok(texts().some((t) => t === 'New | new 775 edited'), 'edited text replaces the old row even with the same message id');
    assert.ok(!texts().some((t) => t === 'New | new 775'));
    assert.ok(texts().some((t) => t === 'Fresh | refreshed 776'));
    assert.strictEqual(timeEl.textContent, 'Up to 12:59');

    // ── Repeated refresh failures mark the replay unavailable until a refresh succeeds ──
    replayReply = { ok: false, status: 503, body: {} };
    vm.runInContext('dvrChatReplayState.fetchedAt = Date.now() - 16000', ctx);
    tick();
    await flush();
    assert.strictEqual(fetchCalls.length, 4, 'a failed refresh was attempted');
    assert.strictEqual(timeEl.textContent, 'Unavailable');
    assert.match(list.firstChild.textContent, /unavailable/i, 'obsolete messages are not shown under the normal replay clock');
    vm.runInContext('dvrChatReplayState.retryAt = 0', ctx);
    tick();
    await flush();
    assert.strictEqual(fetchCalls.length, 5, 'the failed refresh retries');
    assert.strictEqual(timeEl.textContent, 'Unavailable', 'another failed refresh stays unavailable');
    replayReply = { ok: true, status: 200, body: { messages: [
        ...MESSAGES.filter((m) => m.id !== 2),
        { id: 20, timestamp: at(775), username: 'new', display_name: 'New', message: 'new 775 edited', message_type: 'chat' },
        { id: 21, timestamp: at(776), username: 'fresh', display_name: 'Fresh', message: 'refreshed 776', message_type: 'chat' },
    ], events: EVENTS } };
    vm.runInContext('dvrChatReplayState.retryAt = 0', ctx);
    tick();
    await flush();
    assert.strictEqual(fetchCalls.length, 6, 'recovery fetch runs');
    assert.strictEqual(timeEl.textContent, 'Up to 12:59', 'replay returns to normal after a successful refresh');
    assert.ok(texts().some((t) => t === 'New | new 775 edited'));

    // ── Access changes invalidate (auth event and token storage event; unrelated storage does not) ──
    replayReply = { ok: true, status: 200, body: { messages: [
        ...MESSAGES.filter((m) => m.id !== 2),
        { id: 20, timestamp: at(775), username: 'new', display_name: 'New', message: 'new 775 edited', message_type: 'chat' },
        { id: 21, timestamp: at(776), username: 'fresh', display_name: 'Fresh', message: 'refreshed 776', message_type: 'chat' },
        { id: 22, timestamp: at(777), username: 'auth', display_name: 'Auth', message: 'after auth', message_type: 'chat' },
    ], events: EVENTS } };
    fire('openvibe-auth-changed', { detail: {} });
    await flush();
    assert.strictEqual(fetchCalls.length, 7, 'auth changes invalidate and refetch while rewound');
    assert.ok(texts().some((t) => t === 'Auth | after auth'));
    fire('storage', { key: 'chat_settings', newValue: 'x' });
    assert.strictEqual(fetchCalls.length, 7, 'unrelated storage does not refetch the replay');
    fire('storage', { key: 'token', newValue: '' });
    await flush();
    assert.strictEqual(fetchCalls.length, 8, 'a token storage change invalidates the replay');

    // ── Moderation frames invalidate and refresh while rewound ──
    let handled = 0;
    ctx.window.handleChatMessage = (msg) => { handled++; };
    tick();
    replayReply = { ok: true, status: 200, body: { messages: MESSAGES.filter((m) => m.id !== 2), events: EVENTS } };
    ctx.window.handleChatMessage({ type: 'delete-messages', ids: [20] });
    await flush();
    assert.strictEqual(handled, 1);
    assert.strictEqual(fetchCalls.length, 9, 'a moderation frame invalidates and refetches the replay');
    assert.ok(!texts().some((t) => t.includes('new 775')), 'moderated message is gone after refresh');

    // ── A failed replay read says so and keeps live chat restorable ──
    ctx.dvrState.streamId = 501;
    ctx.dvrState.activeAt = 0;
    video.currentTime = 10;
    replayReply = { ok: false, status: 503, body: {} };
    tick();
    await flush();
    assert.strictEqual(fetchCalls.length, 10);
    assert.strictEqual(fetchCalls[9].url, '/api/chat/501/replay');
    assert.strictEqual(timeEl.textContent, 'Unavailable');
    assert.match(list.firstChild.textContent, /unavailable/i);
    ctx.dvrState.isLive = true;
    tick();
    assert.ok(!sidebar.classList.contains('dvr-chat-replaying'));

    // ── Leaving the channel page hides the replay ──
    ctx.dvrState.isLive = false;
    video.currentTime = 10;
    tick();
    page.classList.remove('active');
    tick();
    assert.strictEqual(panel.hidden, true);
    assert.ok(!sidebar.classList.contains('dvr-chat-replaying'));

    // ── Remounting the sidebar paints into the new list instead of keeping old state.shown ──
    page.classList.add('active');
    ctx.dvrState.streamId = 500;
    ctx.dvrState.activeAt = 709;
    replayReply = { ok: true, status: 200, body: { messages: MESSAGES.filter((m) => m.id !== 2), events: EVENTS } };
    video.currentTime = 70;
    tick();
    await flush();
    const newSidebar = makeEl('div', 'chat-sidebar');
    const newLive = makeEl('div', 'chat-messages');
    newSidebar.appendChild(newLive);
    els['chat-sidebar'] = newSidebar;
    els['chat-messages'] = newLive;
    tick();
    const newPanel = els['dvr-chat-replay'];
    assert.notStrictEqual(newPanel, panel, 'a new sidebar gets its own replay panel');
    const newList = newPanel.querySelector('.dvr-chat-replay-list');
    assert.ok(newList.children.length > 0, 'remounted sidebar list is painted, not left empty');
    assert.strictEqual(vm.runInContext('dvrChatReplayState.shown.length', ctx), newList.children.length);

    console.log('dvr-chat-replay: timestamp parsing, stream offsets/parts, replay refresh/invalidation, moderation, remount, sync seek/advance, live restore and DOM-safe rows ok');
})().catch((err) => { console.error(err); process.exit(1); });

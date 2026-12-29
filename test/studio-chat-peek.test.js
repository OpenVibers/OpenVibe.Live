'use strict';
// A peek and each message use independent clocks. The fixture runs the actual studio callbacks.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const js = read('public/js/broadcast-studio.js'), css = read('public/css/features/broadcast.css');
assert.match(js, /addEventListener\('click', onChatPeek, true\)/, 'the tap has a fixed target before reveal');
assert.doesNotMatch(js, /addEventListener\('pointerdown', onChatPeek/);
assert.match(css, /visibility: hidden/);
assert.match(css, /\.bcs-chat-aged:not\(:focus-within\) \* \{ pointer-events: none; \}/);
let now = 0, serial = 0, observer = null, isColumn = false, portrait = true;
const timers = new Map();
const clock = { now: () => now };
function advance(end) {
    for (;;) {
        const due = [...timers].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        now = due[1].at; timers.delete(due[0]); due[1].f();
    }
    now = end;
}
const classes = () => { const s = new Set(); return {
    contains: c => s.has(c), add: c => s.add(c), remove: c => s.delete(c),
    toggle: (c, yes) => (yes ? s.add(c) : s.delete(c)),
}; };
let list = { id: 'bc-chat-messages', dataset: { room: 's1' }, children: [], getBoundingClientRect: () => ({ left: 0, top: 10, right: 200, bottom: 180, width: 200, height: 170 }) };
const side = { classList: classes(), querySelector: () => list };
class Observer { constructor(f) { this.run = f; } observe() { observer = this.run; } disconnect() { observer = null; } }
const epoch = 1700000000000;
const c = { performance: clock, Date: class extends Date { static now() { return epoch + now; } }, $: () => side, columns: () => isColumn, matchMedia: () => ({ matches: portrait }),
    MutationObserver: Observer, clearTimeout: id => timers.delete(id), setTimeout: (f, ms) => { const id = ++serial; timers.set(id, { f, at: now + ms }); return id; } };
const start = js.indexOf('    const CHAT_AGE_MS');
const end = js.indexOf('    function onPictureTap', start);
assert.ok(start >= 0 && end > start);
vm.runInNewContext(js.slice(start, end) + '\nthis.bind = watchChatAge; this.peek = onChatPeek;', c);
const makeRow = (id, timestamp) => ({ dataset: { msgId: id, timestamp }, classList: classes() });
function append(id) { const row = makeRow(id); list.children.push(row); observer(); return row; }
const aged = row => row.classList.contains('bcs-chat-aged');
const peeking = () => !aged(list.children[0]);
const tap = () => c.peek({ clientX: 112, clientY: 100 });
(async () => {
    c.bind(list);
    const old = append('1');
    append('6');
    append('7');
    advance(19999); assert.ok(!aged(old));
    advance(20000); assert.ok(aged(old));
    // A reconnect paints the cache, then swaps in fresh history. Stub the fetch and the row markup.
    const chat = read('public/js/chat.js');
    const payload = { data: { messages: [
        { id: '1', timestamp: new Date(epoch + 5000).toISOString() },
        { id: '2', timestamp: new Date(epoch - 30000).toISOString() },
        { id: '3', timestamp: new Date(epoch + 18000).toISOString() },
    ] } };
    let fetched, cache = payload;
    const pages = [];
    Object.assign(c, {
        document: { createElement: () => ({ children: [], get childNodes() { return this.children; } }) },
        getChatEl: () => ({ messages: list }), _parseMsgTime: raw => new Date(raw),
        _renderHistoryPayload(data) {
            for (const msg of data.data.messages) c._chatStaging.messages.children.push(makeRow(msg.id, msg.timestamp));
        },
        _chatRoomKey: () => 's1', _chatCacheRead: () => cache,
        window: { requestIdleCallback: true }, requestIdleCallback: fn => pages.push(fn),
        _fetchHistoryPayload: () => new Promise(resolve => { fetched = resolve; }),
        chatChannelUserId: 7, _chatHydrateGen: 0, _chatHydrateRoom: null, _chatHydrating: false,
        _loadingHistory: false, _fcwGen: 0, _chatPinned: true,
        _watchChatPin() {}, renderChatStreamHops() {}, _chatCacheWrite() {},
        applyChatSettings() {}, scrollChatToBottom() {}, _fcwScrollToBottom() {},
    });
    list.querySelector = () => null;
    list.querySelectorAll = selector => selector.startsWith('.chat-msg') ? list.children : [];
    list.replaceChildren = (...rows) => { list.children = rows; observer(); };
    const history = chat.slice(chat.indexOf('const _chatDelivery = new Map();'), chat.indexOf('function _chatRoomKey('));
    const hydrate = chat.slice(chat.indexOf('async function hydrateActiveChatHistory('), chat.indexOf('// ── Local history cache'));
    vm.runInNewContext(history + hydrate + '\nthis.hydrate = hydrateActiveChatHistory;', c);
    const pending = c.hydrate(1, { clear: true });
    const cachedRows = list.children;
    const byId = id => list.children.find(row => row.dataset.msgId === id);
    assert.ok(aged(byId('1')), 'replacing a live row preserves its receipt');
    assert.ok(aged(byId('2')), 'expired cached history is hidden at first paint');
    advance(20500);
    assert.ok(!byId('6'), 'the cache omits the expired live row');
    // The server clock is ahead of the original receipt. The timestamp alone would buy 15 more seconds.
    fetched({ data: { messages: [...payload.data.messages,
        { id: '6', timestamp: new Date(epoch + 15000).toISOString() }] } });
    await pending;
    assert.notEqual(list.children[0], cachedRows[0], 'the fetched history creates new nodes');
    assert.ok(aged(byId('1')) && aged(byId('2')) && !aged(byId('3')), 'fresh history preserves deadlines');
    assert.ok(aged(byId('6')),
        'a cache miss cannot reset an expired receipt to the server clock');
    // Row 7 was missing from both the cache and the completed fetch. Recover it on
    // an older page of the next reconnect, after another fetch has been superseded.
    const missing = c.hydrate(1, { clear: true });
    const finishStale = fetched;
    const recover = c.hydrate(1, { clear: true });
    const recovered = { id: '7', timestamp: new Date(epoch + 15000).toISOString() };
    const newer = Array.from({ length: 50 }, (_, i) => ({
        id: 'page-' + i, timestamp: new Date(epoch + 16000 + i).toISOString(),
    }));
    fetched({ data: { messages: [recovered, ...newer] } });
    await recover;
    finishStale(payload);
    await missing;
    assert.ok(!byId('7'), 'outside the first page');
    list.prepend = (...rows) => { list.children.unshift(...rows); observer(); };
    pages.shift()({ timeRemaining: () => 50 });
    assert.ok(aged(byId('7')), 'recovered older history keeps its original receipt across reconnects');
    cache = { data: { messages: [recovered, ...payload.data.messages] } };
    const again = c.hydrate(1, { clear: true });
    assert.ok(aged(byId('7')), 'a later cache paint keeps the same deadline');
    fetched(cache);
    await again;
    c.peek({ clientX: 404, clientY: 15 }); assert.ok(!peeking());
    tap(); assert.ok(peeking());
    advance(21000); const early = append('4');
    advance(33000); const late = append('5');
    advance(39000); tap(); assert.ok(peeking(), 'renew the peek without resetting message time');
    advance(41000); assert.ok(aged(early)); assert.ok(!aged(late)); assert.ok(peeking());
    const newList = { ...list, children: [...list.children] }; list = newList; c.bind(list);
    advance(53000); assert.ok(aged(late)); assert.ok(peeking());
    advance(59000); assert.ok(!peeking());
    isColumn = true; tap(); assert.ok(!peeking(), 'desktop column does not peek');
    isColumn = false; portrait = false; tap(); assert.ok(!peeking(), 'landscape does not peek');
    list.dataset.room = 's2';
    list.children = [];
    const otherRoom = append('7');
    assert.ok(!aged(otherRoom), 'receipts are scoped to the active room');
    c.bind(null); assert.strictEqual(observer, null); assert.strictEqual(timers.size, 0);
    assert.doesNotMatch(css, /#bc-chat-sidebar:not\(\.bcs-chat-peek\)/, 'a peek cannot override the visibility of every aged row');
    console.log('studio-chat-peek: receipt deadlines inside a peek, renew/rebind, and phone-only click handling');
})().catch(err => { console.error(err); process.exitCode = 1; });

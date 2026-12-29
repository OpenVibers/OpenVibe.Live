'use strict';
// Exercise the actual scoped state, cache, mounted DOM rows and live/history dispatch.
// This deterministic test does not stand in for layout or real Chromium.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');

const source = fs.readFileSync(path.join(__dirname, '../public/js/chat.js'), 'utf8');
const slice = (a, b) => {
    const from = source.indexOf(a), to = source.indexOf(b, from + a.length);
    assert.ok(from >= 0 && to > from, a);
    return source.slice(from, to);
};
const { document } = parseHTML('<html><body><div id="active"></div><div id="other"></div></body></html>');
const messages = document.querySelector('#active');
const storage = new Map();
const scheduled = [];
const env = vm.createContext({
    document, messages, URL, window: { location: { origin: 'https://openvibe.live' } },
    chatStreamId: 9,
    chatChannelUserId: 7,
    chatCurrentManagedId: null,
    chatLiveSlots: [],
    chatChannel: null,
    _chatUserScrolledUp: false,
    _loadingHistory: false,
    chatSettings: { showAllStreamsInStream: true },
    getChatEl: () => ({ messages }),
    renderChatStreamHops: () => {},
    _chatScreenDrop: () => {},
    currentStreamData: { username: 'fixture' },
    CSS: { escape: String },
    setTimeout(fn) { scheduled.push(fn); return scheduled.length; },
    clearTimeout() {},
    localStorage: {
        get length() { return storage.size; },
        key(i) { return [...storage.keys()][i]; },
        getItem(k) { return storage.get(k) || null; },
        setItem(k, v) { storage.set(k, v); },
    },
});
const vmCode = [
    slice('let _chatStaging = null;', 'let _fcwHistoryBuffer'),
    slice('function _historyPieces(', 'function _swapChatHistory('),
    slice('function _chatRoomKey(', 'async function _fetchHistoryPayload('),
    slice("const _CHAT_CACHE_PREFIX", "/** A message's link cards"),
    slice('function _fadeRemoveMsg(', 'function removeUserMessagesFromDom('),
    slice('function _handleGlobalFeedMessage(', 'function _buildCrossfeedEl('),
    // Its trim counts and drops rows past the Shared ov-scroll parts (the rail, "Jump to the end").
    slice('/* ── Chat rows beside the Shared scroll parts ── */', '/* ── end of chat rows beside the Shared scroll parts ── */'),
    slice('function _renderChatHistoryData(', '// Render a single stream/channel history row'),
    // Both feeds pass every row through the deploy-notice filter (a person's line comes back as it is).
    slice('const _deployFiles = ', '/** Is this browser sending a live stream'),
    slice('/** Old rows were prose:', 'function _foldDeployRows('),
    slice('const _CHAT_EV_LIVE_RE', 'function _chatEvCss('),
    `function paint(m, scope, card = false) {
         const el = document.createElement('div'); el.className = 'chat-msg' + (card ? ' fixture-card' : '');
         el.textContent = m.message; _chatMarkRow(el, m, scope); return el;
     }
     function _renderHistoryMainMsg(m) { if (_chatKeep(m, _chatActiveScope()) && !_chatRowAlreadyRendered(messages, _chatId(m.id))) messages.appendChild(paint(m,_chatActiveScope())); }
     function _buildCrossfeedEl(m) { return paint(m,'global'); }
     function renderStreamEventCard(ev) { const el = document.createElement('div'); el.className = 'chat-msg system chat-stream-ev'; el.dataset.streamEvId = ev.id; messages.appendChild(el); }
     function renderChatEventCard(ev, opts) { const { msg, scope }=opts.delivery; if (!_chatRowAlreadyRendered(messages,_chatId(ev.id),scope)) messages.appendChild(paint(msg,scope,true)); }`,
].join('\n');
vm.runInContext(vmCode, env);
const js = (s) => vm.runInContext(s, env);
const run = (name, ...args) => { env.args = args; return js(`${name}(...args)`); };
const stamp = (s = 0) => new Date(Date.now() + s * 1000).toISOString();
const room = (id, message, extra) => ({ id, message, type: 'chat', timestamp: stamp(-3), stream_id: 9, ...extra });
const feed = (id, message, extra) => ({ id, message, type: 'chat', timestamp: stamp(-3), is_global: 1, ...extra });
const mirror = (id, message) => feed(id, message, { is_global: 0, stream_id: 8, stream_channel: 'other' });
const shown = (id) => messages.querySelectorAll(`[data-msg-id="${id}"]:not(.chat-msg-deleted)`).length;
const cached = () => JSON.parse(storage.get('ovchat:v1:anon:s9'));
const localPrimary = room(1, 'authoritative');
const pureGlobal = feed(2, 'purge by time');
const mirrored = mirror(3, 'unrelated stream');
const retracted = mirror(4, 'remove from Global feed only');
run('_renderChatHistoryData', { messages: [localPrimary] }, [pureGlobal, mirrored, retracted]);
run('_chatCacheWrite', 's9', { kind: 'stream', data: { messages: [localPrimary] }, globalMsgs: [pureGlobal, mirrored, retracted] });
run('_handleGlobalFeedMessage', { type: 'delete-messages', ids: ['1', 4] });
run('_handleGlobalFeedMessage', { type: 'purge', from: stamp(-6), to: stamp(-2) });
assert.deepEqual([1, 2, 3, 4].map(shown), [1, 0, 1, 0]);
assert.deepEqual(cached().data.messages.map(m => m.id), [1]);
assert.deepEqual(cached().globalMsgs.map(m => m.id), [3]);

// Real cross-feed dispatch must queue a socket-only card before the history swap.
js('_chatHydrating = true');
const notice = feed('5', 'socket-only recording', { timestamp: stamp(0), message_type: 'system', metadata: { kind: 'vod_link', url: 'https://openvibe.live/vod/501', vod_id: 501, title: 'Fixture recording' } });
run('_handleGlobalFeedMessage', notice);
run('_handleGlobalFeedMessage', { ...notice, id: 5 });
assert.equal(js('_chatLiveCrossfeedDuringHydrate.length'), 1);
assert.equal(shown(5), 1);
messages.replaceChildren();
js('_chatHydrating = false');
js('_chatLiveCrossfeedDuringHydrate.forEach(_handleGlobalFeedMessage)');
assert.equal(shown(5), 1);
assert.ok(messages.querySelector('.fixture-card'), 'notice takes the card route, not a plain crossfeed row');

// A clear fences the held history for that source, not new same-room sockets or the other source.
run('_renderChatHistoryData', { messages: [localPrimary] }, [mirrored]);
run('_handleGlobalFeedMessage', { type: 'clear' });
assert.equal(shown(1), 1);
assert.equal(shown(3), 0);
const fresh = feed(6, 'fresh after clear', { timestamp: stamp(1) });
run('_handleGlobalFeedMessage', fresh);
assert.equal(shown(6), 1);
const parts = run('_historyPieces', { kind: 'stream', data: { messages: [localPrimary, room(7, 'expired', { auto_delete_at: stamp(-1) })] }, globalMsgs: [pureGlobal, mirrored, fresh] }, 1);
assert.deepEqual([...parts.flatMap(p => [...p.data.messages, ...p.globalMsgs])].map(m => m.id), [6, 1]);

// A room clear: the pane's unmarked rows (system lines, stream-event cards) go, the status row and Global's rows stay;
// every cache of this channel is scrubbed, events too, including pre-scope entries of a sibling slot; others keep theirs.
messages.replaceChildren();
const unmarked = (cls) => { const el = document.createElement('div'); el.className = cls; messages.appendChild(el); return el; };
run('_renderChatHistoryData', { messages: [] }, [{ ...mirror(60, 'Global row in the room pane'), timestamp: stamp(2) }]);
const sysLine = unmarked('chat-msg system'), evCard = unmarked('chat-msg system chat-stream-ev'), status = unmarked('chat-msg system chat-conn-status');
const oldEv = { id: 'e1', kind: 'reconnect', gap_s: 2, timestamp: stamp(-3) };
const legacy = (rows, events) => JSON.stringify({ at: Date.now(), kind: 'stream', data: { messages: rows, events } });
storage.set('ovchat:v1:anon:s10', legacy([room(50, 'sibling slot, pre-scope cache', { stream_id: 10, channel_user_id: 7 })], [oldEv]));
storage.set('ovchat:v1:anon:s12', legacy([room(52, 'live sibling slot, rows without a channel', { stream_id: 12 })], [oldEv]));
storage.set('ovchat:v1:anon:s11', legacy([room(51, 'another channel', { stream_id: 11, channel_user_id: 8 })], [oldEv]));
run('_chatCacheWrite', 's9', { kind: 'stream', data: { messages: [room(53, 'this room')], events: [oldEv] }, globalMsgs: [] });
js('chatLiveSlots = [{ live_session_id: 9 }, { live_session_id: 12 }]');
js("_chatLiveNoticesDuringHydrate = [{ ev: { id: 'e9', timestamp: new Date().toISOString() }, seq: 1 }, { node: null, seq: 2 }]");
run('_chatApplyClear', 'c7');
assert.ok(sysLine.classList.contains('chat-msg-deleted') && evCard.classList.contains('chat-msg-deleted'), 'unmarked room rows cleared');
assert.ok(!status.classList.contains('chat-msg-deleted'), 'the connection status row stays');
assert.equal(shown(60), 1, "Global's row in the pane is not the room's to clear");
assert.equal(js('_chatLiveNoticesDuringHydrate.filter((n) => n.ev).length'), 0, 'a held stream event does not come back after the swap');
const cachedRoom = (key) => JSON.parse(storage.get(`ovchat:v1:anon:${key}`)).data;
for (const key of ['s9', 's10', 's12']) assert.deepEqual([cachedRoom(key).messages.length, cachedRoom(key).events.length], [0, 0], `cleared cache ${key}`);
assert.deepEqual([cachedRoom('s11').messages.length, cachedRoom('s11').events.length], [1, 1], "another channel's cache is untouched");
// History captured before the clear (older chunks, a held refresh) draws only events newer than it.
messages.replaceChildren();
const newEv = { id: 'e2', kind: 'reconnect', gap_s: 4, timestamp: stamp(5) };
run('_renderChatHistoryData', { messages: [], events: [oldEv, newEv] }, []);
assert.deepEqual([...messages.querySelectorAll('[data-stream-ev-id]')].map((el) => el.dataset.streamEvId), ['e2']);
run('_chatCacheWrite', 's9', { kind: 'stream', data: { messages: [], events: [oldEv, newEv] }, globalMsgs: [] });
assert.deepEqual(cachedRoom('s9').events.map((ev) => ev.id), ['e2'], 'a refresh after the clear does not re-cache cleared events');
// Expiry follows main's rule (_chatLineExpired): a socket row is judged by the server's own send time, so a server whose
// clock is an hour behind this browser's still has its live row drawn, and taken down 60 s from now, not at once.
// A fetched row with the same stamps goes by this browser's clock; an expiry that cannot be read counts as passed.
messages.replaceChildren();
run('_handleGlobalFeedMessage', feed(80, 'lagging server, live for a minute', { timestamp: stamp(-3600), auto_delete_at: stamp(-3540) }));
run('_handleGlobalFeedMessage', feed(81, 'expired by the server clock', { timestamp: stamp(-3600), auto_delete_at: stamp(-3601) }));
run('_handleGlobalFeedMessage', feed(82, 'unreadable expiry', { timestamp: stamp(0), auto_delete_at: 'soon' }));
assert.deepEqual([80, 81, 82].map(shown), [1, 0, 0]);
const until = Number(messages.querySelector('[data-msg-id="80"]').dataset.chatUntil) - Date.now();
// The fixture takes the two server stamps separately; allow up to 1 s of clock/scheduling skew.
assert.ok(until > 50e3 && until <= 61e3, `the live row comes down by the server's clock (${until} ms from now)`);
run('_renderChatHistoryData', { messages: [room(83, 'fetched, expired by this clock', { timestamp: stamp(-3600), auto_delete_at: stamp(-3540) })] },
    [feed(84, 'fetched Global row, expired by this clock', { timestamp: stamp(-3600), auto_delete_at: stamp(-3540) })]);
assert.deepEqual([83, 84].map(shown), [0, 0]);
// Global chat's list wears Shared ov-scroll (data-ov-scroll="overlay end"): its rail first and its "Jump to the end" last
// are controls, not rows. The live feed's trim keeps 500 rows and takes the oldest row, never the rail or the Jump.
messages.replaceChildren();
messages.classList.add('ovs-host');
const part = (cls) => { const el = document.createElement('div'); el.className = cls; return el; };
messages.appendChild(part('ovs-rail'));
for (let i = 0; i < 500; i++) { const row = part('chat-msg'); row.dataset.msgId = `t${i}`; messages.appendChild(row); }
messages.appendChild(part('ovs-end'));
run('_handleGlobalFeedMessage', feed(90, 'one past the cap', { timestamp: stamp(10) }));
assert.equal(shown(90), 1);
assert.equal(messages.querySelectorAll(':scope > .chat-msg').length, 500, 'the trim keeps 500 rows');
assert.equal(shown('t0'), 0, 'the oldest row goes');
assert.equal(messages.querySelectorAll(':scope > .ovs-rail, :scope > .ovs-end').length, 2, 'the rail and the Jump stay');
messages.classList.remove('ovs-host');
console.log('chat delivery scope: Global delete/purge/clear, room clear across pane/held/older/old and new caches, stale cache, normalized IDs, pending notice and expiry past hydration; socket rows expire by the server clock');

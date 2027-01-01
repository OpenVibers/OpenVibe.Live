'use strict';
/**
 * A chat connection keeps the channel it was opened for (public/js/chat.js initChat).
 *
 * destroyChat() clears chatChannelUserId (a later global fetch must not inherit a page's channel), and initChat()
 * called it AFTER setting the new page's channel, so from 2026-09-19 every fresh socket joined with no channel. On the
 * streamer's own channel page _isOwnChannelChat() was then false, chat took it for someone else's, and the streamer's
 * own messages were never read aloud there while everyone else's were (owner, 2026-10-17: Chat's queue had the TTS
 * delivered to stream 2628, the page skipped it). The broadcast page and the re-auth / account-switch reconnects also
 * opened the chat with no channel at all.
 *
 * initChat and destroyChat run here as written, on stub sockets; everything else they touch is a no-op.
 *
 *   node test/chat-channel-scope.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '../public/js/chat.js'), 'utf8');
function fn(name) {
    const start = src.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `${name} is in chat.js`);
    let depth = 0, end = src.indexOf('{', start);
    for (let i = end; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) { end = i + 1; break; }
    }
    return src.slice(start, end);
}

function load({ streaming = false, overrides = {} } = {}) {
    const sent = [];
    class FakeWS {
        constructor(url) { this.url = url; this.readyState = FakeWS.CONNECTING; FakeWS.last = this; }
        send(data) { sent.push(JSON.parse(data)); }
        close() { this.readyState = FakeWS.CLOSED; }
    }
    Object.assign(FakeWS, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
    const state = {
        WebSocket: FakeWS,
        window: { location: { hostname: 'openvibe.live', port: '', protocol: 'https:' } },
        localStorage: { getItem: () => 'tok' },
        isStreaming: () => streaming,
        getChatRenderTargetId: () => 'chat-messages',
        getChatEl: () => ({ messages: null }),
        refreshFeedCard: () => Promise.resolve(),
        hydrateActiveChatHistory: () => Promise.resolve(),
        CHAT_RECONNECT_BASE: 1000,
        _chatGuard: (ws) => ws,   // the connect timeout (12-10): a pass-through here
        console,
        ...overrides,
    };
    const names = ['chatWs', 'chatStreamId', 'chatChannelUserId', 'chatRenderTargetId', '_chatActive',
        '_chatIntentionalClose', '_chatReconnectDelay', '_chatReconnectTimer', '_bgBroadcastWs', '_bgBroadcastStreamId',
        '_fullscreenChatRecent', '_suppressNextAuthNotice', '_chatRejoinGen'];
    for (const n of names) state[n] = null;
    // Anything else the two functions touch (rendering, notices, widgets) is a no-op.
    const scope = new Proxy(state, {
        has: (t, k) => typeof k === 'string' && !(k in globalThis && !(k in t)),
        get: (t, k) => (k in t ? t[k] : () => undefined),
        set: (t, k, v) => { t[k] = v; return true; },
    });
    const run = new Function('scope', `with (scope) { ${fn('_chatIsScrollPart')}\n${fn('_chatRowCount')}\n${fn('initChat')}\n${fn('destroyChat')}\n return { initChat, destroyChat }; }`);
    return { ...run(scope), state, sent, FakeWS };
}

// A channel page while the streamer is live (app-channel.js: initChat(stream.id, stream.user_id)): a fresh socket
// joins with the channel, and the page knows whose chat it is.
{
    const { initChat, state, sent, FakeWS } = load();
    initChat(2628, 1);
    assert.strictEqual(state.chatChannelUserId, 1, 'the page keeps its channel after the fresh-socket teardown');
    FakeWS.last.readyState = FakeWS.OPEN;
    FakeWS.last.onopen();
    assert.deepStrictEqual(sent.map((m) => [m.type, m.streamId, m.channelUserId]), [['join', 2628, 1]]);
}

// An offline channel page (initChat(null, ch.user_id)): the join names the channel, or Chat puts the socket in global.
{
    const { initChat, state, sent, FakeWS } = load();
    initChat(null, 7);
    FakeWS.last.readyState = FakeWS.OPEN;
    FakeWS.last.onopen();
    assert.strictEqual(state.chatChannelUserId, 7);
    assert.deepStrictEqual(sent.map((m) => [m.streamId, m.channelUserId]), [[null, 7]]);
}

// Leaving for global chat still drops the channel (what destroyChat's reset is for).
{
    const { initChat, destroyChat, state } = load();
    initChat(null, 7);
    destroyChat(true);
    initChat(null);
    assert.strictEqual(state.chatChannelUserId, null);
}

// Back on the broadcast page while live: the background socket is reclaimed, and the channel set for this page stays.
{
    const { initChat, state, FakeWS } = load({ streaming: true });
    const bg = new FakeWS('wss://bg');
    bg.readyState = FakeWS.OPEN;
    Object.assign(state, { _bgBroadcastWs: bg, _bgBroadcastStreamId: 2628 });
    initChat(2628, 1);
    assert.strictEqual(state.chatWs, bg, 'the background socket is reused');
    assert.strictEqual(state.chatChannelUserId, 1);
}

// Same channel, new live part: the rendered scrollback is transplanted to the new surface and the new
// part's history/events are caught up (without clearing or refetching the old lines).
{
    const calls = [];
    const makeBox = (children = []) => {
        const box = {
            innerHTML: '', children: [], dataset: {},
            get firstChild() { return this.children[0] || null; },
            get childNodes() { return this.children; },
            appendChild(n) {
                if (n._parent) { const i = n._parent.children.indexOf(n); if (i >= 0) n._parent.children.splice(i, 1); }
                n._parent = box; box.children.push(n);
            },
        };
        for (const n of children) box.appendChild(n);
        return box;
    };
    const oldBox = makeBox([{ kind: 'old-row' }]);
    const newBox = makeBox();
    const { initChat, state, sent, FakeWS } = load({ overrides: {
        getChatRenderTargetId: () => 'new-chat',
        document: { getElementById: (id) => (id === 'old-chat' ? oldBox : id === 'new-chat' ? newBox : null) },
        getChatEl: () => ({ messages: newBox }),
        _catchUpRejoinedStream: (sid, box) => { calls.push([sid, box]); return Promise.resolve(); },
    } });
    const ws = new FakeWS('wss://same-channel');
    ws.readyState = FakeWS.OPEN;
    Object.assign(state, { chatWs: ws, chatStreamId: 501, chatChannelUserId: 1, chatRenderTargetId: 'old-chat', _chatActive: true });
    initChat(502, 1);
    assert.strictEqual(state.chatStreamId, 502, 'rejoined the same channel on the same socket');
    assert.strictEqual(newBox.children[0] && newBox.children[0].kind, 'old-row', 'rendered scrollback was transplanted');
    assert.deepStrictEqual(calls, [[502, newBox]], 'the new part history/events are caught up after rejoin');
    assert.strictEqual(newBox.dataset.channel, '1', 'the transplanted rows stay marked for their channel');
    assert.deepStrictEqual(sent.at(-1), { type: 'join', streamId: 502, channelUserId: 1, token: 'tok' });
    const genAfterRejoin = state._chatRejoinGen;
    const sentAfterRejoin = sent.length;
    initChat(502, 1);   // same stream + same render target: an early return must not cancel the catch-up
    assert.strictEqual(state._chatRejoinGen, genAfterRejoin, 'same-stream early init leaves the catch-up generation alone');
    assert.strictEqual(sent.length, sentAfterRejoin, 'no second join for the same stream');
    assert.deepStrictEqual(calls, [[502, newBox]], 'catch-up not restarted or cancelled');
}

// A list wearing Shared ov-scroll (data-ov-scroll="overlay end": Global chat, the broadcast page's chat) also holds the
// scroll's rail and its "Jump to the end" button. They are not rows: a transplant moves only the rows (the parts stay
// with their own list), and a list holding only them is empty, so its history is fetched.
{
    const cls = (...names) => ({ contains: (c) => names.includes(c) });
    const host = (children) => {
        const box = {
            innerHTML: '', children: [], dataset: {}, classList: cls('ovs-host', 'ovs-overlay'),
            get childNodes() { return this.children; },
            querySelectorAll(sel) {
                assert.strictEqual(sel, ':scope > .ovs-rail, :scope > .ovs-end');
                return this.children.filter((n) => n.classList && (n.classList.contains('ovs-rail') || n.classList.contains('ovs-end')));
            },
            appendChild(n) {
                if (n._parent) { const i = n._parent.children.indexOf(n); if (i >= 0) n._parent.children.splice(i, 1); }
                n._parent = box; box.children.push(n);
            },
        };
        for (const n of children) box.appendChild(n);
        return box;
    };
    const parts = () => [{ kind: 'rail', classList: cls('ovs-rail') }, { kind: 'jump', classList: cls('ovs-end') }];
    const rejoin = (oldBox, newBox) => {
        const calls = [];
        const { initChat, state, FakeWS } = load({ overrides: {
            getChatRenderTargetId: () => 'new-chat',
            document: { getElementById: (id) => (id === 'old-chat' ? oldBox : id === 'new-chat' ? newBox : null) },
            getChatEl: () => ({ messages: newBox }),
            _catchUpRejoinedStream: (sid, box) => { calls.push(['catch-up', sid, box]); return Promise.resolve(); },
            hydrateActiveChatHistory: (sid, o) => { calls.push(['hydrate', sid, o]); return Promise.resolve(); },
        } });
        const ws = new FakeWS('wss://same-channel');
        ws.readyState = FakeWS.OPEN;
        Object.assign(state, { chatWs: ws, chatStreamId: 501, chatChannelUserId: 1, chatRenderTargetId: 'old-chat', _chatActive: true });
        initChat(502, 1);
        return calls;
    };
    // The studio's chat (an ov-scroll list) to the channel page: the rows move, its rail and Jump stay home.
    const [rail, row, jump] = [parts()[0], { kind: 'row' }, parts()[1]];
    const studio = host([rail, row, jump]);
    const channel = host(parts());
    const calls = rejoin(studio, channel);
    assert.deepStrictEqual(channel.children.map((n) => n.kind), ['rail', 'jump', 'row'], 'only the rows are transplanted');
    assert.deepStrictEqual(studio.children.map((n) => n.kind), ['rail', 'jump'], 'the old list keeps its own scroll parts');
    assert.deepStrictEqual(calls.map((c) => c[0]), ['catch-up']);
    // Nothing on screen but the scroll parts, on either side: the new surface fetches its history.
    const empty = host(parts());
    assert.deepStrictEqual(rejoin(host(parts()), empty).map((c) => [c[0], c[2] && c[2].clear]), [['hydrate', true]],
        'a list holding only its scroll parts is empty: history is fetched');
    assert.deepStrictEqual(empty.children.map((n) => n.kind), ['rail', 'jump'], 'and no other list\'s parts arrive');
}
// The same stream, already connected: a list with only its scroll parts in it still fetches its history.
{
    const cls = (...names) => ({ contains: (c) => names.includes(c) });
    const list = {
        children: [{ classList: cls('ovs-rail') }, { classList: cls('ovs-end') }], classList: cls('ovs-host'),
        querySelectorAll() { return this.children; },
    };
    const calls = [];
    const { initChat, state, FakeWS } = load({ overrides: {
        getChatRenderTargetId: () => 'global-chat-messages',
        getChatEl: () => ({ messages: list }),
        hydrateActiveChatHistory: (sid, o) => { calls.push([sid, o]); return Promise.resolve(); },
    } });
    const ws = new FakeWS('wss://global');
    ws.readyState = FakeWS.OPEN;
    Object.assign(state, { chatWs: ws, chatStreamId: null, chatRenderTargetId: 'global-chat-messages', _chatActive: true });
    initChat(null);
    assert.deepStrictEqual(calls, [[null, { clear: true }]], 'an open socket with an empty (scroll parts only) list hydrates');
}

// The callers that reopen a chat pass its channel on: the broadcast page (its own channel), the re-auth reconnect and
// the account switch.
const bcast = fs.readFileSync(path.join(__dirname, '../public/js/broadcast.js'), 'utf8');
assert.match(bcast, /initChat\(streamId, \(typeof currentUser !== 'undefined' && currentUser && currentUser\.id\) \|\| null\)/);
assert.match(src, /if \(sid \|\| ch\) initChat\(sid \|\| null, ch\);/);
assert.match(src, /destroyChat\(true\);\s*initChat\(sid \|\| null, ch\);/);

console.log('chat-channel-scope: ok');

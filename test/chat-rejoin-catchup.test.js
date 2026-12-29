'use strict';
// Staying through a break on the same channel: initChat keeps the rendered scrollback and rejoins the
// new stream row on the same socket, so it must catch up the new part's history/events and dedupe by
// event ID (and message ID) against what is already rendered, including rows that arrived live.
//   node test/chat-rejoin-catchup.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'chat.js'), 'utf8');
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

function makeContainer() {
    return {
        renderedEvents: new Set(['5']),       // an event from the previous stream is on screen
        renderedMessages: new Set(['10']),    // its chat rows are on screen too
        dataset: {},
        querySelector(sel) {
            let m = /data-stream-ev-id="([^"]+)"/.exec(sel);
            if (m) return this.renderedEvents.has(m[1]) ? {} : null;
            m = /data-msg-id="([^"]+)"/.exec(sel);
            if (m) return this.renderedMessages.has(m[1]) ? {} : null;
            return null;
        },
    };
}

(async () => {
    const container = makeContainer();
    const drawnEvents = [], drawnMessages = [];
    let payload = null;
    let deferred = null;
    const state = {
        container,
        drawnEvents, drawnMessages,
        chatStreamId: 502,
        _chatRejoinGen: 0,
        _chatActiveScope: () => 'c7',
        _chatObserveRemoved: () => {},
        clearedAt: 0,   // a room clear's time: stream events at or before it are not caught up
        _chatKeepEvent: (ev, scope) => scope === 'c7' && Date.parse(ev.timestamp) > state.clearedAt,
        _chatRowAlreadyRendered: (element, id) => !!element.querySelector(`[data-msg-id="${id}"]`),
        getChatEl: () => ({ messages: state.container }),
        CSS: { escape: (v) => String(v) },
        chatSettings: { showTimestamps: false, autoScroll: true },
        _loadingHistory: false,
        _chatPinned: true,
        scrollChatToBottom: () => {},
        asked: [],
        api: (url) => { state.asked.push(url); return state.down ? Promise.reject(new Error('offline')) : deferred ? deferred.promise : Promise.resolve(payload); },
        chatChannelUserId: 7,
        newest: null,
        _chatNewestId: () => state.newest,
        _chatRoomKey: (id) => (id ? `s${id}` : 'c7'),
        stale: 0, fresh: 0, removed: [], hydrated: [],
        _chatStaleLater: () => { state.stale++; },
        _chatStaleDone: () => { state.fresh++; },
        renderChatStreamHops: () => {},
        removeMessagesFromDom: (ids) => { state.removed.push(...ids); },
        hydrateActiveChatHistory: (id) => { state.hydrated.push(id); return Promise.resolve(); },
        renderStreamEventCard: (ev) => {
            state.container.renderedEvents.add(String(ev.id));
            state.container._events = (state.container._events || 0) + 1;
            drawnEvents.push(Number(ev.id));
        },
        _renderHistoryMainMsg: (m) => {
            state.container.renderedMessages.add(String(m.id));
            drawnMessages.push(Number(m.id));
        },
    };
    vm.runInContext('async ' + fn('_catchUpRejoinedStream'), vm.createContext(state));

    // Catch-up after rejoin: old rows skipped, the new part's persisted resume card and chat row added.
    payload = {
        messages: [{ id: 10, message: 'old row', timestamp: '2026-12-18T10:00:00Z' }, { id: 11, message: 'new row', timestamp: '2026-12-18T10:01:00Z' }],
        events: [
            { id: 5, kind: 'device', device: 'phone', timestamp: '2026-12-18T10:00:05Z' },
            { id: 6, kind: 'reconnect', gap_s: 25, timestamp: '2026-12-18T10:00:30Z' },
        ],
    };
    await vm.runInContext('_catchUpRejoinedStream(502, container)', state);
    assert.deepStrictEqual(state.asked, ['/chat/502/history?limit=500'], 'no line on screen: the newest page');
    assert.deepStrictEqual([state.container.dataset.room, state.container.dataset.channel, state.fresh], ['s502', '7', 1], 'the pane is the new stream\'s, of the same channel, and up to date');
    assert.deepStrictEqual(drawnEvents, [6], 'the new part’s resume event is caught up once');
    assert.deepStrictEqual(drawnMessages, [11], 'old message id 10 is not duplicated; new row 11 is added');
    assert.strictEqual(state._loadingHistory, false, 'history-loading flag restored');

    // Re-running with the same page (and a row that arrived live during the fetch) does not duplicate
    // any event ID or message ID; only genuinely new IDs are rendered.
    state.container.renderedEvents.add('7');   // the socket push of the resume event already rendered it
    payload = {
        messages: [
            { id: 10, timestamp: '2026-12-18T10:00:00Z' },
            { id: 11, timestamp: '2026-12-18T10:01:00Z' },
            { id: 12, timestamp: '2026-12-18T10:02:00Z' },
        ],
        events: [
            { id: 5, kind: 'device', device: 'phone', timestamp: '2026-12-18T10:00:05Z' },
            { id: 6, kind: 'reconnect', gap_s: 25, timestamp: '2026-12-18T10:00:30Z' },
            { id: 7, kind: 'reconnect', gap_s: 9, timestamp: '2026-12-18T10:01:30Z' },
            { id: 8, kind: 'source', from_source: 'camera', to_source: 'screen', timestamp: '2026-12-18T10:02:30Z' },
        ],
    };
    await vm.runInContext('_catchUpRejoinedStream(502, container)', state);
    assert.deepStrictEqual(drawnEvents, [6, 8], 'event IDs already on screen (6 live-rendered, 7 pushed) are deduped');
    assert.deepStrictEqual(drawnMessages, [11, 12], 'only the new chat row is added');

    // After a room clear, a catch-up does not bring back the stream events the clear removed.
    state.clearedAt = Date.parse('2026-12-18T10:02:45Z');
    payload = { messages: [], events: [
        { id: 9, kind: 'reconnect', gap_s: 4, timestamp: '2026-12-18T10:02:40Z' },
        { id: 10, kind: 'reconnect', gap_s: 6, timestamp: '2026-12-18T10:02:50Z' },
    ] };
    await vm.runInContext('_catchUpRejoinedStream(502, container)', state);
    assert.deepStrictEqual(drawnEvents, [6, 8, 10], 'a stream event from before the clear is not caught up');
    state.clearedAt = 0;
    drawnEvents.pop();   // the navigation checks below count the cards from before this case

    // A late fetch for stream 503 must not append after navigating to stream 504, even on the same container.
    let release;
    deferred = { promise: new Promise((r) => { release = r; }) };
    state.chatStreamId = 503;
    const waiting = vm.runInContext('_catchUpRejoinedStream(503, container)', state);
    state.chatStreamId = 504;   // initChat/destroyChat bumps this navigation generation too
    vm.runInContext('_chatRejoinGen++', state);
    release({ messages: [{ id: 99, timestamp: '2026-12-18T10:03:00Z' }], events: [{ id: 99, kind: 'reconnect', gap_s: 1, timestamp: '2026-12-18T10:03:00Z' }] });
    await waiting;
    assert.deepStrictEqual(drawnMessages, [11, 12], 'a late fetch from stream 503 never appends into stream 504');
    assert.deepStrictEqual(drawnEvents, [6, 8], 'no stale event cards from the previous stream navigation');

    // Donation/goal rows keep their message id on the DOM node for catch-up dedupe, and history/catch-up
    // rendering suppresses their TTS (live donation rows still speak).
    {
        const nodes = [];
        const spoken = [];
        const ctx = {
            window: { ovVibes: { text: (n) => String(n) } },
            document: { getElementById: (id) => (id === 'tts-checkbox' ? { checked: true } : null), createElement: () => ({ dataset: {}, innerHTML: '', className: '', querySelector: () => null }) },
            _chatRowReply: (el, reply) => { el._ovReply = reply; }, _chatEventReply: (_, id, title) => ({id,title}),
            esc: (v) => String(v), parseEmotes: (v) => String(v), chatNameAttrs: () => '',
            _chatUserScrolledUp: false, _onNewChatMessageWhileScrolledUp: () => {}, scrollChat: () => {},
            queueFullscreenChatEntry: () => {}, speakTTS: (t) => spoken.push(t), spawnChatParticles: () => {},
            goalArtHTML: () => '',
            _loadingHistory: false, _chatHydrating: false,
            getChatEl: () => ({ messages: { appendChild: (el) => nodes.push(el), querySelector: () => null } }),
            CSS: { escape: String },
        };
        const state = src.slice(src.indexOf('const _chatDelivery = new Map();'), src.indexOf('let _fcwHistoryBuffer'));
        vm.runInContext(`const chatChannelUserId = 7, _chatStaging = null;
            ${state}
            ${fn('_parseMsgTime')}
            ${fn('addDonationMessage')}
            ${fn('addDonationGoalMessage')}
            ${fn('_renderHistoryMainMsg')}`, vm.createContext(ctx));
        ctx._loadingHistory = true;
        vm.runInContext("_renderHistoryMainMsg({ id: 21, message_type: 'donation', metadata: { kind: 'donation', username: 'Ana', amount: 5, message: 'for the stream' } })", ctx);
        assert.strictEqual(nodes.at(-1).dataset.msgId, '21', 'catch-up donation row keeps its message id');
        assert.deepStrictEqual(spoken, [], 'history/catch-up donation does not replay TTS');
        ctx._loadingHistory = false;
        vm.runInContext("_renderHistoryMainMsg({ id: 22, message_type: 'donation', metadata: { kind: 'donation', username: 'Bea', amount: 3, message: 'live' } })", ctx);
        assert.strictEqual(nodes.at(-1).dataset.msgId, '22');
        assert.strictEqual(spoken.length, 1, 'a live donation row still speaks');
        ctx._loadingHistory = true;
        vm.runInContext("_renderHistoryMainMsg({ id: 23, message_type: 'donation', metadata: { kind: 'goal-reached', title: 'Rent', target: 100, by: 'chat' } })", ctx);
        assert.strictEqual(nodes.at(-1).dataset.msgId, '23', 'catch-up goal card keeps its message id');
        assert.strictEqual(spoken.length, 1, 'history/catch-up goal card does not replay TTS');
        ctx._loadingHistory = false;
        vm.runInContext("_renderHistoryMainMsg({ id: 24, message_type: 'donation', metadata: { kind: 'goal-reached', title: 'Rent', target: 100, by: 'chat' } })", ctx);
        assert.strictEqual(nodes.at(-1).dataset.msgId, '24');
        assert.strictEqual(spoken.length, 2, 'a live goal-reached card still speaks');
    }

    // 12-28: the lines on screen stay and only newer ones are read; a failed read is tried again, a gap too big for
    // one read is drawn as the newest page.
    state.asked = []; state.newest = 12; state.chatStreamId = 503; deferred = null;
    payload = { messages: [{ id: 13, timestamp: '2026-12-18T10:03:00Z' }], complete: true, deleted_ids: [11], events: [] };
    await vm.runInContext('_catchUpRejoinedStream(503, container)', state);
    assert.deepStrictEqual(state.asked, ['/chat/503/history?after_id=12&limit=500'], 'the read starts after the newest id on screen');
    assert.deepStrictEqual(state.removed, [11], 'a line deleted meanwhile goes');
    assert.strictEqual(drawnMessages.at(-1), 13, 'the newer line is added');
    state.chatStreamId = null; state.asked = [];
    await vm.runInContext('_catchUpRejoinedStream(null, container)', state);
    assert.deepStrictEqual(state.asked, ['/chat/channel/7/history?after_id=12&limit=500'], 'with no stream, the channel\'s history');
    state.chatStreamId = 504; state.down = true;
    await vm.runInContext('_catchUpRejoinedStream(504, container)', state);
    assert.deepStrictEqual([state.stale, state.container.dataset.room], [1, 'c7'], 'a failed read is tried again, and the pane is not called the new stream\'s');
    state.down = false; payload = { messages: [], complete: false, events: [] };
    await vm.runInContext('_catchUpRejoinedStream(504, container)', state);
    assert.deepStrictEqual([state.hydrated, state.container.dataset.room], [[504], 's504'], 'more than one read brings: the newest page');

    console.log('chat rejoin catch-up: new part history/events merged, deduped by event and message IDs');
})().catch((e) => { console.error(e); process.exit(1); });

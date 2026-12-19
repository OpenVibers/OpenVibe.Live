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
        getChatEl: () => ({ messages: state.container }),
        CSS: { escape: (v) => String(v) },
        chatSettings: { showTimestamps: false, autoScroll: true },
        _loadingHistory: false,
        _chatPinned: true,
        scrollChatToBottom: () => {},
        api: () => (deferred ? deferred.promise : Promise.resolve(payload)),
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

    // A fetch that resolves after a newer catch-up or a surface change is ignored.
    let release;
    deferred = { promise: new Promise((r) => { release = r; }) };
    const waiting = vm.runInContext('_catchUpRejoinedStream(503, container)', state);
    state.container = makeContainer();
    release({ messages: [{ id: 99, timestamp: '2026-12-18T10:03:00Z' }], events: [{ id: 99, kind: 'reconnect', gap_s: 1, timestamp: '2026-12-18T10:03:00Z' }] });
    await waiting;
    assert.deepStrictEqual(drawnMessages, [11, 12], 'a stale fetch after the surface changed renders nothing');

    console.log('chat rejoin catch-up: new part history/events merged, deduped by event and message IDs');
})().catch((e) => { console.error(e); process.exit(1); });

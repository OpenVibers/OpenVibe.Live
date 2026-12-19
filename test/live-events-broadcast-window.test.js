'use strict';
/**
 * One go-live announce per broadcast window (continuity, R1218-1812-1): a resumed
 * part in a NEW slot within the 30-minute grace is a repeat (toast suppressed,
 * chat live-link deduped on the window key); a deliberate end closes the window
 * so the next go-live announces fresh; an expired window re-announces.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/live-events-broadcast-window.test.js
 */
const assert = require('assert');
const path = require('path');

(async () => {
    const delivery = require('../server/chat/chat-delivery');
    const sent = [];
    const origMessage = delivery.message, origAfter = delivery.after;
    delivery.message = (m) => { sent.push(m); return m; };
    delivery.after = (p, cb) => { if (typeof cb === 'function') cb(); };

    const liveEvents = require('../server/streaming/live-events');
    const writes = [];
    const closeHandlers = [];
    const fakeReq = { headers: { 'user-agent': 'continuity-test' }, on: (ev, fn) => { if (ev === 'close') closeHandlers.push(fn); } };
    const fakeRes = { writeHead() {}, write(s) { writes.push(String(s)); }, end() {} };
    liveEvents.subscribe(fakeReq, fakeRes);
    const broadcasts = () => writes.join('').split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5).trim()));
    const alex = { id: 7, username: 'alex', display_name: 'Alex', subject_id: 'usr_' + 'A'.repeat(26) };
    const sam = { id: 8, username: 'sam', display_name: 'Sam', subject_id: 'usr_' + 'B'.repeat(26) };

    const realNow = Date.now;
    let now = 1700000000000;
    Date.now = () => now;
    try {
        liveEvents.announceGoLive({ id: 100, managed_stream_id: 11, user_id: 7, title: 'One' }, alex);
        assert.strictEqual(broadcasts().at(-1).repeat, false, 'first announce is fresh');
        assert.strictEqual(sent.length, 1, 'first announce posts the chat live link');
        const key1 = sent[0].key;
        assert.match(key1, /^live:link:7:\d+$/, 'chat key is per channel window');

        now += 5 * 60 * 1000;
        liveEvents.announceGoLive({ id: 101, managed_stream_id: 12, user_id: 7, title: 'One resumed' }, alex);
        assert.strictEqual(broadcasts().at(-1).repeat, true, 'resume in a new slot inside grace is a repeat');
        assert.strictEqual(sent.length, 1, 'resume posts no second live line');

        liveEvents.announceGoLive({ id: 200, managed_stream_id: 21, user_id: 8, title: 'Sam' }, sam);
        assert.strictEqual(broadcasts().at(-1).repeat, false, 'another channel announces fresh');

        liveEvents.announceEnded({ id: 101, user_id: 7 });
        liveEvents.announceGoLive({ id: 102, managed_stream_id: 13, user_id: 7, title: 'Fresh' }, alex);
        assert.strictEqual(broadcasts().at(-1).repeat, false, 'after a deliberate end the next go-live is fresh');
        assert.strictEqual(sent.length, 3, 'deliberate-end broadcast posts its own line');
        assert.notStrictEqual(sent.at(-1).key, key1, 'a new broadcast window gets a new chat key');

        now += 31 * 60 * 1000;
        liveEvents.announceGoLive({ id: 103, managed_stream_id: 14, user_id: 7, title: 'Later' }, alex);
        assert.strictEqual(broadcasts().at(-1).repeat, false, 'an expired grace window re-announces');
        console.log('live-events-broadcast-window: resume dedupe, deliberate-end reset, expiry all pass');
    } finally {
        Date.now = realNow;
        delivery.message = origMessage; delivery.after = origAfter;
        for (const fn of closeHandlers) fn();
        liveEvents.closeAll();
    }
})().catch((e) => { console.error(e); process.exit(1); });

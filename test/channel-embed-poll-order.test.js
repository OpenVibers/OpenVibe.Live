'use strict';
// The channel embed polls its channel every 15 s; two polls can overlap (a slow answer, a tab that wakes and asks again).
// An older answer that arrives after a newer one must not undo it: a stream that just ended must not come back from a
// stale "live", and a stream that just started must not be torn down by a stale "offline" or a stale failed request
// (the review of Shared #965, 12-21). Runs the real public/js/channel-embed.js in linkedom with a fetch this test answers.
//   node test/channel-embed-poll-order.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseHTML } = require('linkedom');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'channel-embed.js'), 'utf8');
const LIVE = { channel: { username: 'alex', display_name: 'alex' }, liveStreams: [{ id: 9, is_live: true, title: 'Now', viewer_count: 3 }] };
const OFF = { channel: { username: 'alex', display_name: 'alex', avatar_url: '' }, liveStreams: [] };

function embed() {
    const { document } = parseHTML(`<!doctype html><html><body>
        <div id="video-container" data-ov-embed-origins="[]"><video id="video-element"></video></div>
        <div id="live" hidden></div><div id="offline"></div><div id="gate"></div><button id="continue"></button></body></html>`);
    const asks = [];
    const log = [];
    let tick = null;
    const win = {};
    const env = {
        document, window: win, parent: win,
        location: { pathname: '/embed/alex' },
        fetch: () => new Promise((resolve, reject) => asks.push({ resolve, reject })),
        setInterval: (f) => { tick = f; return 1; },
        setTimeout: (f) => { f(); return 1; },
        addEventListener: () => {},
        initPlayer: (s) => { log.push(`start ${s.id}`); return true; },
        destroyPlayer: () => log.push('stop'),
    };
    const keys = Object.keys(env);
    new Function(...keys, src)(...keys.map((k) => env[k]));
    const answer = async (i, body) => {
        if (body === 'fail') asks[i].reject(new Error('offline'));
        else asks[i].resolve({ ok: true, json: async () => body });
        await new Promise((r) => setImmediate(r));
    };
    const live = () => !document.getElementById('live').hidden;
    return { asks, log, answer, poll: () => tick(), live };
}

(async () => {
    // a stream that ended: the newer "offline" lands first, the older "live" after it is dropped
    {
        const e = embed();
        e.poll();
        assert.equal(e.asks.length, 2, 'the first load and a second poll are both in flight');
        await e.answer(1, OFF);
        await e.answer(0, LIVE);
        assert.deepEqual(e.log, [], 'the stale "live" does not start the ended stream');
        assert.equal(e.live(), false, 'and the LIVE badge stays off');
    }
    // a stream that started: the newer "live" lands first, the older "offline" and a failed request after it are dropped
    {
        const e = embed();
        e.poll(); e.poll();
        await e.answer(2, LIVE);
        assert.deepEqual(e.log, ['start 9'], 'the newest answer starts the stream');
        await e.answer(0, OFF);
        await e.answer(1, 'fail');
        assert.deepEqual(e.log, ['start 9'], 'stale answers do not stop it');
        assert.equal(e.live(), true, 'and LIVE stays on');
    }
    // answers in order still apply one after another
    {
        const e = embed();
        await e.answer(0, LIVE);
        e.poll();
        await e.answer(1, OFF);
        assert.deepEqual(e.log, ['start 9', 'stop'], 'a newer "offline" still ends the stream');
        assert.equal(e.live(), false);
    }
    console.log('channel-embed-poll-order: an older poll never undoes a newer one; in-order answers still apply');
})().catch((err) => { console.error(err && err.stack ? err.stack.split('\n').slice(0, 3).join(' | ') : err); process.exit(1); });

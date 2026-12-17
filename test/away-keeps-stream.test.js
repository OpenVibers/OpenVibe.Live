'use strict';
// Leaving the studio for another app keeps the stream (2026-12-17, stream 3407: the owner was in another app for 9
// minutes; the server waited its 5 and ended the stream at 04:25; the studio came back at 04:27 and sent its picture
// into the ended stream, "No picture" and 0 viewers). What this proves:
//   - a studio that said "away" is waited for 30 minutes after its connection drops; any other drop 5; "back" resets it;
//     viewers are told the same wait;
//   - an ended stream refuses its broadcaster with 4005, and the page stops and says so rather than sending to nobody;
//   - the page says away on hiding and back on showing;
//   - the page reports its send connection's changes and weak sending (fps, limit, kbps, rtt) to the server's log.
//   node test/away-keeps-stream.test.js

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const server = require('../server/streaming/broadcast-server');

(async () => {
    const ws = () => { const sent = []; return { readyState: WebSocket.OPEN, bufferedAmount: 0, send: (m) => sent.push(JSON.parse(m)), sent }; };
    const timers = [];
    const realSetTimeout = global.setTimeout;
    const realClearTimeout = global.clearTimeout;
    global.setTimeout = (fn, ms) => { const t = { fn, ms, cleared: false, unref() {} }; timers.push(t); return t; };
    global.clearTimeout = (t) => { if (t) t.cleared = true; };
    const log = console.log;
    console.log = () => {};
    try {
        const history = require('../server/streaming/stream-history');
        history.broadcasterLeft = () => {};
        const streamId = 3407;
        const drop = (away) => {
            const broadcaster = ws();
            const viewer = ws();
            const client = { role: 'broadcaster', streamId, peerId: 'peer-1', user: { id: 1 } };
            server.rooms.set(streamId, { broadcaster, viewers: new Map([['peer-2', viewer]]) });
            server.clients.set(broadcaster, client);
            if (away != null) server.handleMessage(broadcaster, { type: 'away', away });
            timers.length = 0;
            server.handleDisconnect(broadcaster);
            const grace = timers.filter((t) => !t.cleared).map((t) => t.ms);
            const told = viewer.sent.find((m) => m.type === 'broadcaster-disconnected');
            server.rooms.delete(streamId);
            return { grace, told };
        };
        const away = drop(true);
        assert.deepStrictEqual(away.grace, [30 * 60 * 1000], 'a studio that said away is waited for 30 minutes');
        assert.strictEqual(away.told.graceMs, 30 * 60 * 1000, 'viewers wait as long');
        assert.strictEqual(away.told.away, true);
        assert.deepStrictEqual(drop(null).grace, [5 * 60 * 1000], 'any other drop: 5 minutes');
        assert.deepStrictEqual(drop(false).grace, [5 * 60 * 1000], 'a studio that came back is a plain drop again');

        // Only the stream's own broadcaster can say it: a viewer's "away" changes nothing.
        const b = ws(), v = ws();
        server.rooms.set(streamId, { broadcaster: b, viewers: new Map([['peer-9', v]]) });
        server.clients.set(v, { role: 'viewer', streamId, peerId: 'peer-9' });
        server.handleMessage(v, { type: 'away', away: true });
        assert.ok(!server.rooms.get(streamId)._awayAt, "a viewer cannot set the broadcaster's wait");
        server.rooms.delete(streamId);
        server.clients.delete(v);
    } finally {
        global.setTimeout = realSetTimeout;
        global.clearTimeout = realClearTimeout;
        console.log = log;
    }

    const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    const srv = read('server/streaming/broadcast-server.js');
    const own = srv.indexOf("ws.close(4003, 'Not your stream');");
    const ended = srv.indexOf("ws.close(4005, 'Stream ended');");
    assert.ok(own > 0 && ended > own && /if \(!stream\.is_live\) \{/.test(srv.slice(own, ended)),
        'after the ownership check, an ended stream refuses its broadcaster with 4005');
    assert.ok(/AWAY_GRACE_MS = Math\.max\(RESUME_GRACE_MS, Number\(process\.env\.BROADCAST_AWAY_GRACE_MS\) \|\| 30 \* 60 \* 1000\)/.test(srv));
    assert.ok(/VALUES \([^)]*1, ov_now\(\)\) RETURNING id/.test(read('server/db/database.js')), 'a new stream is live from its creation, so 4005 never meets a fresh one');

    const page = read('public/js/broadcast.js');
    assert.ok(/if \(document\.hidden\) \{ _bcHiddenAt = Date\.now\(\); _bcSayAway\(true\); return; \}/.test(page), 'hiding says away');
    assert.ok(/_bcHiddenAt = 0;\s*_bcSayAway\(false\);/.test(page), 'showing says back');
    const close = page.slice(page.indexOf('if (ev.code === 4005) {'), page.indexOf('if (ev.code === 4005) {') + 700);
    assert.ok(/cleanupStream\(streamId\);/.test(close) && /showStreamManager\(\)/.test(close) && /Tap Go live to start again/.test(close),
        'an ended stream stops the studio and says so');
    assert.ok(page.indexOf('if (ev.code === 4005) {') > page.indexOf('if (ss.signalingWs !== ws) return;'), 'only for the current socket');
    assert.ok(/_bcCamDiag\(getStreamState\(streamId\), 'sfu-' \+ connState/.test(page), 'send connection changes are logged');
    const stats = page.slice(page.indexOf('async function _bcSendStats('), page.indexOf('async function _bcSendStats(') + 2200);
    assert.ok(/qualityLimitationReason/.test(stats) && /framesPerSecond/.test(stats) && /'send-weak'/.test(stats) && /'send-first'/.test(stats),
        'weak sending is logged with its fps and limit');
    assert.ok(/if \(state\.statsTimer\) \{ clearInterval\(state\.statsTimer\); state\.statsTimer = null; \}/.test(page), 'the sampler stops with the producer');

    console.log('away-keeps-stream: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });

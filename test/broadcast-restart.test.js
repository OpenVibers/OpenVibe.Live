/**
 * Deploy announce (plan-continuity-1217): before a graceful shutdown closes the signalling sockets, Live tells every
 * live studio "server-restarting" with a short reconnect delay. The studio's page reconnects within a few hundred
 * milliseconds (rising to 3 s) until the restarted process answers, so the broadcast carries on as a new part instead
 * of waiting out the normal 3 s -> 15 s unannounced-drop backoff.
 *
 *   node test/broadcast-restart.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const bc = fs.readFileSync(path.join(root, 'public', 'js', 'broadcast.js'), 'utf8');
const index = fs.readFileSync(path.join(root, 'server', 'index.js'), 'utf8');

function extract(src, name) {
    const m = new RegExp(`(?:async )?function ${name}\\(`).exec(src);
    assert.ok(m, `${name}() must exist`);
    let i = src.indexOf('{', m.index), depth = 0;
    for (; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) return src.slice(m.index, i + 1);
    }
    throw new Error(`unbalanced ${name}`);
}

(async () => {
    // ── server: announce only to open broadcaster sockets, with bounded timing ──
    const BroadcastServer = require('../server/streaming/broadcast-server').constructor;
    const server = new BroadcastServer();
    const sent = [];
    const ws = (id, readyState = 1) => ({ readyState, bufferedAmount: 0, send: (data) => sent.push([id, JSON.parse(data)]) });
    const broadcaster = ws('b');
    const viewer = ws('v');
    const closed = ws('c', 3);
    server.clients.set(broadcaster, { role: 'broadcaster', peerId: 'peer-1', streamId: 7 });
    server.clients.set(viewer, { role: 'viewer', peerId: 'peer-2', streamId: 7 });
    server.clients.set(closed, { role: 'broadcaster', peerId: 'peer-3', streamId: 8 });
    assert.strictEqual(server.announceRestart({ reconnectInMs: 500 }), 1, 'only the open broadcaster is told');
    assert.deepStrictEqual(sent.map(([id, msg]) => [id, msg.type, msg.reconnectInMs]), [['b', 'server-restarting', 500]]);
    assert.ok(sent[0][1].graceMs >= 30000, 'carries the hold duration for diagnostics');

    sent.length = 0;
    server.announceRestart({ reconnectInMs: 99999 });
    assert.strictEqual(sent[0][1].reconnectInMs, 3000, 'clamped to 3 s at the top');
    sent.length = 0;
    server.announceRestart({ reconnectInMs: 1 });
    assert.strictEqual(sent[0][1].reconnectInMs, 250, 'clamped to 250 ms at the bottom');

    // Shutdown sends the frame before it closes sockets.
    assert.match(index, /beforeDrain: async \(\) => \{[\s\S]{0,500}broadcastServer\.announceRestart\(\{ reconnectInMs: 500 \}\)[\s\S]{0,1200}broadcastServer\.close\(\)/, 'shutdown announces the restart first');
    console.log('OK server announces a restart to live broadcasters only, with bounded timing');

    // ── client: announced updates use a quick reconnect ladder instead of the normal backoff ──
    const helpers = new Function(`const BC_SERVER_RESTART_MS = 60000;\n${extract(bc, '_bcServerRestarting')}\n${extract(bc, '_bcServerRestartReconnectDelay')}\nreturn { _bcServerRestarting, _bcServerRestartReconnectDelay };`)();
    const ss = { signalingReconnectDelay: 3000 };
    assert.strictEqual(helpers._bcServerRestartReconnectDelay(ss, 1000), null, 'no announcement: normal reconnect path');
    helpers._bcServerRestarting(ss, { reconnectInMs: 500 }, 1000);
    assert.strictEqual(ss._serverRestartAt, 1000);
    assert.strictEqual(helpers._bcServerRestartReconnectDelay(ss, 1000), 500);
    assert.strictEqual(helpers._bcServerRestartReconnectDelay(ss, 1000), 750);
    assert.strictEqual(helpers._bcServerRestartReconnectDelay(ss, 1000), 1125);
    assert.strictEqual(helpers._bcServerRestartReconnectDelay(ss, 1000), 1688);
    assert.strictEqual(helpers._bcServerRestartReconnectDelay(ss, 1000), 2532);
    assert.strictEqual(helpers._bcServerRestartReconnectDelay(ss, 1000), 3000);
    assert.strictEqual(helpers._bcServerRestartReconnectDelay(ss, 1000), 3000, 'capped at 3 s during the update');
    assert.strictEqual(helpers._bcServerRestartReconnectDelay(ss, 1000 + 60001), null, 'an old announcement expires');
    helpers._bcServerRestarting(ss, { reconnectInMs: 'junk' }, 2000);
    assert.strictEqual(ss._serverRestartReconnectMs, 500, 'a bad delay falls back to 500 ms');

    // Wiring: the message is handled, successful connect clears it, onclose uses the ladder, and shutdown runs it.
    assert.match(bc, /case 'server-restarting':[\s\S]{0,300}_bcServerRestarting\(ss, msg\);/, 'the studio handles server-restarting');
    assert.match(bc, /ws\.onopen = \(\) => \{[\s\S]{0,500}ss\._serverRestartAt = 0;/, 'a successful reconnect clears the announcement');
    assert.match(bc, /const restartDelay = _bcServerRestartReconnectDelay\(ss\);[\s\S]{0,900}const delay = restartDelay != null \? restartDelay : ss\.signalingReconnectDelay;/, 'onclose uses the fast ladder');
    console.log('OK a studio reconnects quickly after an announced update and returns to normal backoff afterwards');
    console.log('broadcast restart: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });

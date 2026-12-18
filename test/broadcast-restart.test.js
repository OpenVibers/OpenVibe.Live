/**
 * Deploy announce (plan-continuity-1217): before a graceful shutdown closes the signalling sockets, Live stops
 * admitting new broadcasts and tells every live studio "server-restarting" with a short reconnect delay. The studio
 * keeps retrying quickly until the server's authenticated welcome on the current socket, and stale sockets (replaced
 * during a reconnect) cannot reset the active retry/status state.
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
function scoped(fixtures, body) {
    const scope = new Proxy(fixtures, {
        has: (t, k) => typeof k === 'string',
        get: (t, k) => (k === Symbol.unscopables ? undefined : (k in t ? t[k] : globalThis[k])),
        set: (t, k, v) => { t[k] = v; return true; },
    });
    // eslint-disable-next-line no-new-func
    return new Function('scope', `with (scope) { ${body} }`)(scope);
}

(async () => {
    // ── server: announce only to open broadcaster sockets, with bounded timing; drain refuses new admissions ──
    const BroadcastServer = require('../server/streaming/broadcast-server').constructor;
    const server = new BroadcastServer();
    assert.strictEqual(server.isDraining(), false);
    const sent = [];
    const ws = (id, readyState = 1) => ({ readyState, bufferedAmount: 0, send: (data) => sent.push([id, JSON.parse(data)]) });
    const broadcaster = ws('b');
    const viewer = ws('v');
    const closed = ws('c', 3);
    server.clients.set(broadcaster, { role: 'broadcaster', peerId: 'peer-1', streamId: 7 });
    server.clients.set(viewer, { role: 'viewer', peerId: 'peer-2', streamId: 7 });
    server.clients.set(closed, { role: 'broadcaster', peerId: 'peer-3', streamId: 8 });
    assert.strictEqual(server.announceRestart({ reconnectInMs: 500 }), 1, 'only the open broadcaster is told');
    assert.strictEqual(server.isDraining(), true, 'the announced process is draining');
    assert.deepStrictEqual(sent.map(([id, msg]) => [id, msg.type, msg.reconnectInMs]), [['b', 'server-restarting', 500]]);
    assert.ok(sent[0][1].graceMs >= 30000, 'carries the hold duration for diagnostics');

    // A new upgrade during drain gets a 503 rather than entering the old process.
    const writes = [];
    let destroyed = false;
    const raw = { write: (s) => writes.push(String(s)), destroy: () => { destroyed = true; } };
    assert.strictEqual(server.handleUpgrade({ url: '/ws/broadcast?streamId=7&role=broadcaster' }, raw, null), true);
    assert.match(writes[0] || '', /^HTTP\/1\.1 503 Service Unavailable/, 'draining process refuses the upgrade');
    assert.strictEqual(destroyed, true);

    // A socket already inside handleConnection (for example after an awaited auth check) is closed 1013 on drain.
    let closedWs = null;
    const pending = { on() {}, close(code, reason) { closedWs = [code, reason]; } };
    await server.handleConnection(pending, { url: '/ws/broadcast?streamId=7&role=broadcaster', headers: {} });
    assert.deepStrictEqual(closedWs, [1013, 'Server restarting'], 'draining process closes pending broadcasters');

    sent.length = 0;
    server.announceRestart({ reconnectInMs: 99999 });
    assert.strictEqual(sent[0][1].reconnectInMs, 3000, 'clamped to 3 s at the top');
    sent.length = 0;
    server.announceRestart({ reconnectInMs: 1 });
    assert.strictEqual(sent[0][1].reconnectInMs, 250, 'clamped to 250 ms at the bottom');

    // Shutdown stops admission up front and sends the frame before it closes sockets.
    assert.match(index, /_shuttingDown = true;[\s\S]{0,500}broadcastServer\.beginDrain\(\)/, 'drain starts before upgrades can be admitted');
    assert.match(index, /beforeDrain: async \(\) => \{[\s\S]{0,500}broadcastServer\.announceRestart\(\{ reconnectInMs: 500 \}\)[\s\S]{0,1200}broadcastServer\.close\(\)/, 'shutdown announces the restart first');
    assert.match(index, /const broadcastPath = url\.startsWith\('\/ws\/broadcast'\);[\s\S]{0,500}refuseDrainingBroadcastUpgrade\(socket\)/, 'upgrade rejects broadcast paths during drain');
    console.log('OK server announces a restart to live broadcasters only, and drain refuses new/pending admissions');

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

    // Two-socket sequence: opening the replacement does not end the ladder or change status from the old socket,
    // and only the server's authenticated welcome on the current socket clears it.
    const statuses = [];
    const opened = scoped({
        console: { log() {}, warn() {} }, _goLiveMarkOnce() {}, _bcHealthObserve() {}, _bcHealthReconnect() {},
        _bcObserveEvents() {}, _sfuProduceStates: new Map(), _cleanupSfuProduce() {}, _ensureSfuBroadcastReady() {},
        broadcastState: { activeStreamId: 5 }, updateBroadcastStatus: (s) => statuses.push(s),
    }, `${extract(bc, '_bcSignalingOpened')}\nreturn _bcSignalingOpened;`);
    const socketA = { name: 'old' }, socketB = { name: 'new' };
    const live = { signalingWs: socketB, signalingReconnectDelay: 3000, _serverRestartAt: 1234, _serverRestartReconnectMs: 500 };
    assert.strictEqual(opened(live, socketA, 5), false, 'a delayed open from a replaced socket is ignored');
    assert.strictEqual(live._serverRestartAt, 1234, 'stale open did not clear the fast ladder');
    assert.deepStrictEqual(statuses, [], 'stale open did not change status');
    assert.strictEqual(opened(live, socketB, 5), true, 'the current socket opens');
    assert.strictEqual(live._serverRestartAt, 1234, 'open alone does not clear the ladder before welcome');
    assert.deepStrictEqual(statuses, ['checking'], 'current open sets checking as before');

    // Delayed frames from the replaced socket are ignored; the current socket's welcome ends the update ladder.
    const statuses2 = [];
    const handle = scoped({
        getStreamState: () => live, broadcastState: { activeStreamId: 5 }, window: {},
        updateBroadcastStatus: (s) => statuses2.push(s), console: { log() {}, warn() {} },
    }, `${extract(bc, '_bcServerRestarting')}\n${extract(bc, 'handleSignalingMessage')}\nreturn handleSignalingMessage;`);
    await handle(5, { type: 'server-restarting', reconnectInMs: 2000 }, socketA);
    assert.strictEqual(live._serverRestartAt, 1234, 'stale restart frame did not change the active schedule');
    assert.strictEqual(live._serverRestartReconnectMs, 500);
    await handle(5, { type: 'welcome', captions: false }, socketA);
    assert.strictEqual(live._serverRestartAt, 1234, 'stale welcome did not clear the active update');
    await handle(5, { type: 'server-restarting', reconnectInMs: 800 }, socketB);
    assert.ok(live._serverRestartAt > 1234 && live._serverRestartReconnectMs === 800, 'current restart frame changes the schedule');
    assert.strictEqual(statuses2.at(-1), 'checking');
    await handle(5, { type: 'welcome', captions: false }, socketB);
    assert.strictEqual(live._serverRestartAt, 0, 'authenticated welcome ends the fast ladder');
    assert.strictEqual(live._serverRestartReconnectMs, 0);

    // Wiring checks for the socket handlers and the welcome rule.
    assert.match(bc, /ws\.onopen = \(\) => \{ _bcSignalingOpened\(ss, ws, streamId\); \};/, 'onopen goes through the socket-identity guard');
    assert.match(bc, /ws\.onmessage = async \(e\) => \{\s*if \(ss\.signalingWs !== ws\) return;\s*try \{ await handleSignalingMessage\(streamId, JSON\.parse\(e\.data\), ws\); \}/, 'onmessage is guarded by socket identity');
    assert.match(bc, /case 'server-restarting':[\s\S]{0,300}_bcServerRestarting\(ss, msg\);/, 'the studio handles server-restarting');
    assert.match(bc, /case 'welcome':[\s\S]{0,500}ss\._serverRestartAt = 0;[\s\S]{0,100}ss\._serverRestartReconnectMs = 0;/, 'welcome clears the restart ladder');
    assert.match(bc, /const restartDelay = _bcServerRestartReconnectDelay\(ss\);[\s\S]{0,900}const delay = restartDelay != null \? restartDelay : ss\.signalingReconnectDelay;/, 'onclose uses the fast ladder');
    console.log('OK a studio reconnects quickly after an announced update, ignores stale sockets, and ends on welcome');
    console.log('broadcast restart: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });

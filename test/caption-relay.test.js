/* caption-relay (M30 step 4): browser-engine cues from the studio's authenticated broadcaster
 * socket are sanitized, rate-limited and relayed to the stream's viewers as caption-cue;
 * viewer sockets and non-owning broadcaster sockets cannot inject captions. The runner-facing
 * half (caption-segment windowing) is covered by caption-sessions.test.js. */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const WebSocket = require('ws');
const server = require('../server/streaming/broadcast-server');
const config = require('../server/config');
config.captions.enabled = true;   // the handlers are gated (Review 4); this suite proves the enabled path

function fakeSocket() {
    const ws = new EventEmitter();
    ws.readyState = WebSocket.OPEN;
    ws.bufferedAmount = 0;
    ws.sent = [];
    ws.send = (m) => { ws.sent.push(JSON.parse(m)); };
    ws.close = () => { ws.readyState = WebSocket.CLOSED; ws.emit('close'); };
    ws.ping = () => {};
    return ws;
}

(async () => {
    const STREAM = 424242;
    const room = { streamId: STREAM, viewers: new Set(), broadcaster: null };
    server.rooms.set(STREAM, room);
    const studio = fakeSocket();
    const studio2 = fakeSocket();
    const viewerA = fakeSocket();
    const viewerB = fakeSocket();
    room.broadcaster = studio;
    server.clients.set(studio, { user: { id: 7 }, streamId: STREAM, role: 'broadcaster', peerId: 'p-studio' });
    server.clients.set(studio2, { user: { id: 7 }, streamId: STREAM, role: 'broadcaster', peerId: 'p-studio2' });
    server.clients.set(viewerA, { user: null, streamId: STREAM, role: 'viewer', peerId: 'p-a' });
    server.clients.set(viewerB, { user: null, streamId: STREAM, role: 'viewer', peerId: 'p-b' });
    room.viewers.add(viewerA); room.viewers.add(viewerB);

    try {
        // The owning studio's cue reaches every viewer, sanitized, and not back to itself.
        server.handleMessage(studio, { type: 'caption-cue-out', cue: { text: '  hello\n  everyone  ', engine: 'webspeech', t0_ms: 100, t1_ms: 2000 } });
        for (const v of [viewerA, viewerB]) {
            const cues = v.sent.filter((m) => m.type === 'caption-cue');
            assert.strictEqual(cues.length, 1, 'viewer received the cue');
            assert.deepEqual([cues[0].text, cues[0].engine, cues[0].t0_ms, cues[0].t1_ms], ['hello everyone', 'webspeech', 100, 2000], 'cue sanitized');
        }
        assert.strictEqual(studio.sent.filter((m) => m.type === 'caption-cue').length, 0, 'the studio does not get its own cue back');

        // A viewer cannot inject captions; neither can a second broadcaster socket.
        server.handleMessage(viewerA, { type: 'caption-cue-out', cue: { text: 'fake news', t0_ms: 0, t1_ms: 1 } });
        server.handleMessage(studio2, { type: 'caption-cue-out', cue: { text: 'not the owner', t0_ms: 0, t1_ms: 1 } });
        assert.strictEqual(viewerB.sent.filter((m) => m.type === 'caption-cue').length, 1, 'no injected cue was relayed');

        // Empty/wrong-shaped cues relay nothing and throw nothing.
        server.handleMessage(studio, { type: 'caption-cue-out', cue: { text: '   ', t0_ms: 0, t1_ms: 1 } });
        server.handleMessage(studio, { type: 'caption-cue-out' });
        assert.strictEqual(viewerB.sent.filter((m) => m.type === 'caption-cue').length, 1, 'empty cues relay nothing');

        // Rate limit: a stuck engine flooding cues is cut at the relay.
        for (let i = 0; i < 15; i++) server.handleMessage(studio, { type: 'caption-cue-out', cue: { text: `flood ${i}`, t0_ms: i * 1000, t1_ms: i * 1000 + 500 } });
        const relayed = viewerB.sent.filter((m) => m.type === 'caption-cue').length;
        assert.ok(relayed <= 11, `flood cut by the limiter (${relayed} relayed of 16 sent)`);

        // The segment path accepts the owning studio's audio silently (windowing is unit-tested).
        const seg = Buffer.alloc(10240, 3).toString('base64');
        server.handleMessage(studio, { type: 'caption-segment', seq: 900001, t0_ms: 0, pcm16: seg });
        server.handleMessage(viewerA, { type: 'caption-segment', seq: 1, t0_ms: 0, pcm16: seg });
        assert.ok(true, 'segment messages handled without throwing');

        // Captions off fences queued server work over the socket (05:06): the stop
        // message discards the session; a non-owner socket cannot fence it.
        {
            const srvSrc = fs.readFileSync(path.join(__dirname, '..', 'server/streaming/broadcast-server.js'), 'utf8');
            const stopAt = srvSrc.indexOf("case 'caption-segment-stop'");
            assert.ok(stopAt >= 0 && srvSrc.slice(stopAt, stopAt + 700).includes("{ discard: true }"), 'the stop message discards queued transcriptions');
        }
        server.handleMessage(viewerA, { type: 'caption-segment-stop' });
        server.handleMessage(studio, { type: 'caption-segment-stop' });
        assert.ok(true, 'segment-stop handled without throwing');

        // Server cues (plan 67, AI-MEDIA-01): the studio gets the partial line and the final one;
        // viewers get the final only, like browser voices; a cue saying nothing is a final; a cue
        // landing after the broadcaster was replaced goes nowhere.
        {
            const count = (ws, pred) => ws.sent.filter((m) => m.type === 'caption-cue' && pred(m)).length;
            const v0 = count(viewerB, () => true);
            const s0 = count(studio, () => true);
            server._forwardServerCaption(studio, room, STREAM, { text: 'hello every', final: false, engine: 'server', t0_ms: 5000, t1_ms: 5640 });
            server._forwardServerCaption(studio, room, STREAM, { text: 'hello everyone', final: true, engine: 'server', t0_ms: 5100, t1_ms: 5900 });
            server._forwardServerCaption(studio, room, STREAM, { text: 'older server', engine: 'server', t0_ms: 6000, t1_ms: 6500 });
            assert.deepEqual(studio.sent.filter((m) => m.type === 'caption-cue').slice(s0).map((m) => [m.final, m.text]),
                [[false, 'hello every'], [true, 'hello everyone'], [undefined, 'older server']], 'the studio sees the partial then the finals, in order');
            for (const v of [viewerA, viewerB]) assert.strictEqual(count(v, (m) => m.final === false), 0, 'no viewer gets a partial line');
            assert.deepEqual(viewerB.sent.filter((m) => m.type === 'caption-cue').slice(v0).map((m) => m.text), ['hello everyone', 'older server'], 'viewers get the finals');
            server._forwardServerCaption(studio2, room, STREAM, { text: 'replaced feed', final: true, engine: 'server', t0_ms: 0, t1_ms: 1 });
            assert.strictEqual(count(viewerB, (m) => m.text === 'replaced feed') + count(studio2, () => true), 0, 'a cue of a replaced broadcaster goes nowhere');
        }

        // Flag off (the default): neither handler relays or accepts — silence both ways.
        config.captions.enabled = false;
        const before = viewerB.sent.filter((m) => m.type === 'caption-cue').length;
        server.handleMessage(studio, { type: 'caption-cue-out', cue: { text: 'must not travel', t0_ms: 0, t1_ms: 1 } });
        assert.strictEqual(viewerB.sent.filter((m) => m.type === 'caption-cue').length, before, 'with the flag off, a studio cue is not relayed');
        config.captions.enabled = true;
        await new Promise((r) => setTimeout(r, 1100));   // let the flood's rate window lapse
        server.handleMessage(studio, { type: 'caption-cue-out', cue: { text: 'travels again', t0_ms: 0, t1_ms: 1 } });
        assert.strictEqual(viewerB.sent.filter((m) => m.type === 'caption-cue').length, before + 1, 're-enabled: relaying resumes');
    } finally {
        for (const ws of [studio, studio2, viewerA, viewerB]) server.clients.delete(ws);
        server.rooms.delete(STREAM);
    }
        // Replacement wiring (04:27): a replaced broadcaster retires the caption session at
    // replacement time (so the new feed's sequence 0 is accepted), and its late close
    // cannot retire the new session. Sessions end->seq0 reuse is proven in
    // caption-sessions.test.js; the replacement path itself is connection-setup code.
    {
        const bsSrc = fs.readFileSync(path.join(__dirname, '..', 'server/streaming/broadcast-server.js'), 'utf8');
        const repl = bsSrc.indexOf("'Replaced by new broadcaster'");
        assert.ok(repl >= 0, 'replacement block present');
        const after = bsSrc.slice(repl, repl + 600);
        assert.ok(after.includes('captionSessions.end(String(streamId), { discard: true })'), 'replacement discards the old feed work, no flush');
        assert.ok(bsSrc.includes('if (wasCurrentBroadcaster) {'), 'the close handler retires captions only for the current broadcaster');
    }

console.log('caption-relay: studio cue to viewers, injection refused (viewer + non-owner), empty refused, flood limited, segments accepted, server partials studio-only, flag-off silence');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });

/* caption-socket-lifecycle (plan 67, AI-MEDIA-01, review of f495b58b): the broadcast socket's caption session
 * ends with its feed. Through the real broadcast-server handlers (the decoder stubbed, no engine runs):
 *   - the broadcaster's socket closes with a full window queued and a partial one buffered: nothing more is
 *     decoded and the session is forgotten. Its cues could reach nobody (the forward re-checks that the room's
 *     broadcaster is this socket), so the drain used to run the decoder on the live lane for no one;
 *   - the stream is ended (endStream: DELETE /streams/:id, stale cleanup), which removes the broadcaster's client
 *     before closing it, so the close handler never ended the session: it stayed mapped with its audio and
 *     decoded its queued window for an ended stream. Now endStream discards it;
 *   - the live path still works: a full window from the owning studio decodes and its cue reaches the viewer.
 * No clock: waits are event-loop turns. */
'use strict';
const assert = require('assert');
const { EventEmitter } = require('events');
const WebSocket = require('ws');

const transcribe = require('../server/ai/transcribe');
const decodes = [];
transcribe.speechLanguage = async () => 'es';
transcribe.transcribeWavDetailed = async (file, opts) => { decodes.push(opts.language); return { ok: true, language: opts.language, segments: [{ start: 0, end: 1, text: 'hola' }] }; };
const captionModule = require('../server/ai/caption-sessions');
const realCreate = captionModule.createCaptionSessions;
let sessions = null;
captionModule.createCaptionSessions = (o) => (sessions = realCreate(o));
const server = require('../server/streaming/broadcast-server');
captionModule.createCaptionSessions = realCreate;
const config = require('../server/config');
config.captions.enabled = true;

function fakeSocket() {
    const ws = new EventEmitter();
    ws.readyState = WebSocket.OPEN;
    ws.bufferedAmount = 0;
    ws.sent = [];
    ws.send = (m) => { ws.sent.push(JSON.parse(m)); };
    ws.close = () => { ws.readyState = WebSocket.CLOSED; };
    ws.ping = () => {};
    return ws;
}
const turn = () => new Promise((r) => setImmediate(r));
const settle = async () => { for (let i = 0; i < 40; i++) await turn(); };
const pcm = Buffer.alloc(10240, 3).toString('base64');   // 320 ms; seven make one 2 s window

(async () => {
    assert.ok(sessions, 'the broadcast server built its caption sessions');
    const setup = (streamId) => {
        const room = { streamId, viewers: new Map(), broadcaster: null };
        server.rooms.set(streamId, room);
        const studio = fakeSocket();
        const viewer = fakeSocket();
        room.broadcaster = studio;
        server.clients.set(studio, { user: { id: 7 }, streamId, role: 'broadcaster', peerId: `s-${streamId}` });
        server.clients.set(viewer, { user: null, streamId, role: 'viewer', peerId: `v-${streamId}` });
        room.viewers.set(`v-${streamId}`, viewer);
        const feed = (from, n) => { for (let i = from; i < from + n; i++) server.handleMessage(studio, { type: 'caption-segment', seq: i, t0_ms: (i - 1) * 320, pcm16: pcm }); };
        const cues = () => viewer.sent.filter((m) => m.type === 'caption-cue');
        const cleanup = () => { server.clients.delete(studio); server.clients.delete(viewer); server.rooms.delete(streamId); };
        return { room, studio, viewer, feed, cues, cleanup };
    };

    try {
        {   // The live path: the owning studio's full window decodes in the channel language and reaches the viewer.
            const t = setup(616161);
            decodes.length = 0;
            t.feed(1, 7);
            await settle();
            assert.deepEqual([decodes, t.cues().map((c) => [c.text, c.lang])], [['es'], [['hola', 'es']]], 'a live window decodes and its cue reaches the viewer');
            server.handleDisconnect(t.studio);
            t.cleanup();
        }
        {   // The broadcaster's socket closes with a full window queued and a partial one buffered.
            const t = setup(626262);
            decodes.length = 0;
            t.feed(1, 9);
            assert.ok(sessions.stats('626262'), 'the session is fed');
            server.handleDisconnect(t.studio);
            await settle();
            assert.deepEqual([decodes, t.cues().length], [[], 0], 'nothing of a closed socket\'s feed is decoded (its cues could reach nobody)');
            assert.strictEqual(sessions.stats('626262'), null, 'and the session is forgotten');
            t.cleanup();
        }
        {   // The stream is ended while a window is queued: endStream drops the client first, so only it can end the session.
            const t = setup(636363);
            decodes.length = 0;
            t.feed(1, 9);
            server.endStream(636363);
            await settle();
            assert.deepEqual([decodes, t.cues().length], [[], 0], 'an ended stream decodes nothing more');
            assert.strictEqual(sessions.stats('636363'), null, 'and its caption session (with its buffered audio) is gone');
            t.cleanup();
        }
    } finally {
        config.captions.enabled = false;
    }
    console.log('caption-socket-lifecycle: live window decodes and relays; a closed socket or an ended stream decodes nothing more and is forgotten');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });

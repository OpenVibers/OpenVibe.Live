/* captions-out (LIVE_CAPTIONS_OUT): the final caption lines Live relays to its viewers go on to the stream's
 * OpenRestream session, PUT /api/v1/sessions/:id/captions, in small batches, each line once, with its language and
 * the time it was said. Off by default; no session, captions off or a slow or failing OpenRestream change nothing
 * for the viewers; the words are never logged. */
'use strict';
const assert = require('assert');
const http = require('http');
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const WebSocket = require('ws');

process.env.OPENRE_URL = '';
const out = require('../server/openre/captions-out');
const openre = require('../server/openre/openre-client');
const server = require('../server/streaming/broadcast-server');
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

/** A hand-driven clock and timers, and recorders for what is sent and logged. */
function rig({ session = 'ses_1', lang = 'fr', put } = {}) {
    const r = { t: 1_700_000_000_000, timers: [], sent: [], logs: [], lookups: 0 };
    r.hooks = {
        now: () => r.t,
        after: (ms, fn) => { const t = { at: r.t + ms, fn, off: false }; r.timers.push(t); return () => { t.off = true; }; },
        sessionFor: async () => { r.lookups++; return typeof session === 'function' ? session() : session; },
        subjectOf: async (owner) => `usr_${owner}`,
        languageOf: async () => lang,
        put: put || (async (sessionId, lines, subject) => { r.sent.push({ sessionId, lines, subject }); return { kept: lines.length, already: 0, left_out: [] }; }),
        log: (m) => r.logs.push(m),
    };
    r.tick = async (ms) => {
        r.t += ms;
        for (;;) {
            const due = r.timers.find((t) => !t.off && t.at <= r.t);
            if (!due) break;
            due.off = true;
            due.fn();
            for (let i = 0; i < 20; i++) await Promise.resolve();
        }
        await new Promise((res) => setImmediate(res));
    };
    out._hooks(r.hooks);
    return r;
}

const cue = (text, t0, t1, extra = {}) => ({ text, final: true, engine: 'server', t0_ms: t0, t1_ms: t1, ...extra });

(async () => {
    const saved = { ...process.env };
    try {
        // Off by default: nothing is kept or sent, whatever arrives.
        delete process.env.LIVE_CAPTIONS_OUT;
        process.env.OPENRE_URL = 'http://127.0.0.1:9';
        process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';
        let r = rig();
        assert.strictEqual(out.take(1, cue('hello', 0, 1000), { owner: 7 }), false, 'off by default');
        await r.tick(5000);
        assert.deepStrictEqual(r.sent, [], 'nothing sent while LIVE_CAPTIONS_OUT is off');

        // On, but no OpenRestream configured: still nothing.
        process.env.LIVE_CAPTIONS_OUT = '1';
        process.env.OPENRE_URL = '';
        r = rig();
        assert.strictEqual(out.take(1, cue('hello', 0, 1000), { owner: 7 }), false, 'no OpenRestream, no captions out');

        // On: final lines are batched, partial and empty ones left out, each with its language and when it was said.
        process.env.OPENRE_URL = 'http://127.0.0.1:9';
        r = rig();
        const t = r.t;
        out.take(5, cue('bonjour à tous', 2000, 4000), { owner: 7 });                 // arrives at t: said at t − 2 s
        out.take(5, cue('not yet', 4000, 4500, { final: false }), { owner: 7 });
        out.take(5, cue('   ', 4000, 4500), { owner: 7 });
        r.t += 500;
        out.take(5, cue('hello there', 4200, 4500, { lang: 'en' }), { owner: 7 });
        assert.deepStrictEqual(r.sent, [], 'lines wait for their batch');
        await r.tick(out.BATCH_MS);
        assert.strictEqual(r.sent.length, 1, 'one request for the batch');
        assert.deepStrictEqual(r.sent[0], { sessionId: 'ses_1', subject: 'usr_7', lines: [
            { at: t - 2000, text: 'bonjour à tous', lang: 'fr' },                      // no language said: the channel's
            { at: t - 4000 + 4200, text: 'hello there', lang: 'en' },
        ] }, 'the batch: final lines, their language, when they were said');
        await r.tick(10000);
        assert.strictEqual(r.sent.length, 1, 'each line once');

        // Lines of the same moment still get their own time (OpenRestream keeps one line per time and language).
        out.take(5, cue('one', 9000, 9000), { owner: 7 });
        out.take(5, cue('two', 9000, 9000), { owner: 7 });
        await r.tick(out.BATCH_MS);
        const [a, b] = r.sent[1].lines;
        assert.ok(b.at > a.at, 'a later line is said later');

        // A full batch goes at once; more than one batch waits for the one before it.
        r = rig();
        for (let i = 0; i < out.BATCH_MAX + 3; i++) out.take(6, cue(`line ${i}`, i * 100, i * 100 + 50), { owner: 8 });
        await r.tick(0);
        assert.strictEqual(r.sent.length, 1, 'a full batch goes without waiting');
        assert.strictEqual(r.sent[0].lines.length, out.BATCH_MAX);
        await r.tick(out.BATCH_MS);
        assert.strictEqual(r.sent.length, 2, 'the rest follows');
        assert.strictEqual(r.sent[1].lines.length, 3);

        // No OpenRestream session for the stream: nothing is sent, and what waited is dropped.
        let session = null;
        r = rig({ session: () => session });
        out.take(7, cue('private', 0, 1000), { owner: 9 });
        await r.tick(out.BATCH_MS);
        assert.deepStrictEqual(r.sent, [], 'no session, nothing sent');
        session = 'ses_late';
        await r.tick(20000);
        assert.deepStrictEqual(r.sent, [], 'a line that had no session is not sent later');

        // attach-after-miss: the session is found after the first line (the feed attaches a moment later). The miss
        // is not kept: the lines said once the session is there go out, the one that waited for the miss does not.
        let attached = null;
        r = rig({ session: () => attached });
        out.take(17, cue('before the feed', 0, 1000), { owner: 19 });
        await r.tick(out.BATCH_MS);
        assert.deepStrictEqual(r.sent, [], 'no session yet, nothing sent');
        attached = 'ses_d';
        out.take(17, cue('refreshed', 1000, 2000), { owner: 19 });
        await r.tick(out.BATCH_MS);                                   // flushes 1,000 ms after the miss
        r.t += 9999 - 2 * out.BATCH_MS;
        out.take(17, cue('just after', 2000, 3000), { owner: 19 });
        await r.tick(out.BATCH_MS);                                   // flushes 9,999 ms after the miss
        assert.deepStrictEqual(r.sent.map((x) => [x.sessionId, x.lines.map((l) => l.text)]), [['ses_d', ['refreshed']], ['ses_d', ['just after']]],
            'the lines after the session attached are sent, the one before it is not');
        // attach-during-lookup: the first batch's lookup finds no session but is still waiting (here on the channel's
        // language) when the feed attaches and a line is said. The miss drops only the line that waited for it; the one
        // said during the lookup goes to the session at the next batch.
        {
            let release = null;
            let hold = true;
            attached = null;
            r = rig({ session: () => attached });
            r.hooks.languageOf = () => (hold ? new Promise((res) => { release = () => res('fr'); }) : 'fr');
            out.take(27, cue('before feed', 0, 1000), { owner: 29 });
            await r.tick(out.BATCH_MS);                                // the flush: no session, the lookup still waits
            assert.ok(release, 'the lookup is waiting');
            attached = 'ses_a';
            r.t += 60;
            out.take(27, cue('after feed', 1000, 1060), { owner: 29 });
            hold = false;
            release();
            await r.tick(0);
            assert.deepStrictEqual(r.sent, [], 'the miss sends nothing');
            await r.tick(out.BATCH_MS);
            assert.deepStrictEqual(r.sent.map((x) => [x.sessionId, x.lines.map((l) => [l.text, l.lang])]), [['ses_a', [['after feed', 'fr']]]],
                'the line said during the lookup goes, the one before the feed does not');
            out.take(27, cue('refreshed', 2000, 3000), { owner: 29 });
            await r.tick(out.BATCH_MS);
            assert.deepStrictEqual(r.sent.map((x) => x.lines.map((l) => l.text)), [['after feed'], ['refreshed']], 'and the next line follows');

            // The same, but the feed never attaches: nothing is ever sent.
            release = null;
            hold = true;
            r = rig({ session: null });
            r.hooks.languageOf = () => (hold ? new Promise((res) => { release = () => res('fr'); }) : 'fr');
            out.take(28, cue('before feed', 0, 1000), { owner: 30 });
            await r.tick(out.BATCH_MS);
            r.t += 60;
            out.take(28, cue('after feed', 1000, 1060), { owner: 30 });
            hold = false;
            release();
            for (let i = 0; i < 4; i++) await r.tick(out.BATCH_MS);
            assert.deepStrictEqual(r.sent, [], 'never attached: nothing sent');
            assert.strictEqual(out._streams.get('28').waiting.length, 0, 'and nothing left waiting');
        }
        // And a stream that never gets a session still sends nothing, however often it is looked up.
        r = rig({ session: null });
        for (let i = 0; i < 5; i++) { out.take(18, cue(`alone ${i}`, i * 1000, i * 1000 + 500), { owner: 20 }); await r.tick(out.BATCH_MS); }
        assert.deepStrictEqual(r.sent, [], 'no session, nothing sent, ever');

        // The switch turned off while lines wait: they are not sent.
        r = rig();
        out.take(8, cue('switched off', 0, 1000), { owner: 9 });
        process.env.LIVE_CAPTIONS_OUT = '0';
        await r.tick(out.BATCH_MS);
        process.env.LIVE_CAPTIONS_OUT = '1';
        await r.tick(out.BATCH_MS);
        assert.deepStrictEqual(r.sent, [], 'off meanwhile, nothing sent');

        // Captions off (stop): what waits is dropped.
        r = rig();
        out.take(8, cue('about to stop', 0, 1000), { owner: 9 });
        out.stop(8);
        await r.tick(out.BATCH_MS * 3);
        assert.deepStrictEqual(r.sent, [], 'stopped lines are not sent');

        // A failure is not retried and pauses the stream a little; the words are never logged.
        let fails = 1;
        r = rig({ put: async (sessionId, lines) => {
            if (fails-- > 0) throw Object.assign(new Error(`nope ${lines[0].text}`), { status: 503, code: 'openre.down' });
            r.sent.push({ lines });
            return { kept: lines.length, already: 0, left_out: [] };
        } });
        out.take(9, cue('secret words', 0, 1000), { owner: 10 });
        await r.tick(out.BATCH_MS);
        out.take(9, cue('after the pause', 1000, 2000), { owner: 10 });
        await r.tick(out.BATCH_MS);
        assert.deepStrictEqual(r.sent, [], 'paused after a failure');
        await r.tick(out.PAUSE_MS);
        assert.deepStrictEqual(r.sent.map((s) => s.lines.map((l) => l.text)), [['after the pause']], 'the failed line is not sent again');
        assert.ok(r.logs.some((m) => m.includes('503') && m.includes('openre.down')), 'the failure is logged with its status');
        assert.ok(r.logs.every((m) => !m.includes('secret') && !m.includes('pause')), 'no words in the log');

        // A session that ended there is looked up again after the failure: the next batch goes to the new one.
        let current = 'ses_old';
        r = rig({ session: () => current, put: async (sessionId, lines) => {
            if (sessionId === 'ses_old') throw Object.assign(new Error('ended'), { status: 409, code: 'openre.session_not_live' });
            r.sent.push({ sessionId, lines });
            return { kept: lines.length, already: 0, left_out: [] };
        } });
        out.take(12, cue('to the old one', 0, 1000), { owner: 13 });
        await r.tick(out.BATCH_MS);
        current = 'ses_new';
        out.take(12, cue('to the new one', 1000, 2000), { owner: 13 });
        await r.tick(out.PAUSE_MS);
        assert.deepStrictEqual(r.sent.map((s) => s.sessionId), ['ses_new'], 'a new session is found at once after a failure');

        // Through the broadcast socket: viewers get the cue at once, even while OpenRestream never answers.
        let pending = 0;
        r = rig({ put: () => { pending++; return new Promise(() => {}); } });
        const STREAM = 515151;
        const room = { streamId: STREAM, viewers: new Set(), broadcaster: null };
        server.rooms.set(STREAM, room);
        const studio = fakeSocket();
        const viewer = fakeSocket();
        room.broadcaster = studio;
        server.clients.set(studio, { user: { id: 11 }, streamId: STREAM, role: 'broadcaster', peerId: 'p-s' });
        server.clients.set(viewer, { user: null, streamId: STREAM, role: 'viewer', peerId: 'p-v' });
        room.viewers.add(viewer);
        server.handleMessage(studio, { type: 'caption-cue-out', cue: { text: 'first', engine: 'webspeech', t0_ms: 10, t1_ms: 10 } });
        await r.tick(out.BATCH_MS);
        assert.strictEqual(pending, 1, 'the line went to OpenRestream');
        server.handleMessage(studio, { type: 'caption-cue-out', cue: { text: 'second', engine: 'webspeech', t0_ms: 20, t1_ms: 20 } });
        assert.deepStrictEqual(viewer.sent.filter((m) => m.type === 'caption-cue').map((m) => m.text), ['first', 'second'],
            'viewers get every line while OpenRestream hangs');
        await r.tick(out.BATCH_MS * 5);
        assert.strictEqual(pending, 1, 'one request at a time for a stream');
        server.handleMessage(studio, { type: 'caption-segment-stop' });
        assert.strictEqual(out._streams.has(String(STREAM)), false, 'captions off in the studio drops the stream');
        server.clients.delete(studio); server.clients.delete(viewer); server.rooms.delete(STREAM);

        // browser-off-before-flush: the studio's own caption session (public/js/live-captions.js) on browser voices,
        // over the broadcast socket. A final line relayed, then Off before the batch goes: the stop reaches the server
        // and nothing goes to OpenRestream. Left on, the same line goes once.
        {
            const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'live-captions.js'), 'utf8');
            const ctx = vm.createContext({ console, setTimeout, clearTimeout, Date, Math, JSON, Float32Array, Int16Array, ArrayBuffer, Uint8Array, Error, Promise, Map, Set });
            vm.runInContext(src, ctx);
            const api = ctx.OpenVibeLiveCaptions;
            const recs = [];
            class FakeRec { constructor() { recs.push(this); } start() {} stop() {} }
            const voice = (text) => { const res = [{ transcript: text }]; res.isFinal = true; recs[recs.length - 1].onresult({ resultIndex: 0, results: [res] }); };
            const BSTREAM = 525252;
            const broom = { streamId: BSTREAM, viewers: new Set(), broadcaster: null };
            server.rooms.set(BSTREAM, broom);
            const bstudio = fakeSocket();
            const follower = fakeSocket();
            broom.broadcaster = bstudio;
            server.clients.set(bstudio, { user: { id: 21 }, streamId: BSTREAM, role: 'broadcaster', peerId: 'p-bs' });
            server.clients.set(follower, { user: null, streamId: BSTREAM, role: 'viewer', peerId: 'p-bf' });
            broom.viewers.add(follower);
            // What the studio wires: a transport bound to the stream, final browser lines sent as caption-cue-out.
            const transport = { isOpen: () => true, sendSegment: () => true, onCue: () => () => {},
                sendStop() { server.handleMessage(bstudio, { type: 'caption-segment-stop' }); return true; } };
            const startSession = async () => {
                const session = api.createSession({ engineId: 'webspeech', caps: { speechRecognition: true }, SpeechRecognition: FakeRec, optIn: true, transport,
                    onCue: (c) => { if (c && c.final && c.engine !== 'server') server.handleMessage(bstudio, { type: 'caption-cue-out', cue: c }); } });
                assert.strictEqual(await session.start(), 'webspeech');
                return session;
            };
            r = rig();
            let session = await startSession();
            voice('first');
            assert.deepStrictEqual(follower.sent.filter((m) => m.type === 'caption-cue').map((m) => m.text), ['first'], 'the viewer got the line');
            session.stop();                                       // Off before the 1 s batch
            await r.tick(out.BATCH_MS * 3);
            assert.deepStrictEqual(r.sent, [], 'browser voices off before the batch: nothing goes to OpenRestream');
            assert.strictEqual(out._streams.has(String(BSTREAM)), false, 'the stop reached the server');

            r = rig();
            session = await startSession();
            voice('first');
            await r.tick(out.BATCH_MS * 3);
            assert.deepStrictEqual(r.sent.map((x) => x.lines.map((l) => l.text)), [['first']], 'left on, the line goes once');
            session.stop();
            server.clients.delete(bstudio); server.clients.delete(follower); server.rooms.delete(BSTREAM);
        }

        // The real client: PUT /api/v1/sessions/:id/captions as the streamer, and a slow answer ends at its deadline.
        out._hooks(null);
        const seen = [];
        let slow = false;
        const fake = http.createServer((req, res) => {
            let body = '';
            req.on('data', (c) => { body += c; });
            req.on('end', () => {
                if (req.url === '/oauth/token') {
                    seen.push({ token: new URLSearchParams(body).get('audience') });
                    res.setHeader('Content-Type', 'application/json');
                    return res.end(JSON.stringify({ access_token: 'tok', expires_in: 300 }));
                }
                seen.push({ method: req.method, url: req.url, subject: req.headers['x-ov-subject'], auth: req.headers.authorization, body: JSON.parse(body) });
                if (slow) return;   // never answers
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({ kept: 1, already: 0, left_out: [] }));
            });
        });
        await new Promise((res) => fake.listen(0, '127.0.0.1', res));
        const base = `http://127.0.0.1:${fake.address().port}`;
        process.env.OPENRE_URL = base;
        process.env.OV_NETWORK_INTERNAL_URL = base;
        openre._reset();
        try {
            const lines = [{ at: Date.now(), text: 'hi', lang: 'en' }];
            const answer = await openre.putCaptions('ses_9', lines, { subject: 'usr_3' });
            assert.deepStrictEqual(answer, { kept: 1, already: 0, left_out: [] });
            const call = seen.find((s) => s.method);
            assert.deepStrictEqual({ ...call, auth: undefined }, { method: 'PUT', url: '/api/v1/sessions/ses_9/captions', subject: 'usr_3', auth: undefined, body: { lines } });
            assert.strictEqual(call.auth, 'Bearer tok');
            assert.ok(seen.some((s) => s.token === 'openvibe.openre'), 'a token for OpenRestream');
            slow = true;
            const began = Date.now();
            await assert.rejects(openre.putCaptions('ses_9', lines, { subject: 'usr_3', deadlineMs: 200 }), (e) => e instanceof openre.OpenReError);
            assert.ok(Date.now() - began < 2000, 'a slow OpenRestream is given up on at the deadline');
            assert.strictEqual(seen.filter((s) => s.method).length, 2, 'no retry: a line is sent once');
        } finally {
            fake.closeAllConnections();
            fake.close();
        }
        console.log('captions-out: ok');
    } finally {
        out._hooks(null);
        for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
        Object.assign(process.env, saved);
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });

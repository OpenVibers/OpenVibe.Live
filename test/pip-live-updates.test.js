/**
 * M7-PIP (owner, 12-20): a picture-in-picture must follow its source and its setting without a reload.
 *
 * Server side of that contract:
 *   - GET /api/streams/:id/pips keeps main's cache rule (#1888: public max-age=15 for a listed stream, private for an
 *     unlisted one; the player's push-triggered re-reads revalidate instead), answers 404 for an unknown stream and
 *     [] for an ended one;
 *   - saving a slot's PiPs (the Go Live page: PUT /managed/:id/pips and the legacy single-PIP field) pushes
 *     `pips-changed` on the live feed at once;
 *   - a stream ending pushes `stream-ended` exactly once (on the live -> ended transition), so a viewer
 *     carrying it as a PiP draws the box away within seconds, and a source that comes back as a NEW stream
 *     on the same slot resolves to the new id on the next read;
 *   - an unlisted slot (migration 0078, #1884: "told to nobody") pushes neither: not its PiP edits, not its end.
 */
const assert = require('assert');
const http = require('http');
const express = require('express');

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
let actAs = null;
auth.requireAuth = (req, res, next) => { if (!actAs) return res.status(401).json({ error: 'Authentication required' }); req.user = actAs; next(); };
auth.optionalAuth = (req, res, next) => { if (actAs) req.user = actAs; next(); };

(async () => {
await db.initDb();
await db.run("INSERT INTO users (id, username, password_hash) OVERRIDING SYSTEM VALUE VALUES (1, 'owner', 'x'), (2, 'someone-else', 'x')");
await db.run(`INSERT INTO managed_streams (id, user_id, title, slug, stream_key) OVERRIDING SYSTEM VALUE VALUES
    (10, 1, 'Screen', 'screen', 'key-screen'), (11, 1, 'Cam2', 'cam2', 'key-cam')`);
await db.run(`INSERT INTO streams (id, user_id, managed_stream_id, is_live, protocol) OVERRIDING SYSTEM VALUE VALUES
    (500, 1, 10, 1, 'webrtc'), (501, 1, 11, 1, 'webrtc')`);
await db.setPipsForManagedStream(10, [{ source_msid: 11, x: 0.7, y: 0.7, w: 0.25 }]);

const liveEvents = require('../server/streaming/live-events');
const app = express();
app.use(express.json());
app.use('/api/streams', require('../server/streaming/routes'));
app.get('/api/live-events', (req, res) => liveEvents.subscribe(req, res));
const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
const base = `http://127.0.0.1:${server.address().port}`;
const call = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, headers: r.headers, body: await r.json().catch(() => null) };
};

// An SSE reader that resolves each named event as it arrives (bounded by the caller's timeout).
function sseReader() {
    return new Promise((resolve, reject) => {
        const req = http.get(base + '/api/live-events', { headers: { 'User-Agent': 'pip-live-updates-test' } }, (res) => {
            let buf = '';
            const waiters = [];
            res.setEncoding('utf8');
            res.on('data', (c) => {
                buf += c;
                for (let i = waiters.length - 1; i >= 0; i--) {
                    const at = buf.indexOf(waiters[i].marker);
                    if (at >= 0) {
                        const rest = buf.slice(at);
                        const dataLine = rest.split('\n').find((l) => l.startsWith('data:'));
                        const end = dataLine ? rest.indexOf(dataLine) + dataLine.length : rest.length;
                        buf = rest.slice(end);   // consumed: the next wait matches only later events
                        waiters[i].resolve(dataLine ? JSON.parse(dataLine.slice(5).trim()) : {});
                        waiters.splice(i, 1);
                    }
                }
            });
            resolve({
                next(marker, ms = 8000) {
                    return new Promise((res2, rej2) => {
                        const timer = setTimeout(() => rej2(new Error(`timed out waiting for SSE ${marker}`)), ms);
                        waiters.push({ marker, resolve: (v) => { clearTimeout(timer); res2(v); } });
                        res.resume();
                    });
                },
                close: () => { req.destroy(); },
            });
        });
        req.on('error', reject);
    });
}

try {
    const owner = await db.getUserById(1), other = await db.getUserById(2);

    // ── A: the poll route: unknown 404, ended [], never cached, live resolves the current source stream ──
    actAs = null;
    assert.strictEqual((await call('GET', '/api/streams/9999/pips')).status, 404, 'an unknown stream has no PIP list');
    const live = await call('GET', '/api/streams/500/pips');
    assert.strictEqual(live.status, 200);
    assert.strictEqual(live.headers.get('cache-control'), 'public, max-age=15', 'a listed stream\'s PIPs keep main\'s shared-cacheable answer (#1888)');
    assert.deepStrictEqual(live.body.pips.map((p) => [p.source_msid, p.live, p.stream_id]), [[11, true, 501]], 'the source slot resolves to its live stream');
    await db.run("INSERT INTO streams (id, user_id, managed_stream_id, is_live, protocol) OVERRIDING SYSTEM VALUE VALUES (599, 1, 10, 0, 'webrtc')");
    assert.deepStrictEqual((await call('GET', '/api/streams/599/pips')).body.pips, [], 'an ended main stream has no live PIPs to draw');
    console.log('OK A: poll route 404s unknown, [] when ended, main\'s cache rule, resolves the live source');

    // ── B: saving PiPs pushes pips-changed at once (both save paths); strangers still refused ──
    const sse = await sseReader();
    actAs = other;
    assert.strictEqual((await call('PUT', '/api/streams/managed/10/pips', { pips: [] })).status, 403, 'another streamer cannot change the list');
    actAs = owner;
    await call('PUT', '/api/streams/managed/10/pips', { pips: [{ source_msid: 11, x: 0.1, y: 0.1, w: 0.3 }] });
    const pushed = await sse.next('event: pips-changed');
    assert.strictEqual(pushed.managed_id, 10, 'the Go Live save pushes pips-changed for the slot');
    assert.ok(Number.isFinite(pushed.at), 'the push is stamped');
    await call('PUT', '/api/streams/managed/10', { pip_source_msid: 11, pip_defaults: { x: 0.5, y: 0.5, w: 0.3 } });
    const legacy = await sse.next('event: pips-changed');
    assert.strictEqual(legacy.managed_id, 10, 'the legacy single-PIP field pushes too');
    console.log('OK B: both PiP save paths push pips-changed; a stranger is still refused');
    sse.close();

    // ── C: a stream ending pushes stream-ended once; the slot coming back resolves to the NEW stream ──
    const sse2 = await sseReader();
    await db.endStream(501, 'streamer');
    const ended = await sse2.next('event: stream-ended');
    assert.deepStrictEqual([ended.stream_id, ended.managed_id], [501, 11], 'the ended source announces its slot');
    assert.deepStrictEqual((await call('GET', '/api/streams/500/pips')).body.pips.map((p) => [p.live, p.stream_id]), [[false, null]], 'the poll now reports the source offline');
    await db.endStream(501, 'streamer');
    await liveEvents.emitPipsChanged(10);   // sentinel: anything emitted before it has arrived by the time it does
    await sse2.next('event: pips-changed');
    await db.run(`INSERT INTO streams (id, user_id, managed_stream_id, is_live, protocol) OVERRIDING SYSTEM VALUE VALUES (502, 1, 11, 1, 'rtmp')`);
    const back = await call('GET', '/api/streams/500/pips');
    assert.deepStrictEqual(back.body.pips.map((p) => [p.live, p.stream_id, p.protocol]), [[true, 502, 'rtmp']], 'the slot back online resolves to its new stream');
    sse2.close();
    console.log('OK C: stream-ended pushed on the transition; the returning source resolves to its new stream id');

    // ── D: one stream-ended per transition (counted on a fresh feed) ──
    const sse3 = await sseReader();
    const seen = [];
    const origNext = sse3.next.bind(sse3);
    await db.endStream(502, 'streamer');
    const first = await origNext('event: stream-ended');
    seen.push(first.stream_id);
    await db.endStream(502, 'staff');
    await liveEvents.emitStreamEnded({ id: 500, managed_stream_id: 10 });   // sentinel event of another kind
    const sentinel = await origNext('event: stream-ended').catch(() => null);
    assert.ok(sentinel && sentinel.stream_id === 500, 'the sentinel arrived');
    assert.deepStrictEqual(seen, [502], 'ending an already-ended stream again pushes nothing more');
    sse3.close();
    console.log('OK D: exactly one stream-ended per live -> ended transition');

    // ── E: an unpublished OpenRestream reservation announces no public end (review FIX, 12-20) ──
    await db.run(`INSERT INTO streams (id, user_id, managed_stream_id, is_live, protocol) OVERRIDING SYSTEM VALUE VALUES (503, 1, 11, 1, 'webrtc')`);
    await db.run(`INSERT INTO stream_openre_reservations (stream_id, published_at) VALUES (503, NULL)`);
    const sse4 = await sseReader();
    await db.endStream(503, 'ingest_ended');
    await liveEvents.emitStreamEnded({ id: 500, managed_stream_id: 10 });   // sentinel: anything emitted before it arrived first
    const sentinel4 = await sse4.next('event: stream-ended');
    assert.strictEqual(sentinel4.stream_id, 500, 'the unpublished reservation announced no public end (only the sentinel arrived)');
    sse4.close();
    console.log('OK E: unpublished reservations stay out of the public end feed');

    // ── F: an unlisted slot is told to nobody (#1884): neither its PiP edits nor its end ride the public feed ──
    await db.run(`INSERT INTO managed_streams (id, user_id, title, slug, stream_key, unlisted) OVERRIDING SYSTEM VALUE VALUES
        (12, 1, 'Hidden', 'hidden-k3x9', 'key-hidden', true)`);
    await db.run(`INSERT INTO streams (id, user_id, managed_stream_id, is_live, protocol) OVERRIDING SYSTEM VALUE VALUES
        (504, 1, 12, 1, 'webrtc'), (505, 1, 11, 1, 'webrtc')`);
    await db.run('UPDATE streams SET kept_unlisted = true WHERE id = 505');   // a session hidden on air, its slot listed again
    const sse5 = await sseReader();
    actAs = owner;
    assert.strictEqual((await call('PUT', '/api/streams/managed/12/pips', { pips: [{ source_msid: 11, x: 0.1, y: 0.1, w: 0.3 }] })).status, 200, 'the owner saves an unlisted slot\'s PiPs');
    await call('PUT', '/api/streams/managed/12', { pip_source_msid: 11, pip_defaults: { x: 0.5, y: 0.5, w: 0.3 } });
    assert.strictEqual(await liveEvents.emitPipsChanged(12), false, 'an unlisted slot\'s edit is not pushed');
    assert.strictEqual(await liveEvents.emitPipsChanged(10), true, 'a listed slot\'s is');   // sentinel
    assert.strictEqual((await sse5.next('event: pips-changed')).managed_id, 10, 'no pips-changed for the unlisted slot reached the feed');
    await db.endStream(504, 'streamer');
    await db.endStream(505, 'streamer');
    assert.strictEqual(await liveEvents.emitStreamEnded({ id: 500, managed_stream_id: 10 }), true);   // sentinel
    assert.strictEqual((await sse5.next('event: stream-ended')).stream_id, 500, 'no stream-ended for an unlisted slot\'s or a kept-unlisted stream reached the feed');
    sse5.close();
    console.log('OK F: an unlisted slot\'s PiP edits and ends are told to nobody');
} finally {
    liveEvents.closeAll();
    server.close();
}
console.log('pip-live-updates: all passed');
})().catch((e) => { console.error(e); process.exit(1); });

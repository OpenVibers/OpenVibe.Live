/**
 * "Remove what's already there" beside the AI Moments switch (dashboard, Home): /api/clips/my-stream/ai-removal.
 *   - only the AI clips of the caller's own streams go, each the way a normal delete goes (Media's delete, then
 *     purge.afterDelete); people's clips and other channels' clips stay, also when Media ignores a filter;
 *   - each clip is read again before its delete: one that stopped being an AI clip, or is of another channel, stays;
 *   - twice is harmless: two presses at once make one run, a second run removes nothing, a clip already gone is no error;
 *   - somebody else is refused: no channel, another account than the one that asked; Media away is a failed run and a
 *     502, never "nothing to remove".
 *
 *   node test/ai-clip-removal.test.js
 */
'use strict';
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};
console.error = () => {};

// Alice (3) streams on stream 10, Bob (4) on stream 11.
const START = [
    { id: 1, user_id: 3, channel_user_id: 3, stream_id: 10, auto_generated: true, title: 'AI: chat lost it' },
    { id: 2, user_id: 3, channel_user_id: 3, stream_id: 10, auto_generated: true, title: 'AI: lights out', visibility: 'private' },
    { id: 3, user_id: 4, channel_user_id: 3, stream_id: 10, auto_generated: false, title: 'Bob clipped Alice' },
    { id: 4, user_id: 3, channel_user_id: 3, stream_id: 10, auto_generated: false, title: 'Alice clipped herself' },
    { id: 5, user_id: 4, channel_user_id: 4, stream_id: 11, auto_generated: true, title: 'AI: Bob\'s stream' },
    // Media's record says Alice's channel, but its stream is Bob's: the channel's resolver decides, as for one delete.
    { id: 6, user_id: 3, channel_user_id: 3, stream_id: 11, auto_generated: true, title: 'AI: misfiled' },
];
let CLIPS = [];
let honour = true;          // whether the Media stand-in applies the filters
let mediaDown = false;
let onGet = null;           // (id) => a change Media makes just before a clip is read again
let hold = null;            // a promise the list waits on (a slow Media), so a second press arrives mid-run
const deleted = [];
const purged = [];

let failures = 0;
async function check(name, fn) {
    CLIPS = START.map((c) => ({ ...c })); honour = true; mediaDown = false; onGet = null; hold = null; deleted.length = 0; purged.length = 0;
    removal._runs.clear();
    try { await fn(); quiet('  ✓', name); }
    catch (e) { failures++; quiet('  ✗', name, '\n     ', e.stack.split('\n').slice(0, 3).join('\n      ')); }
}
let removal;

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();

    const auth = require('../server/auth/auth');
    const signIn = async (req) => {
        const id = Number(req.headers['x-test-user'] || 0);
        const u = id ? await db.getUserById(id) : null;
        if (u) { req.user = u; req.authSource = 'network'; }
        return u;
    };
    auth.requireAuth = async (req, res, next) => ((await signIn(req)) ? next() : res.status(401).json({ error: 'Authentication required' }));
    auth.optionalAuth = async (req, res, next) => { await signIn(req); next(); };

    const addUser = (id, username) => raw.prepare(
        `INSERT INTO users (id, username, display_name, email, password_hash, role, created_at) OVERRIDING SYSTEM VALUE
         VALUES (?, ?, ?, ?, 'x', 'streamer', '2025-01-01 00:00:00')`).run(id, username, username, `${username}@x`);
    await addUser(3, 'alice');
    await addUser(4, 'bob');
    await addUser(5, 'carol');   // no channel
    await db.ensureChannel(3);
    await db.ensureChannel(4);
    await db.run('INSERT INTO streams (id, user_id) OVERRIDING SYSTEM VALUE VALUES (10, 3), (11, 4)');

    const media = require('../server/media-client');
    const realGetClip = media.getClip;
    const gone = () => new media.MediaApiError('Clip not found', 404, { error: 'Clip not found' });
    media.listClips = async (q = {}) => {
        if (hold) await hold;
        if (mediaDown) throw new media.MediaApiError('down', 0, null);
        const rows = CLIPS.filter((c) => !honour || ((q.channel_user_id == null || String(c.channel_user_id) === String(q.channel_user_id))
            && (q.auto_generated == null || Number(c.auto_generated) === Number(q.auto_generated))));
        const offset = Number(q.offset) || 0, limit = Number(q.limit) || 50;
        return { clips: rows.slice(offset, offset + limit).map((c) => ({ ...c })), total: rows.length };
    };
    media.getClip = async (id) => {
        if (onGet) onGet(Number(id));
        const c = CLIPS.find((x) => x.id === Number(id));
        if (!c) throw gone();
        return { ...c };
    };
    media.deleteClip = async (id) => {
        const i = CLIPS.findIndex((x) => x.id === Number(id));
        if (i < 0) throw gone();
        CLIPS.splice(i, 1);
        deleted.push(Number(id));
        return { message: 'Clip deleted' };
    };
    media.getVod = async () => { throw gone(); };
    media.request = async () => { throw new media.MediaApiError('stubbed', 0, null); };
    require('../server/media-proxy/purge').afterDelete = async (kind, id) => { purged.push(`${kind}:${id}`); };

    removal = require('../server/media-proxy/ai-clip-removal');
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/clips', require('../server/media-proxy/clips'));
    const server = http.createServer(app).listen(0);
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    function call(method, p, user, headers = {}) {
        return new Promise((resolve, reject) => {
            const h = { ...headers };
            if (user) h['x-test-user'] = String(user);
            const req = http.request({ port: server.address().port, path: p, method, headers: h }, (res) => {
                let text = '';
                res.on('data', (c) => { text += c; });
                res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode, json }); });
            });
            req.on('error', reject);
            req.end();
        });
    }
    const finish = async (user) => { const r = removal.current(user); if (r) await r.promise; return (await call('GET', '/api/clips/my-stream/ai-removal', user)).json.run; };
    const URL = '/api/clips/my-stream/ai-removal';

    quiet('Remove the AI clips already made');

    await check('it says how many first: the AI clips of my own streams', async () => {
        const r = await call('GET', `${URL}?count=1`, 3);
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.json.count, 2, 'clips 1 and 2: the misfiled 6 is of Bob\'s stream, which pressing never removes');
        assert.strictEqual(r.json.run, null);
        assert.deepStrictEqual(deleted, [], 'counting deletes nothing');
    });

    await check('only AI-made clips of my channel go, each through Media and the normal after-delete', async () => {
        const r = await call('POST', URL, 3, { 'X-OV-Expected-Account': '3' });
        assert.strictEqual(r.status, 202);
        assert.strictEqual(r.json.started, true);
        const run = await finish(3);
        assert.strictEqual(run.state, 'done');
        assert.deepStrictEqual(deleted.sort(), [1, 2]);
        assert.deepStrictEqual(purged.sort(), ['clip:1', 'clip:2']);
        assert.deepStrictEqual({ total: run.total, removed: run.removed, kept: run.kept, failed: run.failed }, { total: 3, removed: 2, kept: 1, failed: 0 });
        assert.deepStrictEqual(CLIPS.map((c) => c.id).sort(), [3, 4, 5, 6], "people's clips, Bob's AI clip and the one of Bob's stream stay");
    });

    await check('a Media that ignores the filters still never hands over a person\'s clip or another channel\'s', async () => {
        honour = false;
        await call('POST', URL, 3);
        await finish(3);
        assert.deepStrictEqual(deleted.sort(), [1, 2]);
    });

    await check('read again before each delete: a clip that stopped being an AI clip stays', async () => {
        onGet = (id) => { if (id === 2) CLIPS.find((c) => c.id === 2).auto_generated = false; };
        await call('POST', URL, 3);
        const run = await finish(3);
        assert.deepStrictEqual(deleted, [1]);
        assert.ok(CLIPS.some((c) => c.id === 2));
        assert.strictEqual(run.removed, 1);
    });

    await check('a clip whose channel cannot be read just now stays, and counts as not removed', async () => {
        const lineage = require('../server/lineage/resolver');
        const real = lineage.resolveOwner;
        lineage.resolveOwner = async (input, opts) => (String(input.clip_id) === '2' ? { status: 'unresolved', reason: 'source_unavailable' } : real(input, opts));
        try {
            await call('POST', URL, 3);
            const run = await finish(3);
            assert.deepStrictEqual(deleted, [1]);
            assert.deepStrictEqual({ removed: run.removed, failed: run.failed }, { removed: 1, failed: 1 });
        } finally { lineage.resolveOwner = real; }
    });

    await check('twice is harmless: two presses at once make one run, again removes nothing, gone is no error', async () => {
        let letGo; hold = new Promise((r) => { letGo = r; });
        const [a, b] = await Promise.all([call('POST', URL, 3), call('POST', URL, 3)]);
        hold = null; letGo();
        assert.deepStrictEqual([a.status, b.status], [202, 202]);
        assert.deepStrictEqual([a.json.started, b.json.started].sort(), [false, true], 'one run');
        await finish(3);
        assert.deepStrictEqual(deleted.sort(), [1, 2], 'each clip deleted once');
        const again = await call('POST', URL, 3);
        assert.strictEqual(again.json.started, true);
        const run = await finish(3);
        assert.deepStrictEqual(deleted.sort(), [1, 2], 'the second run deletes nothing more');
        assert.strictEqual(run.state, 'done');
        assert.strictEqual(run.removed, 0);
        // Deleted elsewhere between the list and the delete: counted as removed, not as a failure.
        CLIPS = START.map((c) => ({ ...c }));
        onGet = (id) => { if (id === 1) CLIPS = CLIPS.filter((c) => c.id !== 1); };
        await call('POST', URL, 3);
        const late = await finish(3);
        assert.deepStrictEqual({ removed: late.removed, failed: late.failed }, { removed: 2, failed: 0 });
    });

    await check('a reload finds the run and its count', async () => {
        let letGo; hold = new Promise((r) => { letGo = r; });
        await call('POST', URL, 3);
        const mid = await call('GET', `${URL}?count=1`, 3);
        assert.strictEqual(mid.json.run.state, 'running');
        assert.strictEqual(mid.json.count, undefined, 'no second count while a run is on');
        hold = null; letGo();
        await removal.current(3).promise;
        const after = await call('GET', `${URL}?count=1`, 3);
        assert.strictEqual(after.json.run.state, 'done');
        assert.strictEqual(after.json.run.removed, 2);
        assert.strictEqual(after.json.count, 0, 'nothing is offered that pressing would not remove (Media still lists the misfiled 6)');
    });

    await check('somebody else is refused: no channel, another account, nothing anyone else has', async () => {
        assert.strictEqual((await call('GET', `${URL}?count=1`, 5)).status, 403);
        assert.strictEqual((await call('POST', URL, 5)).status, 403);
        assert.strictEqual((await call('POST', URL)).status, 401);
        const switched = await call('POST', URL, 4, { 'X-OV-Expected-Account': '3' });
        assert.strictEqual(switched.status, 409, 'the press was made as Alice, the request signs in as Bob');
        assert.strictEqual(removal.current(4), null);
        assert.strictEqual(removal.current(3), null);
        // Bob's own run takes only Bob's AI clip, never Alice's.
        await call('POST', URL, 4);
        await finish(4);
        assert.deepStrictEqual(deleted, [5]);
    });

    await check('Media away is an error, never "nothing to remove"', async () => {
        mediaDown = true;
        const count = await call('GET', `${URL}?count=1`, 3);
        assert.strictEqual(count.status, 502);
        assert.strictEqual(count.json.count, undefined);
        await call('POST', URL, 3);
        const run = await finish(3);
        assert.strictEqual(run.state, 'failed');
        assert.ok(/Media/.test(run.error));
        assert.deepStrictEqual(deleted, []);
    });

    await check('a Media that answers 200 with something that is not the clip has removed nothing', async () => {
        // The real media-client: a 200 whose body is not JSON (a page from something in between) reads as null.
        const stub = media.getClip;
        const realFetch = global.fetch;
        global.fetch = async (url, opts) => (/\/clips\/2$/.test(String(url)) && (!opts || !opts.method || opts.method === 'GET')
            ? new Response('<html>Bad gateway page</html>', { status: 200, headers: { 'content-type': 'text/html' } })
            : realFetch(url, opts));
        media.getClip = async (id, opts) => (Number(id) === 2 ? await realGetClip(id, opts) : await stub(id, opts));
        try {
            await call('POST', URL, 3);
            const run = await finish(3);
            assert.ok(CLIPS.some((c) => c.id === 2), 'clip 2 is still at Media');
            assert.deepStrictEqual({ removed: run.removed, failed: run.failed }, { removed: 1, failed: 1 }, 'not "removed"');
            assert.deepStrictEqual(deleted, [1]);
        } finally { media.getClip = stub; global.fetch = realFetch; }
    });

    await check('a delete Media did but whose answer was lost is removed, after-delete included', async () => {
        const stub = media.deleteClip;
        media.deleteClip = async (id) => { await stub(id); throw new media.MediaApiError('Media timed out after 30000ms', 0, null); };
        try {
            await call('POST', URL, 3);
            const run = await finish(3);
            assert.deepStrictEqual({ removed: run.removed, failed: run.failed }, { removed: 2, failed: 0 });
            assert.deepStrictEqual(purged.sort(), ['clip:1', 'clip:2'], "the thread, Live's rows and the search entry of 1 and 2");
        } finally { media.deleteClip = stub; }
    });

    await check('a delete Media finished only later: the next press still owes it its after-delete', async () => {
        const stub = media.deleteClip;
        const late = [];
        media.deleteClip = async (id) => { late.push(Number(id)); throw new media.MediaApiError('Media timed out after 30000ms', 0, null); };
        try {
            await call('POST', URL, 3);
            const first = await finish(3);
            assert.deepStrictEqual({ removed: first.removed, failed: first.failed }, { removed: 0, failed: 2 });
        } finally { media.deleteClip = stub; }
        CLIPS = CLIPS.filter((c) => !late.includes(c.id));   // Media got there after all: it lists them no more
        const count = await call('GET', `${URL}?count=1`, 3);
        assert.strictEqual(count.json.count, 2, 'the page has something to press for');
        await call('POST', URL, 3);
        const again = await finish(3);
        assert.deepStrictEqual({ removed: again.removed, failed: again.failed }, { removed: 2, failed: 0 });
        assert.deepStrictEqual(purged.sort(), ['clip:1', 'clip:2']);
        assert.strictEqual((await call('GET', `${URL}?count=1`, 3)).json.count, 0);
    });

    await check('my AI clip whose stream and recording are gone goes, as its one delete lets me', async () => {
        CLIPS.push({ id: 7, user_id: 3, channel_user_id: 3, vod_id: 70, auto_generated: true, title: 'AI: from a deleted upload' });
        CLIPS.push({ id: 8, user_id: 3, channel_user_id: 3, vod_id: 70, auto_generated: true, title: 'AI: another' });
        // Of nobody's resolved channel, and Media's record names Bob's: not mine to take.
        CLIPS.push({ id: 9, user_id: 3, channel_user_id: 4, vod_id: 70, auto_generated: true, title: 'AI: filed under Bob' });
        assert.strictEqual((await call('DELETE', '/api/clips/8', 3)).status, 200, 'the normal delete lets Alice delete it');
        assert.strictEqual((await call('GET', `${URL}?count=1`, 3)).json.count, 3, 'clips 1, 2 and 7');
        await call('POST', URL, 3);
        const run = await finish(3);
        assert.deepStrictEqual(deleted.sort(), [1, 2, 7, 8]);
        assert.ok(CLIPS.some((c) => c.id === 9));
        assert.strictEqual(run.removed, 3);
    });

    server.close();
    quiet(failures ? `\n${failures} failed` : '\nAll passed');
    process.exit(failures ? 1 : 0);
})().catch((e) => { quiet(e); process.exit(1); });

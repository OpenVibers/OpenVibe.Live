'use strict';
// A clip's chat line (server/media-proxy/clip-notify.js): a clip deleted on Media during its grace stops being asked
// about, and clips that keep waiting never keep a clip that just came due from being said. What this proves, on the
// real database and the real Media client, with only fetch stubbed (Media's answers are its real bodies):
//   - Media answers its own 404 for a missing clip ({"error":"Clip not found"}): the clip is no longer due, its
//     discussion is hidden and Live's rows about it (AI state, unique views) are gone (as the AI backfill does);
//   - any other 404 (Media's tenant lookup failing answers {"error":"Unknown app"} for every clip; a bare 404 from a
//     proxy) and any other failure (503, unreachable): the clip stays due, its discussion and rows untouched;
//   - with twenty-five older clips still due, the sweep's batch of twenty holds the one that just came due.
//   node --import ./test/helpers/pg-preload.mjs test/clip-notify-gone.test.js
const assert = require('node:assert/strict');
process.env.LIVE_DRILL = '1';
process.env.NODE_ENV = 'test';
console.warn = () => {};
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
const db = require('../server/db/database');
const comments = require('../server/comments-client');
const notify = require('../server/media-proxy/clip-notify');

const hidden = [];
comments.hideThreadOf = (type, id) => { hidden.push(`${type}:${id}`); };
// clip id → Media's answer: [status, body text], or 'unreachable'. Anything else: 200 with no body (kept pending).
const answers = new Map();
globalThis.fetch = async (url) => {
    const m = /\/api\/v1\/[^/]+\/clips\/(\d+)$/.exec(String(url));
    const answer = m ? answers.get(Number(m[1])) : null;
    if (answer === 'unreachable') throw new TypeError('fetch failed');
    const [status, text] = answer || [200, ''];
    return new Response(text, { status, headers: { 'Content-Type': 'application/json' } });
};
// Word for word what OpenVibe.Media answers: server/vod/clips-routes.js _getClipScoped, server/auth.js tenantAuth.
const CLIP_NOT_FOUND = JSON.stringify({ error: 'Clip not found' });
const UNKNOWN_APP = JSON.stringify({ error: 'Unknown app' });
const views = async (id) => Number((await db.get("SELECT COUNT(*) AS n FROM content_views WHERE content_type = 'clip' AND content_id = ?", [id])).n);
const seed = async (id) => {
    await db.scheduleClipNotifyState(id, 0);
    await db.run("INSERT INTO content_views (content_type, content_id, ip) VALUES ('clip', ?, '10.0.0.1')", [id]);
};
const due = async () => (await db.getDueClipNotifies(20)).map((r) => Number(r.clip_id));
const at = (secondsAgo) => new Date(Date.now() - secondsAgo * 1000).toISOString().replace('T', ' ').slice(0, 19);

(async () => {
    assert.ok(globalThis.__ovLiveTestDb, 'use the isolated Live test database');
    await db.initDb();

    // Deleted on Media during the grace: Media's 404 for a missing clip, so it is not asked about again.
    await seed(501);
    answers.set(501, [404, CLIP_NOT_FOUND]);
    assert.ok((await due()).includes(501));
    await notify._sendOne(501);
    assert.ok(!(await due()).includes(501), 'a clip Media no longer has is not asked about again');
    assert.equal(await db.getClipAiState(501), undefined, "and Live's row about it is gone");
    assert.equal(await views(501), 0, 'and its view records');
    assert.deepEqual(hidden, ['clip:501']);

    // Any other 404, Media down or unreachable: kept as it was, asked again next sweep.
    for (const [id, answer, what] of [
        [502, [404, UNKNOWN_APP], "a 404 'Unknown app' (Media's tenant lookup failed)"],
        [503, [404, '<html>Not Found</html>'], 'a 404 without Media\'s clip answer'],
        [504, [503, JSON.stringify({ error: 'Service unavailable' })], 'a 503'],
        [505, 'unreachable', 'no reply'],
    ]) {
        await seed(id);
        answers.set(id, answer);
        await notify._sendOne(id);
        assert.ok((await due()).includes(id), `${what} keeps the clip due`);
        assert.ok(await db.getClipAiState(id), `${what} keeps Live's row about the clip`);
        assert.equal(await views(id), 1, `${what} keeps its view records`);
        await db.markClipNotifiedState(id);
    }
    assert.deepEqual(hidden, ['clip:501'], 'and hides no other discussion');

    // Twenty-five clips still due from minutes ago, then one that just came due.
    // Written in that order, each once: a batch read without an order hands back the oldest rows first.
    for (let id = 600; id < 625; id++) {
        await db.run('INSERT INTO clip_ai_state (clip_id, clip_notify_at) VALUES (?, ?)', [id, at(600 - (id - 600))]);
    }
    await db.run('INSERT INTO clip_ai_state (clip_id, clip_notify_at) VALUES (?, ?)', [700, at(1)]);
    const batch = await due();
    assert.equal(batch.length, 20);
    assert.ok(batch.includes(700), 'the clip that just came due is in the batch of twenty');

    console.log('clip-notify-gone: ok');
})().catch((err) => { console.error(err); process.exit(1); });

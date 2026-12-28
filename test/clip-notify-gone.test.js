'use strict';
// A clip's chat line (server/media-proxy/clip-notify.js): a clip deleted on Media during its grace stops being asked
// about, and clips that keep waiting never keep a clip that just came due from being said. What this proves, on the
// real database with only Media's reads stubbed:
//   - Media answers 404: the clip is no longer due and Live's row about it is gone (as the AI backfill does);
//   - Media fails another way (503, unreachable): the clip stays due and is asked again next sweep;
//   - with twenty-five older clips still due, the sweep's batch of twenty holds the one that just came due.
//   node --import ./test/helpers/pg-preload.mjs test/clip-notify-gone.test.js
const assert = require('node:assert/strict');
process.env.LIVE_DRILL = '1';
process.env.NODE_ENV = 'test';
console.warn = () => {};
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
const db = require('../server/db/database');
const media = require('../server/media-client');
const comments = require('../server/comments-client');
const notify = require('../server/media-proxy/clip-notify');

const hidden = [];
comments.hideThreadOf = (type, id) => { hidden.push(`${type}:${id}`); };
const answers = new Map();   // clip id → the error Media answers with
media.getClip = async (id) => { const err = answers.get(Number(id)); if (err) throw err; return null; };
const mediaError = (status) => Object.assign(new Error(`Media ${status}`), { name: 'MediaApiError', status });
const due = async () => (await db.getDueClipNotifies(20)).map((r) => Number(r.clip_id));
const at = (secondsAgo) => new Date(Date.now() - secondsAgo * 1000).toISOString().replace('T', ' ').slice(0, 19);

(async () => {
    assert.ok(globalThis.__ovLiveTestDb, 'use the isolated Live test database');
    await db.initDb();

    // Deleted on Media during the grace: a 404, so it is not asked about again.
    await db.scheduleClipNotifyState(501, 0);
    answers.set(501, mediaError(404));
    assert.ok((await due()).includes(501));
    await notify._sendOne(501);
    assert.ok(!(await due()).includes(501), 'a clip Media no longer has is not asked about again');
    assert.equal(await db.getClipAiState(501), undefined, "and Live's row about it is gone");
    assert.deepEqual(hidden, ['clip:501']);

    // Media down or unreachable: kept, asked again next sweep.
    for (const [id, status] of [[502, 503], [503, 0]]) {
        await db.scheduleClipNotifyState(id, 0);
        answers.set(id, mediaError(status));
        await notify._sendOne(id);
        assert.ok((await due()).includes(id), `a Media answer of ${status || 'no reply'} keeps the clip due`);
        await db.markClipNotifiedState(id);
    }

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

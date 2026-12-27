'use strict';
// The Rundown's episode write-ups in OpenVibe.AI's batch class (RUNDOWN_EPISODE_BATCH=on, off by default), against a
// stub Network and a stub AI service over HTTP. Off, the write-up is one ordinary run as before (episode, picture and
// announcement at once). On, the tick queues it with options { latency: 'batch', deadline_hours: 3 } and keeps the run id
// in rundown_ai_jobs (kind 'episode'); while it waits the stream is not picked again and nothing shows: no episode, no
// picture, no chat line. A later pass (after a restart) applies the answer once: the episode, its picture and its one
// announcement together, metered at the run's own cost to the streamer. An expired batch falls back once to the ordinary
// run. An answer landing past the announcement window is written but not announced. Deleting a take cancels the kept
// work and the desk asks again from what is left; deleting the episode cancels it for good.
const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const { serviceAuth } = require('openvibe-contracts');

process.env.OV_OAUTH_CLIENT_ID = 'live';
process.env.OV_OAUTH_CLIENT_SECRET = 'live-secret';
delete process.env.AI_SERVICE;
delete process.env.RUNDOWN_EPISODE_BATCH;
delete process.env.RUNDOWN_TOPIC_BATCH;

const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const network = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
        const f = new URLSearchParams(raw);
        const now = Math.floor(Date.now() / 1000);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ access_token: serviceAuth.signServiceToken({ iss: 'https://openvibe.network', sub: 'svc:live', actor_type: 'service', aud: [f.get('audience')], cap: ['ai.run.create', 'ai.run.read'], iat: now, exp: now + 300, jti: `tok_${now}${Math.random().toString(36).slice(2, 10)}` }, keys.privateKey), expires_in: 300 }));
    });
});

// The AI stub: runs by id, one run per idempotency key, batch runs queue.
const runs = new Map();
const byKey = new Map();
const posts = [];
let created = 0;
let loseBatchReply = 0;   // the next N batch asks: AI makes the run, the reply is lost (a 502 from the proxy)
let refuseBatch = false;  // AI refuses the batch class (429)
let downBatch = 0;        // the next N batch asks: a 503 before anything is made
let onPost = null;        // runs while AI "works" on a POSTed run: a hide or an opt-out in the middle of a call
const answer = (body) => ({ title: `Episode of ${body.input.title}`, logline: 'A night of takes.', recap: `${body.input.segments.length} takes.\n\nThen more.`, chapters: [{ index: 0, title: 'Opening' }] });
const ai = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
        const reply = (status, body) => { res.statusCode = status; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(body)); };
        if (req.method === 'GET') {
            const r = runs.get(decodeURIComponent(req.url.split('/').pop()));
            return r ? reply(200, { run: r }) : reply(404, { code: 'run.not_found' });
        }
        const cancel = /^\/api\/v1\/runs\/([^/]+)\/cancel$/.exec(req.url);
        if (cancel) {
            posts.push({ url: req.url, body: null });
            const r = runs.get(decodeURIComponent(cancel[1]));
            if (!r) return reply(404, { code: 'run.not_found' });
            if (!['queued', 'running'].includes(r.status)) return reply(409, { code: 'run.terminal' });
            r.status = 'cancelled';
            return reply(200, { run: r });
        }
        const body = JSON.parse(raw);
        posts.push({ url: req.url, body });
        if (onPost) await onPost(body);
        if (body.idempotency_key && byKey.has(body.idempotency_key)) return reply(200, { run: runs.get(byKey.get(body.idempotency_key)) });
        const batch = body.options && body.options.latency === 'batch';
        if (batch && refuseBatch) return reply(429, { code: 'quota.exceeded', detail: 'no batch today' });
        if (batch && downBatch > 0) { downBatch--; return reply(503, { code: 'unavailable' }); }
        created++;
        const id = `run_${String(created).padStart(26, '0')}`;
        const r = batch
            ? { id, status: 'queued', synthetic: false, workflow: { key: body.workflow, version: 1 }, output: null }
            : { id, status: 'succeeded', synthetic: false, workflow: { key: body.workflow, version: 1 }, output: answer(body), provenance: { model: 'm-ordinary' }, usage: { tokens_in: 100, tokens_out: 20, cost_usd: 0.002 } };
        runs.set(id, r);
        if (body.idempotency_key) byKey.set(body.idempotency_key, id);
        if (batch && loseBatchReply > 0) { loseBatchReply--; return reply(502, { code: 'bad_gateway' }); }
        return reply(batch ? 202 : 200, { run: r });
    });
});

(async () => {
    await new Promise((r) => network.listen(0, '127.0.0.1', r));
    await new Promise((r) => ai.listen(0, '127.0.0.1', r));
    process.env.OV_NETWORK_INTERNAL_URL = `http://127.0.0.1:${network.address().port}`;
    process.env.OV_AI_INTERNAL_URL = `http://127.0.0.1:${ai.address().port}`;
    const db = require('../server/db/database');
    await db.initDb();
    const llm = require('../server/ai/llm');   // installs the ai_usage recorder
    llm.isEnabled = async () => true;
    llm.bulkWithinBudget = async () => true;
    const announced = [];
    require('../server/chat/chat-delivery').message = async (line) => { announced.push(line); return true; };
    const desk = require('../server/rundown/desk');
    const del = require('../server/rundown/delete');

    await db.createUser({ username: 'episodegoose', email: 'episodegoose@example.test', password_hash: 'x', display_name: 'episodegoose', stream_key: 'episodegoose'.padEnd(32, '0') });
    const user = await db.get('SELECT id FROM users WHERE username = ?', ['episodegoose']);
    await db.ensureChannel(user.id);
    // An ended stream read to the end, with two takes: due for its episode.
    const stream = async (title, endedAgoMin = 30) => {
        const id = Number((await db.createStream({ user_id: user.id, title, category: 'irl', protocol: 'rtmp' })).lastInsertRowid);
        await db.run("UPDATE streams SET is_live = 0, started_at = datetime('now', ?), ended_at = datetime('now', ?), duration_seconds = 3600 WHERE id = ?", [`-${endedAgoMin + 60} minutes`, `-${endedAgoMin} minutes`, id]);
        await db.addTimelineEvents([{ stream_id: id, user_id: user.id, vod_id: null, kind: 'speech', start_sec: 5, end_sec: 9, text: 'Hello chat.', label: null, confidence: 0.9 }]);
        await db.run('INSERT INTO rundown_progress (stream_id, read_to_sec, done, updated_at) VALUES (?, 500, 0, ov_now())', [id]);
        for (let i = 1; i <= 2; i++) {
            await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, vod_id, said_at, status)
                VALUES (?, ?, NULL, ?, ?, ?, ?, NULL, 4, '[]', NULL, ov_now(), 'live')`, [id, user.id, i * 60, i * 60 + 30, `${title} take ${i}`, `They talked about ${title} (${i}).`]);
        }
        return id;
    };
    const userRow = async () => await db.get('SELECT id, username, display_name FROM users WHERE id = ?', [user.id]);
    const streamRow = async (id) => ({ ...await db.get('SELECT * FROM streams WHERE id = ?', [id]), read_to_sec: 500 });
    const episode = async (id) => await db.get('SELECT title, chapters_json FROM rundown_episodes WHERE stream_id = ?', [id]);
    const picture = async (id) => await db.get('SELECT status FROM rundown_pictures WHERE stream_id = ?', [id]);
    const progress = async (id) => Number((await db.get('SELECT done FROM rundown_progress WHERE stream_id = ?', [id])).done);
    const job = async (id) => await db.get("SELECT * FROM rundown_ai_jobs WHERE kind = 'episode' AND item_id = ?", [id]);
    const restart = () => desk._test.reset();   // nothing in memory carries a pending run: only the table does
    const runPosts = () => posts.filter((x) => /^\/api\/v1\/runs\?/.test(x.url));
    const linesFor = (id) => announced.filter((a) => a.metadata && a.metadata.rundown_episode === id);

    try {
        // ── 1. Off by default: one ordinary run, the episode, its picture and announcement at once ──
        const off = await stream('Fridges');
        assert.deepStrictEqual(await desk.writeEpisode(await streamRow(off), await userRow()), { called: true, episode: true });
        assert.strictEqual(runPosts()[0].body.options, undefined, 'no batch class while the switch is off');
        const owner = { service: 'live', type: 'user', id: String(user.id) };
        assert.deepStrictEqual(runPosts()[0].body.attribution, owner, 'the ordinary run is attributed to the streamer');
        assert.strictEqual((await episode(off)).title, 'Episode of Fridges');
        assert.ok(await picture(off), 'the picture is queued');
        assert.strictEqual(linesFor(off).length, 1, 'announced');
        assert.equal(linesFor(off)[0].metadata.picture_url, new URL(`/api/rundown/e/${off}/picture`, linesFor(off)[0].metadata.url).href,
            'a notice keeps the public resolver even before its art finishes');
        assert.strictEqual(await job(off), undefined, 'no batch row while the switch is off');

        process.env.RUNDOWN_EPISODE_BATCH = 'on';

        // ── 2. On: the tick queues it, keeps the run id, and shows nothing yet ──
        const queued = await stream('Autofill');
        restart();
        let r = await desk.tick();
        assert.strictEqual(r.queued, 1, 'one write-up queued');
        assert.strictEqual(r.episodes, 0);
        const start = runPosts()[runPosts().length - 1];
        assert.strictEqual(start.body.workflow, 'live.rundown.episode');
        assert.deepStrictEqual(start.body.options, { latency: 'batch', deadline_hours: 3 }, 'the batch class with a 3 h deadline');
        assert.ok(/[?&]wait=0\b/.test(start.url), 'the desk does not wait for a batch run');
        assert.ok(new RegExp(`^rundown:episode:${queued}:[0-9a-f]{16}:1:batch$`).test(start.body.idempotency_key), start.body.idempotency_key);
        assert.deepStrictEqual(start.body.attribution, owner, 'the batch run is attributed to the streamer, as the ordinary one is');
        let row = await job(queued);
        assert.strictEqual(row.status, 'pending');
        assert.strictEqual(row.run_id, runs.get(byKey.get(start.body.idempotency_key)).id);
        assert.strictEqual(await episode(queued), undefined, 'no episode before the answer');
        assert.strictEqual(await picture(queued), undefined, 'no picture before the answer');
        assert.strictEqual(linesFor(queued).length, 0, 'no announcement before the answer');
        assert.strictEqual(await progress(queued), 0, 'the stream is not finished yet');

        // ── 3. A restart while it waits: the next tick neither asks again nor falls back ──
        restart();
        let before = runPosts().length;
        r = await desk.tick();
        assert.strictEqual(runPosts().length, before, 'a stream with an open batch is not written up again');
        assert.strictEqual(r.queued, 0);

        // ── 4. The answer lands: the episode, picture and one announcement together, metered once to the streamer ──
        Object.assign(runs.get(row.run_id), { status: 'succeeded', output: { title: 'Autofill, again', logline: 'Cold takes.', recap: 'Two takes.\n\nThen more.', chapters: [{ index: 1, title: 'Second' }] }, provenance: { model: 'm-batch-ep' }, usage: { tokens_in: 100, tokens_out: 20, cost_usd: 0.001 } });
        restart();
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 0, episodes: 1, calls: 0 });
        const ep = await episode(queued);
        assert.strictEqual(ep.title, 'Autofill, again');
        assert.strictEqual(JSON.parse(ep.chapters_json)[0].sec, 120, 'chapters point at the kept takes');
        assert.ok(await picture(queued), 'the picture is queued from the answer');
        assert.strictEqual(linesFor(queued).length, 1, 'announced when the answer lands');
        assert.strictEqual(await progress(queued), 1, 'the stream is finished');
        row = await job(queued);
        assert.strictEqual(row.status, 'done');
        assert.deepStrictEqual([row.input, row.context], [{}, {}], 'a finished row keeps no input or snapshot');
        const usage = await db.all("SELECT cost_usd, owner_user_id FROM ai_usage WHERE kind = 'rundown_episode' AND model = 'm-batch-ep'");
        assert.strictEqual(usage.length, 1, 'metered once');
        assert.strictEqual(Number(usage[0].cost_usd), 0.001, 'at the price the run reports');
        assert.strictEqual(Number(usage[0].owner_user_id), user.id, 'to the streamer');
        await desk.collectBatches(4);
        assert.strictEqual(linesFor(queued).length, 1, 'never announced twice');

        // ── 5. The batch expires: one fallback, the ordinary run, the same input ──
        const expired = await stream('Boxing');
        restart();
        await desk.tick();
        row = await job(expired);
        runs.get(row.run_id).status = 'expired';
        restart();
        before = runPosts().length;
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 0, episodes: 1, calls: 1 });
        assert.strictEqual(runPosts().length, before + 1, 'one fallback run');
        const fb = runPosts()[runPosts().length - 1].body;
        assert.strictEqual(fb.workflow, 'live.rundown.episode');
        assert.strictEqual(fb.options, undefined, 'the fallback is the ordinary class');
        assert.strictEqual(fb.idempotency_key, `${row.run_key}:fallback`);
        assert.deepStrictEqual(fb.input, row.input, 'the fallback sends the same input the batch had');
        assert.deepStrictEqual(fb.attribution, owner, 'the fallback is attributed to the streamer');
        assert.strictEqual((await episode(expired)).title, 'Episode of Boxing');
        assert.strictEqual(linesFor(expired).length, 1);

        // ── 6. An answer past the announcement window: written, not announced ──
        const old = await stream('Old news', 7 * 60);
        restart();
        await desk.writeEpisode(await streamRow(old), await userRow());
        row = await job(old);
        Object.assign(runs.get(row.run_id), { status: 'succeeded', output: { title: 'Old news', logline: 'Late.', recap: 'Late.' }, provenance: { model: 'm-batch-ep' }, usage: { cost_usd: 0.001 } });
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 0, episodes: 1, calls: 0 });
        assert.strictEqual((await episode(old)).title, 'Old news');
        assert.strictEqual(linesFor(old).length, 0, 'stale news is not announced');

        // ── 7. A take deleted while it waits: cancelled, never applied; the desk asks again from what is left ──
        const dt = await stream('Deleted take');
        restart();
        await desk.writeEpisode(await streamRow(dt), await userRow());
        row = await job(dt);
        const takes = (await db.all('SELECT id FROM rundown_segments WHERE stream_id = ? ORDER BY start_sec', [dt])).map((x) => Number(x.id));
        await del.deleteTake(takes[0], { id: user.id });
        assert.strictEqual((await job(dt)).status, 'cancelled', 'the delete cancels the kept work');
        assert.deepStrictEqual([(await job(dt)).input, (await job(dt)).context], [{}, {}], 'the deleted take\'s words are not kept');
        Object.assign(runs.get(row.run_id), { status: 'succeeded', output: { title: 'From a deleted take', logline: 'x', recap: 'x' }, provenance: { model: 'm-batch-ep' }, usage: { cost_usd: 0.001 } });
        restart();
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 0, episodes: 0, calls: 0 });
        assert.strictEqual(await episode(dt), undefined, 'the pre-deletion answer is never applied');
        assert.strictEqual(linesFor(dt).length, 0);
        assert.strictEqual((await job(dt)).status, 'failed');
        await desk.tick();
        row = await job(dt);
        assert.strictEqual(row.status, 'pending', 'asked again');
        assert.ok(/:2$/.test(row.run_key), 'under a new key');
        assert.strictEqual(row.input.segments.length, 1, 'from the take that is left');

        // ── 8. The episode deleted while it waits: cancelled for good, never applied, not asked again ──
        await del.deleteEpisode(dt, { id: user.id });
        assert.strictEqual((await job(dt)).status, 'cancelled');
        runs.get(row.run_id).status = 'expired';
        restart();
        before = runPosts().length;
        await desk.collectBatches(4);
        await desk.tick();
        assert.strictEqual(runPosts().length, before, 'no fallback and no new ask for a deleted write-up');
        assert.strictEqual(await episode(dt), undefined);
        assert.strictEqual((await job(dt)).status, 'failed');

        // ── 9. The streamer opts out while it waits and the batch expires: their words are not sent again ──
        const read = require('../server/rundown/read');
        const oo = await stream('Opted out');
        restart();
        await desk.writeEpisode(await streamRow(oo), await userRow());
        row = await job(oo);
        assert.strictEqual(row.status, 'pending');
        await read.setOptOut(user.id, true);
        runs.get(row.run_id).status = 'expired';
        restart();
        before = runPosts().length;
        await desk.collectBatches(4);
        assert.strictEqual(runPosts().length, before, 'no fallback for a streamer who opted out since');
        assert.strictEqual(await episode(oo), undefined);
        assert.ok(['cancelled', 'failed'].includes((await job(oo)).status), (await job(oo)).status);
        assert.deepStrictEqual([(await job(oo)).input, (await job(oo)).context], [{}, {}], 'an opted-out streamer\'s words are not kept');
        // ...and one still queued is cancelled at AI at once, unpaid.
        await read.setOptOut(user.id, false);
        const oq = await stream('Opted out, queued');
        restart();
        await desk.writeEpisode(await streamRow(oq), await userRow());
        row = await job(oq);
        await read.setOptOut(user.id, true);
        await desk.collectBatches(4);
        assert.strictEqual(runs.get(row.run_id).status, 'cancelled', 'the batch run is cancelled at AI');
        assert.deepStrictEqual((await job(oq)).input, {}, 'its words are blanked');
        await read.setOptOut(user.id, false);

        // ── 10. The stream is erased while it waits (an erased account): the batch run is cancelled, its words blanked ──
        const gone = await stream('Erased');
        restart();
        await desk.writeEpisode(await streamRow(gone), await userRow());
        row = await job(gone);
        await db.run('DELETE FROM streams WHERE id = ?', [gone]);
        before = runPosts().length;
        await desk.collectBatches(4);
        assert.strictEqual(runs.get(row.run_id).status, 'cancelled', 'the batch run of an erased stream is cancelled at AI');
        assert.deepStrictEqual([(await job(gone)).input, (await job(gone)).context], [{}, {}], 'an erased stream\'s words are not kept');
        assert.strictEqual(runPosts().length, before, 'nothing sent');

        // ── 11. The episode deleted while its answer is being applied (two requests at once): nothing comes back ──
        const rc = await stream('Raced');
        restart();
        await desk.writeEpisode(await streamRow(rc), await userRow());
        row = await job(rc);
        Object.assign(runs.get(row.run_id), { status: 'succeeded', output: { title: 'Raced back', logline: 'x', recap: 'x' }, provenance: { model: 'm-batch-ep' }, usage: { cost_usd: 0.001 } });
        const realGet = db.get;
        let raced = false;
        // The delete lands after the answer's checks passed and before its write.
        db.get = async (sql, params) => {
            if (!raced && /^SELECT 1 FROM rundown_episodes WHERE stream_id = \?$/.test(String(sql).trim())) { raced = true; await del.deleteEpisode(rc, { id: user.id }); }
            return await realGet(sql, params);
        };
        try { assert.deepStrictEqual(await desk.collectBatches(4), { topics: 0, episodes: 0, calls: 0 }); } finally { db.get = realGet; }
        assert.ok(raced, 'the delete ran mid-apply');
        assert.strictEqual(await episode(rc), undefined, 'a write-up deleted mid-apply does not come back');
        assert.strictEqual(await picture(rc), undefined, 'nor its picture');
        assert.strictEqual(linesFor(rc).length, 0, 'nor is it announced');

        // ── 12. Staff take a take down while it waits: the answer is dropped, and the desk asks again from what is shown ──
        const hd = await stream('Taken down');
        restart();
        await desk.writeEpisode(await streamRow(hd), await userRow());
        row = await job(hd);
        let shown = (await db.all('SELECT id FROM rundown_segments WHERE stream_id = ? ORDER BY start_sec', [hd])).map((x) => Number(x.id));
        await read.hide('segment', shown[1]);
        Object.assign(runs.get(row.run_id), { status: 'succeeded', output: { title: 'From a hidden take', logline: 'x', recap: 'x', chapters: [{ index: 1, title: 'Hidden' }] }, provenance: { model: 'm-batch-ep' }, usage: { cost_usd: 0.001 } });
        restart();
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 0, episodes: 0, calls: 0 }, 'an answer written from a take taken down is not applied');
        assert.strictEqual(await episode(hd), undefined, 'the hidden take is not written up');
        assert.strictEqual(linesFor(hd).length, 0, 'nor announced');
        assert.strictEqual(await progress(hd), 0, 'the stream is written up again');
        await desk.tick();
        row = await job(hd);
        assert.strictEqual(row.status, 'pending', 'asked again');
        assert.deepStrictEqual(row.input.segments.map((x) => x.title), ['Taken down take 1'], 'from the take still shown');

        // ── 13. ...and when the batch expires instead, the taken-down take's words are not sent by the fallback ──
        const hx = await stream('Taken down, expired');
        restart();
        await desk.writeEpisode(await streamRow(hx), await userRow());
        row = await job(hx);
        shown = (await db.all('SELECT id FROM rundown_segments WHERE stream_id = ? ORDER BY start_sec', [hx])).map((x) => Number(x.id));
        await read.hide('segment', shown[1]);
        runs.get(row.run_id).status = 'expired';
        restart();
        before = runPosts().length;
        await desk.collectBatches(4);
        assert.strictEqual(runPosts().length, before, 'no fallback with a taken-down take\'s words');
        assert.strictEqual(await episode(hx), undefined);
        assert.strictEqual((await job(hx)).status, 'failed');

        // ── 14. AI made the batch run but its reply was lost: no second (ordinary) run; the next pass gets the same run ──
        const lost = await stream('Lost reply');
        restart();
        const made = created;
        loseBatchReply = 1;
        assert.deepStrictEqual(await desk.writeEpisode(await streamRow(lost), await userRow()), { called: true, failed: true }, 'nothing started in its place');
        assert.strictEqual(created - made, 1, 'only the batch run exists');
        assert.strictEqual(await episode(lost), undefined);
        assert.deepStrictEqual(await desk.writeEpisode(await streamRow(lost), await userRow()), { called: true, pending: true });
        row = await job(lost);
        assert.strictEqual(created - made, 1, 'asked again under the same key: AI hands back the run it made');
        assert.strictEqual(row.run_id, `run_${String(made + 1).padStart(26, '0')}`);
        // A batch ask that keeps getting no answer falls back to the ordinary call, but not at once.
        const lost3 = await stream('Lost three times');
        restart();
        downBatch = 3;
        assert.strictEqual((await desk.writeEpisode(await streamRow(lost3), await userRow())).failed, true);
        assert.strictEqual((await desk.writeEpisode(await streamRow(lost3), await userRow())).failed, true);
        assert.deepStrictEqual(await desk.writeEpisode(await streamRow(lost3), await userRow()), { called: true, episode: true }, 'the third ask with no answer: the ordinary call');
        assert.strictEqual(downBatch, 0);
        // A batch AI refuses outright (it answered: nothing was made) is the ordinary call at once.
        const nope = await stream('Refused');
        restart();
        refuseBatch = true;
        try { assert.deepStrictEqual(await desk.writeEpisode(await streamRow(nope), await userRow()), { called: true, episode: true }); } finally { refuseBatch = false; }
        assert.strictEqual(await job(nope), undefined);

        // ── 15. A hide or an opt-out cancels the kept write-up at once, as a delete does (main's rule for topic pages,
        // #1785): its words are blanked now, not kept until the next pass ──
        const hs = await stream('Hidden take, kept');
        restart();
        await desk.writeEpisode(await streamRow(hs), await userRow());
        assert.strictEqual((await job(hs)).status, 'pending');
        await read.hide('segment', (await db.get('SELECT id FROM rundown_segments WHERE stream_id = ? ORDER BY start_sec LIMIT 1', [hs])).id);
        assert.strictEqual((await job(hs)).status, 'cancelled', 'hiding a take cancels the kept write-up');
        assert.deepStrictEqual([(await job(hs)).input, (await job(hs)).context], [{}, {}], 'the hidden take\'s words are blanked at once');
        const he = await stream('Hidden episode, kept');
        restart();
        await desk.writeEpisode(await streamRow(he), await userRow());
        await db.run("INSERT INTO rundown_episodes (stream_id, user_id, title, aired_at, status) VALUES (?, ?, 'Hidden one', ov_now(), 'live')", [he, user.id]);
        await read.hide('episode', he);
        assert.strictEqual((await job(he)).status, 'cancelled', 'hiding the episode cancels its kept write-up');
        assert.deepStrictEqual((await job(he)).input, {});
        const ot = await stream('Opted out, kept');
        restart();
        await desk.writeEpisode(await streamRow(ot), await userRow());
        await read.setOptOut(user.id, true);
        assert.strictEqual((await job(ot)).status, 'cancelled', 'an opt-out cancels the kept write-up at once');
        assert.deepStrictEqual([(await job(ot)).input, (await job(ot)).context], [{}, {}], 'the opted-out streamer\'s words are blanked at once');
        await read.setOptOut(user.id, false);

        // ── 16. A take taken down while the batch POST awaits its refusal: the ordinary call is not sent with it ──
        const rh = await stream('Refused then hidden');
        const rhTake = (await db.get('SELECT id FROM rundown_segments WHERE stream_id = ? ORDER BY start_sec LIMIT 1', [rh])).id;
        restart();
        refuseBatch = true;
        onPost = async (body) => { if (body.options && body.input.title === 'Refused then hidden') await read.hide('segment', rhTake); };
        before = runPosts().length;
        try { assert.deepStrictEqual(await desk.writeEpisode(await streamRow(rh), await userRow()), { called: true, failed: true }); } finally { onPost = null; refuseBatch = false; }
        assert.strictEqual(runPosts().length, before + 1, 'only the refused batch ask: no ordinary run with the hidden take');
        assert.strictEqual(await episode(rh), undefined);
        // ...nor with the switch off: the ordinary call asks again right before its POST.
        delete process.env.RUNDOWN_EPISODE_BATCH;
        const ro = await stream('Out before the ordinary call');
        const ai2 = require('../server/ai/ai-service');
        const realStructured = ai2.structured;
        // The opt-out lands after the desk read the takes, before the run is POSTed.
        ai2.structured = async (w, i, o) => { if (w === 'live.rundown.episode' && i.title === 'Out before the ordinary call') await read.setOptOut(user.id, true); return await realStructured(w, i, o); };
        before = runPosts().length;
        try { await desk.writeEpisode(await streamRow(ro), await userRow()); } finally { ai2.structured = realStructured; }
        assert.strictEqual(runPosts().length, before, 'an opt-out before the ordinary POST: nothing sent');
        assert.strictEqual(await episode(ro), undefined);
        await read.setOptOut(user.id, false);

        // ── 17. An opt-out while AI writes the episode: nothing kept, and the desk is done with the stream (main's rule) ──
        const ow = await stream('Out while written');
        restart();
        onPost = async (body) => { if (body.input && body.input.title === 'Out while written') await read.setOptOut(user.id, true); };
        try { assert.deepStrictEqual(await desk.writeEpisode(await streamRow(ow), await userRow()), { called: true, failed: true }); } finally { onPost = null; }
        assert.strictEqual(await episode(ow), undefined, 'no episode from a streamer who opted out mid-call');
        assert.strictEqual(linesFor(ow).length, 0, 'not announced');
        assert.strictEqual(await progress(ow), 1, 'the desk is done with the stream, as readStretch and the tick are');
        await read.setOptOut(user.id, false);
        process.env.RUNDOWN_EPISODE_BATCH = 'on';

        // ── 18. An episode is its streamer's own page: a recording that is not Everyone is still written up when its
        // batch answer lands (main's stricter topic-page rule, TAKE_SHOWN, is not applied to episodes) ──
        const pv = await stream('Private recording');
        await db.run("INSERT INTO rundown_visibility (stream_id, vod_audience) VALUES (?, 'private')", [pv]);
        restart();
        await desk.writeEpisode(await streamRow(pv), await userRow());
        row = await job(pv);
        assert.strictEqual(row.status, 'pending');
        Object.assign(runs.get(row.run_id), { status: 'succeeded', output: { title: 'Only mine', logline: 'x', recap: 'x' }, provenance: { model: 'm-batch-ep' }, usage: { cost_usd: 0.001 } });
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 0, episodes: 1, calls: 0 });
        assert.strictEqual((await episode(pv)).title, 'Only mine', 'written for its streamer');
        assert.strictEqual(linesFor(pv).length, 0, 'but not announced: global chat gets only Everyone\'s episodes');

        // ── 19. The stream's slot goes unlisted while its write-up waits (main's #1884: no AI on an unlisted stream, told
        // to nobody): the batch run is cancelled at AI, its words blanked, nothing is sent, written or announced; listed
        // again, the desk writes it up anew ──
        const slotId = Number((await db.run('INSERT INTO managed_streams (user_id, slug, title, protocol, stream_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ov_now(), ov_now()) RETURNING id',
            [user.id, 'quiet', 'quiet', 'rtmp', `${user.id}quiet`.padEnd(40, 'q')])).lastInsertRowid);
        const ul = await stream('Went unlisted');
        await db.run('UPDATE streams SET managed_stream_id = ? WHERE id = ?', [slotId, ul]);
        restart();
        await desk.writeEpisode(await streamRow(ul), await userRow());
        row = await job(ul);
        assert.strictEqual(row.status, 'pending');
        await db.run('UPDATE managed_streams SET unlisted = true WHERE id = ?', [slotId]);
        before = runPosts().length;
        restart();
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 0, episodes: 0, calls: 0 });
        assert.strictEqual(runs.get(row.run_id).status, 'cancelled', 'the batch run of a stream gone unlisted is cancelled at AI');
        assert.deepStrictEqual([(await job(ul)).input, (await job(ul)).context], [{}, {}], 'an unlisted stream\'s words are not kept');
        assert.strictEqual(runPosts().length, before, 'nothing sent for an unlisted stream');
        assert.strictEqual(await episode(ul), undefined);
        assert.strictEqual(linesFor(ul).length, 0, 'an unlisted stream is announced to nobody');
        assert.strictEqual(await progress(ul), 0, 'not finished: listed again, it is written up anew');
        // Listed again: asked anew. The slot goes unlisted while that answer is being applied (after its checks, before
        // its write): nothing is written, pictured or announced.
        await db.run('UPDATE managed_streams SET unlisted = false WHERE id = ?', [slotId]);
        await db.run("UPDATE rundown_ai_jobs SET status = 'failed' WHERE kind = 'episode' AND item_id = ?", [ul]);
        restart();
        await desk.writeEpisode(await streamRow(ul), await userRow());
        row = await job(ul);
        assert.strictEqual(row.status, 'pending', 'listed again: asked anew');
        Object.assign(runs.get(row.run_id), { status: 'succeeded', output: { title: 'Unlisted after all', logline: 'x', recap: 'x' }, provenance: { model: 'm-batch-ep' }, usage: { cost_usd: 0.001 } });
        let unlisted = false;
        db.get = async (sql, params) => {
            if (!unlisted && /^SELECT 1 FROM rundown_episodes WHERE stream_id = \?$/.test(String(sql).trim())) { unlisted = true; await db.run('UPDATE managed_streams SET unlisted = true WHERE id = ?', [slotId]); }
            return await realGet(sql, params);
        };
        try { assert.deepStrictEqual(await desk.collectBatches(4), { topics: 0, episodes: 0, calls: 0 }); } finally { db.get = realGet; }
        assert.ok(unlisted, 'the slot went unlisted mid-apply');
        assert.strictEqual(await episode(ul), undefined, 'an answer for a stream gone unlisted mid-apply is not written');
        assert.strictEqual(await picture(ul), undefined, 'nor pictured');
        assert.strictEqual(linesFor(ul).length, 0, 'nor announced');
    } finally {
        delete process.env.RUNDOWN_EPISODE_BATCH;
        network.close();
        ai.close();
    }
    console.log('rundown-episode-batch: off by default; queued with its run id kept; nothing shows and nothing is asked again while it waits; the answer brings the episode, picture and one announcement together, metered once; one fallback on expiry; late answers not announced; deletes, hides, opt-outs and unlisting cancel kept work; no send after a take is taken down: passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });

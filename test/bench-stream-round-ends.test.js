'use strict';
// A Bench round on stream ends when it cannot open a vote (server/bench-stream/service.js): Bench finishing it with
// fewer than two good entries, or no finish within PENDING_LIMIT_MS, fails the poll, and the streamer can start the
// next round. A late answer from Bench does not bring a failed poll back.
const assert = require('assert');
const db = require('../server/db/database');
const benchClient = require('../server/bench-stream/bench-client');
const delivery = require('../server/chat/chat-delivery');

let seq = 0;
let answer = null;
let asked = 0;
benchClient.client = () => ({
    tasks: { create: async () => ({ task: { id: `btk_end_${++seq}` } }) },
    rounds: {
        create: async () => ({ round: { id: `brd_end_${seq}` } }),
        get: async (id) => { asked++; if (answer instanceof Error) throw answer; return { round: typeof answer === 'function' ? await answer(id) : answer }; },
    },
    judgements: { cast: async () => ({ judgement: { id: 'bju_end' } }) },
});
const lines = [];
delivery.message = async (body) => { lines.push(body.message); return 1; };
const poll = require('../server/bench-stream/service');

const good = (id) => ({ id, payload: { reply: id }, error: null });
const bad = (id) => ({ id, payload: null, error: { code: 'model.failed' } });

(async () => {
    await db.initDb();
    await db.run(`INSERT INTO users (id, username, display_name, email, password_hash, role, created_at) OVERRIDING SYSTEM VALUE
        VALUES (41, 'bench_ends', 'Bench Ends', 'bench_ends@test', 'x', 'streamer', '2025-01-01 00:00:00')`);
    await db.run("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (41, 'network', '41', 'usr_01J9BBBBBBBBBBBBBBBBBBBBBB')");
    const channel = await db.ensureChannel(41);
    const created = await db.createStream({ user_id: 41, channel_id: channel.id, title: 'Bench ends', protocol: 'rtmp' });
    await db.run('UPDATE streams SET is_live = 1 WHERE id = ?', [Number(created.lastInsertRowid)]);
    const latest = async () => db.get('SELECT * FROM live_bench_polls WHERE streamer_id = 41 ORDER BY id DESC LIMIT 1');
    const begin = () => poll.start(41, { kind: 'chat.reply', prompt: 'Say hi', durationSeconds: 30 });

    // 1. Bench finishes the round with one errored entry: the poll fails and the next round starts.
    await begin();
    answer = { status: 'finished', entries: [good('bte_a'), bad('bte_b')] };
    await poll.advance(await latest());
    assert.strictEqual((await latest()).status, 'failed', 'a finished round with one good entry fails the poll');
    assert.ok(!lines.some((l) => /vote is open/.test(l)), 'no vote opens without two entries');
    await begin();
    assert.strictEqual((await latest()).status, 'pending', 'the next round starts');

    // 2. Finished with no good entry at all.
    answer = { status: 'finished', entries: [bad('bte_c'), bad('bte_d')] };
    await poll.advance(await latest());
    assert.strictEqual((await latest()).status, 'failed');

    // 3. Bench is still running: the poll waits, and a new round is still refused while it is young.
    await begin();
    answer = { status: 'running', entries: [] };
    await poll.advance(await latest());
    assert.strictEqual((await latest()).status, 'pending', 'a round Bench is still working on keeps waiting');
    await assert.rejects(begin, /Finish the current Bench round first/);

    // 4. The clock moves past the limit while Bench keeps failing to answer: the poll fails without asking Bench.
    answer = Object.assign(new Error('Bench is down'), { status: 503 });
    let row = await latest();
    await db.run("UPDATE live_bench_polls SET created_at = now() - (? * interval '1 millisecond') WHERE id = ?", [poll.PENDING_LIMIT_MS + 1000, row.id]);
    const stale = await latest();
    asked = 0;
    await Promise.all([poll.advance(stale), poll.advance(stale)]);
    assert.strictEqual((await latest()).status, 'failed', 'a round past the limit fails, even while Bench errors');
    assert.strictEqual(asked, 0, 'Bench is not asked about a round past the limit');

    // 5. A late "finished" for that round does not reopen it (a job that read it while it was still young).
    answer = { status: 'finished', entries: [good('bte_e'), good('bte_f')] };
    await poll.advance({ ...stale, created_at: new Date() });
    assert.strictEqual((await latest()).status, 'failed', 'a late answer leaves the failed poll failed');
    assert.ok(!lines.some((l) => /vote is open/.test(l)));

    // 6. Starting a round ends one past the limit at once, without waiting for the job.
    await begin();
    row = await latest();
    await db.run("UPDATE live_bench_polls SET created_at = now() - (? * interval '1 millisecond') WHERE id = ?", [poll.PENDING_LIMIT_MS + 1000, row.id]);
    await begin();
    assert.strictEqual((await db.get('SELECT status FROM live_bench_polls WHERE id = ?', [row.id])).status, 'failed');
    assert.strictEqual((await latest()).status, 'pending', 'the new round replaces the one past the limit');

    // 7. The read from Bench is held until the round is past the limit, then answers with two good entries:
    // the deadline is checked again before the vote opens, so the poll fails and no vote line goes out.
    row = await latest();
    answer = async () => {
        await db.run("UPDATE live_bench_polls SET created_at = now() - (? * interval '1 millisecond') WHERE id = ?", [poll.PENDING_LIMIT_MS + 1000, row.id]);
        return { status: 'finished', entries: [good('bte_x'), good('bte_y')] };
    };
    await poll.advance(row);
    assert.strictEqual((await db.get('SELECT status FROM live_bench_polls WHERE id = ?', [row.id])).status, 'failed', 'a read held past the limit does not open the vote');
    assert.ok(!lines.some((l) => /vote is open/.test(l)), 'no vote line for a round past the limit');
    await begin();
    assert.strictEqual((await latest()).status, 'pending', 'the streamer can start the next round');

    // 8. The stream ends while the read from Bench is held, then Bench answers with two good entries: the stream being
    // live is checked again before the vote opens, so the poll fails, no vote line goes out and no judgement of no
    // votes is cast later.
    row = await latest();
    const streamId = row.stream_id;
    answer = async () => {
        await db.run('UPDATE streams SET is_live = 0, ended_at = now() WHERE id = ?', [streamId]);
        return { status: 'finished', entries: [good('bte_s1'), good('bte_s2')] };
    };
    await poll.advance(row);
    assert.strictEqual((await db.get('SELECT status FROM live_bench_polls WHERE id = ?', [row.id])).status, 'failed', 'a stream that ended during the read opens no vote');
    assert.ok(!lines.some((l) => /vote is open/.test(l)), 'no vote line for a stream that ended');
    await db.run('UPDATE streams SET is_live = 1, ended_at = NULL WHERE id = ?', [streamId]);
    await begin();
    assert.strictEqual((await latest()).status, 'pending', 'live again, the streamer can start the next round');

    // 9. Two good entries still open the vote.
    answer = { status: 'finished', entries: [good('bte_g'), good('bte_h')] };
    await poll.advance(await latest());
    assert.strictEqual((await latest()).status, 'open');
    assert.ok(lines.some((l) => /vote is open/.test(l)));
    console.log('✅ Bench stream round ends: fewer than two good entries or the time limit fail the poll, and the next round can start');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });

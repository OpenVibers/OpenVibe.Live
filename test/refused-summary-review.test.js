'use strict';
// Refused transcript summaries stay in moderator review (plan new 174): when OpenVibe.AI's model refuses to summarise a
// recording (hard floor, policy.floor_refused), media.analyze falls back to an overview that quotes the transcript.
// Live never publishes that one: it holds the overview on the recording's AI state row (migration 0088), bound to the
// analysis generation that owns the row, and queues the recording for the moderators (transcript_flags, reason
// 'summary'). The transcript is stored and retried on its own. An ordinary summary and a valid extractive fallback are
// published as before.
//
// Cases (named as the review names them):
//   classify-terminal-partial      the summary step's verdict is read before the completeness check: a whole typed
//                                  refusal and a blank refused overview are reviews; a refusal in speech-to-text alone
//                                  is not the summary's.
//   recover-queue                  a confirmed refusal leaves the sweeps (no starvation of older items), a failed queue
//                                  write is repaired from the hold, a failed hold publishes nothing and retries, and a
//                                  missing transcript is still retried, without a second review.
//   review-generation-both-orders  a stale result holds nothing; a clip replaced in place gets a review of its own even
//                                  under the same line, while a replay of the same content adds no row.
//   guard-held-clip                a held clip overview is not published but is still judged (explicit.js): an AI-made
//                                  clip whose refused text is sex acts goes private, as it did when that text was stored.
const assert = require('assert');
const db = require('../server/db/database');
const media = require('../server/media-client');
const principal = require('../server/net/network-principal');
const remote = require('../server/ai/ai-media-analyze');
const flags = require('../server/admin/transcript-flags');

process.env.LIVE_MEDIA_ANALYSIS = 'ai';
process.env.OV_AI_INTERNAL_URL = 'http://127.0.0.1:4700';

const V = 84100;   // VOD ids V+n, clip ids C+n: nothing else in the shared test database uses them
const C = 84200;
const LONG = Array.from({ length: 40 }, (_, i) => `Part ${i + 1}: the streamer walks through the build and answers chat.`).join(' ');
const SPEECH = { available: true, language: 'en', text: 'Welcome everyone.', segments: [{ start: 1, end: 2, text: 'Welcome everyone.' }] };
const REFUSED_GAP = 'The local model did not answer (policy.floor_refused).';
const NO_LOCAL_GAP = 'No local model is configured (AI_LOCAL_LLM_URL), so a model did not write this overview.';
const STT_REFUSED_GAP = 'Speech-to-text failed for 0:00–10:00 (policy.floor_refused).';

let respond = null;   // (analysis request body) → the run AI answers with
let onAnalyze = null; // runs while AI "works" on an analysis request
const succeeded = (output) => ({ id: 'run_1', status: 'succeeded', synthetic: false, output });
const analysis = (overview, gaps = [], transcript = SPEECH) => ({
    overview, gaps, transcript,
    streams: { video: true, audio: true }, highlights: [], scenes: [], signals: {}, duration_seconds: 30, analyzed_seconds: 30, speech_ratio: 0.1,
});

const summaryRows = (kind, id) => db.all("SELECT * FROM transcript_flags WHERE reason = 'summary' AND kind = ? AND item_id = ? ORDER BY id", [kind, String(id)]);
const vodState = (id) => db.getVodAiState(id);
const queued = async (kind, ids) => (await db.getMediaNeedingAiAnalysis(kind, 500)).map((r) => Number(r.id)).filter((id) => ids.includes(id));

const cases = [];
const test = (name, fn) => cases.push({ name, fn });

test('classify-terminal-partial', async () => {
    // The verdict alone.
    const failed = (rule) => ({ id: 'run_x', status: 'failed', error: { code: 'policy.floor_refused', rule } });
    assert.strictEqual(remote.refusedSummary(null, failed('minors')), 'minors', 'the whole run refused (typed)');
    assert.strictEqual(remote.refusedSummary(analysis({ text: '', source: 'extractive', floor: { rule: 'non_consensual' } })), 'non_consensual', 'a blank overview naming its line');
    assert.strictEqual(remote.refusedSummary(analysis({ text: 'Highlights: "…"', source: 'extractive' }, [REFUSED_GAP])), 'floor', "the summary step's own gap");
    assert.strictEqual(remote.refusedSummary(analysis({ text: 'x', source: 'extractive' }, [REFUSED_GAP, 'The paid provider did not answer (policy.floor_refused).'])), 'floor');
    assert.strictEqual(remote.refusedSummary(analysis({ text: 'x', source: 'paid' }, [REFUSED_GAP])), null, 'a model wrote it after all');
    assert.strictEqual(remote.refusedSummary(analysis({ text: LONG, source: 'local_model' })), null, 'a long ordinary summary');
    assert.strictEqual(remote.refusedSummary(analysis({ text: 'x', source: 'extractive' }, [NO_LOCAL_GAP])), null, 'a valid fallback');
    assert.strictEqual(remote.refusedSummary(analysis({ text: 'x', source: 'extractive' }, [STT_REFUSED_GAP, NO_LOCAL_GAP])), null, 'speech-to-text refused a window: not the summary');
    assert.strictEqual(remote.refusedSummary(analysis({ text: 'x', source: 'extractive' }, ['Speech-to-text did not run (policy.floor_refused): no transcript.', NO_LOCAL_GAP])), null);
    assert.strictEqual(remote.refusedSummary(analysis({ text: 'x', source: 'extractive' }, ['The picture was not looked at: 3 frame(s) got no description (policy.floor_refused).', NO_LOCAL_GAP])), null);
    assert.strictEqual(remote.refusedSummary(null, { status: 'failed', error: { code: 'media.unreadable' } }), null, 'an ordinary failure is no verdict');

    // A blank refused overview with a whole transcript: a review, the transcript lands, the item is done.
    await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (?)', [V + 1]);
    respond = () => succeeded(analysis({ text: '', source: 'extractive', floor: { rule: 'minors' } }));
    await remote.analyze('vod', { id: V + 1, user_id: 7, status: 'ready' });
    let state = await vodState(V + 1);
    assert.ok(!state.ai_overview && !state.ai_overview_short, 'nothing published');
    assert.deepStrictEqual(JSON.parse(state.ai_transcript_json), SPEECH.segments, 'the transcript still lands');
    assert.strictEqual(state.transcript_status, 'done', 'not retried as an incomplete run');
    assert.deepStrictEqual((await summaryRows('vod', V + 1)).map((r) => r.rule), ['minors']);

    // The whole run refused: a review, and speech-to-text is retried on its own schedule.
    await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (?)', [V + 2]);
    respond = () => ({ id: 'run_2', status: 'failed', error: { code: 'policy.floor_refused', rule: 'minors', detail: 'refused' } });
    await remote.analyze('vod', { id: V + 2, user_id: 7, status: 'ready' });
    state = await vodState(V + 2);
    assert.ok(!state.ai_overview, 'nothing published');
    assert.strictEqual(state.ai_overview_review_rule, 'minors', 'held');
    assert.strictEqual((await summaryRows('vod', V + 2)).length, 1, 'queued for the moderators');
    assert.strictEqual(state.transcript_status, 'retry', 'speech is retried');
    assert.ok(state.transcript_next_at, 'on a backoff, not every tick');

    // Speech-to-text refused one window, the summary step was not refused: the fallback is valid and published, no
    // summary review, and the missing speech is retried.
    await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (?)', [V + 3]);
    respond = () => succeeded(analysis({ text: 'A cooking stream: 30 seconds, speech 10%.', source: 'extractive' }, [STT_REFUSED_GAP, NO_LOCAL_GAP]));
    await remote.analyze('vod', { id: V + 3, user_id: 7, status: 'ready' });
    state = await vodState(V + 3);
    assert.strictEqual(state.ai_overview, 'A cooking stream: 30 seconds, speech 10%.', 'the valid fallback is published');
    assert.ok(!state.ai_overview_review);
    assert.strictEqual((await summaryRows('vod', V + 3)).length, 0, 'no summary review for a speech-to-text refusal');
    assert.strictEqual(state.transcript_status, 'retry', 'the partial transcript is retried');

    // An ordinary long summary is published and flags nothing.
    await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (?)', [V + 4]);
    respond = () => succeeded(analysis({ text: LONG.slice(0, 600), source: 'local_model' }));
    await remote.analyze('vod', { id: V + 4, user_id: 7, status: 'ready' });
    state = await vodState(V + 4);
    assert.strictEqual(state.ai_overview, LONG.slice(0, 600));
    assert.strictEqual((await summaryRows('vod', V + 4)).length, 0);
});

test('recover-queue', async () => {
    // An older VOD waits behind a newer one whose summary was refused.
    await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (?)', [V + 10]);
    await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (?)', [V + 11]);
    respond = () => succeeded(analysis({ text: 'Highlights: 0:01–0:02 (speech): "the refused words".', source: 'extractive' }, [REFUSED_GAP]));
    await remote.analyze('vod', { id: V + 11, user_id: 7, status: 'ready' });
    let state = await vodState(V + 11);
    assert.ok(!state.ai_overview, 'the fallback that quotes the transcript is not published');
    assert.strictEqual(state.transcript_status, 'done');
    assert.ok(state.ai_overview_review, 'the review is held on the row');
    assert.deepStrictEqual(await queued('vod', [V + 10, V + 11]), [V + 10], 'the held VOD leaves the sweep: the older one is next');
    assert.ok(!(await db.getVodsNeedingOverview(500)).some((r) => Number(r.id) === V + 11), 'and the local overview sweep');
    const queue = await flags.list({ status: 'open', limit: 200 });
    const row = queue.flags.find((f) => f.item_id === String(V + 11));
    assert.deepStrictEqual({ kind: row.kind, reason: row.reason, rule: row.rule, start_sec: row.start_sec, url: row.url, channel: row.channel && row.channel.id, current: row.current },
        { kind: 'vod', reason: 'summary', rule: 'floor', start_sec: null, url: `/vod/${V + 11}`, channel: 7, current: true });
    assert.ok(!JSON.stringify(queue).includes('refused words'), 'never the words');

    // The queue write fails: the hold is durable, nothing is published, the sweep leaves it, and the next backfill
    // tick writes the queue row from the hold.
    await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (?)', [V + 12]);
    const run0 = db.run;
    db.run = async (sql, params) => { if (/INSERT INTO transcript_flags/.test(sql)) throw new Error('queue down'); return run0(sql, params); };
    try { await remote.analyze('vod', { id: V + 12, user_id: 7, status: 'ready' }); } finally { db.run = run0; }
    state = await vodState(V + 12);
    assert.ok(!state.ai_overview, 'nothing published');
    assert.ok(state.ai_overview_review, 'the hold survived the failed queue write');
    assert.strictEqual((await summaryRows('vod', V + 12)).length, 0);
    assert.deepStrictEqual(await queued('vod', [V + 12]), [], 'no rerun every tick');
    assert.ok(await flags.repairSummaryReviews(50) >= 1);
    const repaired = await summaryRows('vod', V + 12);
    assert.deepStrictEqual(repaired.map((r) => [r.rule, Number(r.user_id), r.status]), [['floor', 7, 'open']], 'queued from the hold');
    await flags.repairSummaryReviews(50);
    assert.strictEqual((await summaryRows('vod', V + 12)).length, 1, 'repaired once');

    // The hold itself cannot be written: nothing is published and the analysis is retried later.
    await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (?)', [V + 13]);
    const hold0 = db.holdOverviewReview;
    db.holdOverviewReview = async () => { throw new Error('database down'); };
    try { await remote.analyze('vod', { id: V + 13, user_id: 7, status: 'ready' }); } finally { db.holdOverviewReview = hold0; }
    state = await vodState(V + 13);
    assert.ok(!state.ai_overview, 'nothing published without a hold');
    assert.strictEqual(state.transcript_status, 'retry');
    assert.ok(state.transcript_next_at, 'on a backoff');

    // Refused summary and a partial transcript: speech-to-text is retried on its own, the review is not repeated.
    await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (?)', [V + 14]);
    respond = () => succeeded(analysis({ text: 'Highlights: "…"', source: 'extractive' }, [STT_REFUSED_GAP, REFUSED_GAP]));
    await remote.analyze('vod', { id: V + 14, user_id: 7, status: 'ready' });
    state = await vodState(V + 14);
    assert.ok(state.ai_overview_review && !state.ai_transcript_json);
    assert.strictEqual(state.transcript_status, 'retry');
    await db.run("UPDATE vod_ai_state SET transcript_next_at = '2000-01-01 00:00:00' WHERE vod_id = ?", [V + 14]);
    assert.deepStrictEqual(await queued('vod', [V + 14]), [V + 14], 'back in the sweep for its speech once due');
    respond = () => succeeded(analysis({ text: 'Highlights: "…"', source: 'extractive' }, [REFUSED_GAP]));
    await remote.analyze('vod', { id: V + 14, user_id: 7, status: 'ready' });
    state = await vodState(V + 14);
    assert.deepStrictEqual(JSON.parse(state.ai_transcript_json), SPEECH.segments, 'the speech retry landed');
    assert.ok(!state.ai_overview);
    assert.strictEqual(state.transcript_status, 'done');
    assert.strictEqual((await summaryRows('vod', V + 14)).length, 1, 'one review for the same content');
    assert.deepStrictEqual(await queued('vod', [V + 14]), []);
});

test('review-generation-both-orders', async () => {
    // The old result first (staff even cleared it), then a replacement refused under the same line: a review
    // of its own, open, and the only current one. A replay of that content adds nothing.
    respond = () => succeeded(analysis({ text: 'Highlights: "…"', source: 'extractive', floor: { rule: 'minors' } }));
    await db.setClipAiWindow(C + 3, '0.0-10.0');
    await remote.analyze('clip', { id: C + 3, user_id: 7, status: 'ready' });
    let rows = await summaryRows('clip', C + 3);
    assert.strictEqual(rows.length, 1);
    await flags.review(rows[0].id, 'cleared', null);
    assert.strictEqual(await db.setClipAiWindow(C + 3, '2.0-8.0'), true, 'trimmed in place');
    assert.ok(!(await db.getClipAiState(C + 3)).ai_overview_review, 'the trim clears the old hold');
    await remote.analyze('clip', { id: C + 3, user_id: 7, status: 'ready' });
    rows = await summaryRows('clip', C + 3);
    assert.deepStrictEqual(rows.map((r) => [r.rule, r.status]), [['minors', 'cleared'], ['minors', 'open']], 'the replacement is reviewed again');
    const listed = (await flags.list({ status: 'all', limit: 200 })).flags.filter((f) => f.item_id === String(C + 3));
    assert.deepStrictEqual(listed.map((f) => [f.status, f.current]).sort(), [['cleared', false], ['open', true]], 'the current revision is marked');
    await remote.analyze('clip', { id: C + 3, user_id: 7, status: 'ready' });
    assert.strictEqual((await summaryRows('clip', C + 3)).length, 2, 'a replay adds no row');
    const clip = await db.getClipAiState(C + 3);
    assert.ok(!clip.ai_overview, 'nothing published');
    assert.deepStrictEqual(JSON.parse(clip.ai_transcript_json), SPEECH.segments);

    // The replacement first, the old result after it. A clip trimmed while its analysis ran stores nothing of
    // it; the replacement's refusal is the one held.
    await db.setClipAiWindow(C + 2, '0.0-10.0');
    respond = () => succeeded(analysis({ text: 'Highlights: "…"', source: 'extractive', floor: { rule: 'minors' } }));
    onAnalyze = async () => { onAnalyze = null; await db.setClipAiWindow(C + 2, '0.0-5.0'); };
    await remote.analyze('clip', { id: C + 2, user_id: 7, status: 'ready' });
    assert.ok(!(await db.getClipAiState(C + 2)).ai_overview_review, 'the stale result held nothing');
    assert.strictEqual((await summaryRows('clip', C + 2)).length, 0);
    await remote.analyze('clip', { id: C + 2, user_id: 7, status: 'ready' });
    rows = await summaryRows('clip', C + 2);
    assert.strictEqual(rows.length, 1, "the replacement's review");
    assert.strictEqual((await db.getClipAiState(C + 2)).ai_overview_review, rows[0].source.split('#')[1], 'bound to the current hold');

    // A stale result holds nothing: the attempt (and a VOD's frozen token) must still own the row.
    await db.run('INSERT INTO clip_ai_state (clip_id, transcript_attempts) VALUES (?, 3)', [C + 1]);
    assert.strictEqual(await flags.holdSummary({ kind: 'clip', id: C + 1, userId: 7, rule: 'minors', attempt: 2 }), null);
    await db.run("INSERT INTO vod_ai_state (vod_id, transcript_attempts, ai_generation_attempt, ai_generation_token) VALUES (?, 1, 1, 'tok-new')", [V + 20]);
    assert.strictEqual(await flags.holdSummary({ kind: 'vod', id: V + 20, userId: 7, rule: 'minors', attempt: 1, token: 'tok-old' }), null);
    assert.ok(!(await db.getClipAiState(C + 1)).ai_overview_review && !(await vodState(V + 20)).ai_overview_review);
    assert.strictEqual((await summaryRows('clip', C + 1)).length + (await summaryRows('vod', V + 20)).length, 0);

    // A speech window at second 0 keeps its own row beside the summary's.
    await flags.record({ rule: 'minors', src: `https://openvibe.media/clip/${C + 3}`, startSec: 0, ref: { kind: 'clip', id: String(C + 3), userId: 7 } });
    const all = (await flags.list({ status: 'all', limit: 200 })).flags.filter((f) => f.item_id === String(C + 3)).map((f) => `${f.reason}@${f.start_sec}`).sort();
    assert.deepStrictEqual(all, ['speech@0', 'summary@null', 'summary@null']);

    // A file that is no VOD or clip is still queued (the older local path).
    assert.ok(await flags.holdSummary({ kind: undefined, id: null, rule: 'minors', src: 'https://openvibe.media/files/x.mp4?signature=x' }));
    const file = (await flags.list({ status: 'open', limit: 200 })).flags.find((f) => f.path === '/files/x.mp4');
    assert.deepStrictEqual({ reason: file.reason, rule: file.rule, kind: file.kind, url: file.url }, { reason: 'summary', rule: 'minors', kind: 'media', url: null });
});

test('guard-held-clip', async () => {
    const updates = [];
    const update0 = media.updateClip;
    media.updateClip = async (id, patch) => { updates.push([Number(id), patch.visibility]); return { id }; };
    try {
        // An AI-made public clip whose summary the floor refused: the fallback says it is porn. Not published, still hidden.
        await db.setClipAiWindow(C + 30, '0.0-10.0');
        respond = () => succeeded(analysis({ text: 'What it shows: pornographic footage. Highlights: "…"', source: 'extractive' }, [REFUSED_GAP]));
        await remote.analyze('clip', { id: C + 30, user_id: 7, status: 'ready', auto_generated: true, visibility: 'public' });
        let st = await db.getClipAiState(C + 30);
        assert.ok(st.ai_overview_review && !st.ai_overview, 'held, not published');
        assert.deepStrictEqual(updates, [[C + 30, 'private']], 'the AI-made clip goes private all the same');

        // Already held, and a later run's overview is not refused: still held, still judged.
        updates.length = 0;
        respond = () => succeeded(analysis({ text: 'A sexually explicit scene in a bedroom.', source: 'local_model' }));
        await remote.analyze('clip', { id: C + 30, user_id: 7, status: 'ready', auto_generated: true, visibility: 'public' });
        st = await db.getClipAiState(C + 30);
        assert.ok(!st.ai_overview, 'still held');
        assert.deepStrictEqual(updates, [[C + 30, 'private']], 'judged while held');

        // A held overview that reads fine changes nothing.
        updates.length = 0;
        await db.setClipAiWindow(C + 31, '0.0-10.0');
        respond = () => succeeded(analysis({ text: 'A cooking stream. Highlights: "…"', source: 'extractive' }, [REFUSED_GAP]));
        await remote.analyze('clip', { id: C + 31, user_id: 7, status: 'ready', auto_generated: true, visibility: 'public' });
        assert.deepStrictEqual(updates, []);
    } finally { media.updateClip = update0; }
});

test('whole-refusal-verified-vod', async () => {
    // A VOD whose generation froze a byte proof (so the run asks AI to verify a hash) and whose whole run AI refused:
    // there is no output, and that is the refusal's path, not a crash counted as an analysis failure.
    const hex = 'a'.repeat(64);
    const proof = { revision: hex, content: hex, objectId: 'med_x', hash: hex, userId: 7, url: `https://openvibe.media/o/med_x`, language: 'en' };
    await db.run("INSERT INTO vod_ai_state (vod_id, transcript_attempts, ai_generation_attempt, ai_generation_token, ai_generation_proof_json) VALUES (?, 0, 0, 'tok-v', ?)", [V + 40, JSON.stringify(proof)]);
    let asked = null;
    respond = (body) => { asked = body; return { id: 'run_v', status: 'failed', error: { code: 'policy.floor_refused', rule: 'minors', detail: 'refused' } }; };
    const before = remote.stats().failures;
    const out = await remote.analyze('vod', { id: V + 40, user_id: 7, status: 'ready' });
    assert.strictEqual(asked && asked.input && asked.input.media_sha256, hex, 'the run was asked to verify the bytes');
    const st = await vodState(V + 40);
    assert.strictEqual(st.ai_overview_review_rule, 'minors', 'held');
    assert.ok(!st.ai_overview, 'nothing published');
    assert.strictEqual(st.transcript_status, 'retry');
    assert.ok(!/Cannot read/.test(String(st.transcript_error || '')), `no crash: ${st.transcript_error}`);
    assert.strictEqual(remote.stats().failures, before, 'not counted as a failed analysis');
    assert.deepStrictEqual(out, { refused: 'minors' });
});

(async () => {
    await db.initDb();
    const originalFetch = global.fetch;
    global.fetch = async (url, opts) => {
        const body = opts && opts.body ? JSON.parse(opts.body) : null;
        let out = { ok: true };
        let status = 201;
        if (!(body && Array.isArray(body.segments)) && !(body && Array.isArray(body.events))) {
            if (onAnalyze) await onAnalyze();
            out = { run: respond(body) };
        }
        return new Response(JSON.stringify(out), { status, headers: { 'Content-Type': 'application/json' } });
    };
    principal.serviceHeaders = async () => ({ Authorization: 'Bearer test-service-token' });
    media.signedMediaUrl = async (kind, id) => ({ url: `https://openvibe.media/${kind}/${id}?signature=test` });
    media.getVod = async (id) => ({ id, status: 'ready', user_id: 7, duration_seconds: 30 });
    media.getClip = async (id) => ({ id, status: 'ready', user_id: 7, duration_seconds: 10 });
    media.getObjectV2 = async () => ({ id: 'med_resolved000000000000808' });
    let failed = 0;
    try {
        for (const c of cases) {
            try { await c.fn(); console.log(`ok   ${c.name}`); } catch (e) { failed++; console.error(`FAIL ${c.name}:`, e); }
        }
    } finally {
        global.fetch = originalFetch;
        // Leave nothing behind for a test that shares this database.
        await db.run('DELETE FROM vod_ai_state WHERE vod_id BETWEEN ? AND ?', [V, V + 99]).catch(() => {});
        await db.run('DELETE FROM clip_ai_state WHERE clip_id BETWEEN ? AND ?', [C, C + 99]).catch(() => {});
        await db.run("DELETE FROM transcript_flags WHERE (kind = 'vod' AND item_id LIKE '841%') OR (kind = 'clip' AND item_id LIKE '842%') OR path = '/files/x.mp4'").catch(() => {});
    }
    if (failed) { console.error(`refused summary review: ${failed} case(s) failed`); process.exit(1); }
    console.log('refused summary review: held from the public page, queued for moderators, ordinary summaries untouched');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });

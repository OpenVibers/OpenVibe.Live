'use strict';
// Refused summaries on the older local path (plan new 174; LIVE_MEDIA_ANALYSIS=local, the default): live.media.overview
// refused by OpenVibe.AI's hard floor holds the recording for the moderators, exactly as media.analyze's refusal does.
//
// Cases:
//   legacy-hold-failure   the hold cannot be written: the recording is not marked done with nothing to say (which took it
//                         out of every sweep with no hold and no queue row, so the refusal was lost); the error reaches
//                         the caller and the next pass holds and queues it.
//   held-not-published    a recording whose summary is held gets no AI overview from any path: a later local pass (a
//                         redelivered vod.ready / clip.ready) whose model did answer publishes nothing over the hold,
//                         and neither does media.analyze when the hold was set while it waited. The transcript lands.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const db = require('../server/db/database');
const principal = require('../server/net/network-principal');
const llm = require('../server/ai/llm');
const transcribe = require('../server/ai/transcribe');
const ai = require('../server/ai/ai-analysis');
const remote = require('../server/ai/ai-media-analyze');
const media = require('../server/media-client');

process.env.LIVE_MEDIA_ANALYSIS = 'local';
process.env.OV_AI_INTERNAL_URL = 'http://127.0.0.1:4700';

const V = 84500;   // VOD ids V+n, clip ids C+n: nothing else in the shared test database uses them
const C = 84600;
const SEGMENTS = [{ start: 0, end: 1, text: 'Welcome everyone.' }];

let respond = null;   // (request body) → the run AI answers with
let onAnalyze = null; // runs while AI "works" on a media.analyze request
const refused = () => ({ id: 'run_r', status: 'failed', error: { code: 'policy.floor_refused', rule: 'minors', detail: 'refused' } });
const answered = (overview) => ({ id: 'run_o', status: 'succeeded', synthetic: false, output: { overview } });
const summaryRows = (kind, id) => db.all("SELECT * FROM transcript_flags WHERE reason = 'summary' AND kind = ? AND item_id = ? ORDER BY id", [kind, String(id)]);

const cases = [];
const test = (name, fn) => cases.push({ name, fn });
let wav = null;

test('legacy-hold-failure', async () => {
    // A VOD: the model refuses its summary while the database cannot take the hold.
    await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (?)', [V + 1]);
    const vod = { id: V + 1, user_id: 7, file_path: wav, audio_only: true };
    respond = refused;
    const hold0 = db.holdOverviewReview;
    db.holdOverviewReview = async () => { throw new Error('database down'); };
    let thrown = null;
    try { await ai.generateVodOverview(vod); } catch (e) { thrown = e; } finally { db.holdOverviewReview = hold0; }
    let st = await db.getVodAiState(V + 1);
    assert.ok(!String(st.ai_overview || '').trim(), 'nothing published');
    assert.ok(!st.ai_overview_short, `not marked done with nothing to say (short ${JSON.stringify(st.ai_overview_short)})`);
    assert.ok((await db.getVodsNeedingOverview(500)).some((r) => Number(r.id) === V + 1), 'still in the overview sweep');
    assert.ok(thrown && /database down/.test(thrown.message), 'the failed hold reaches the caller');
    // The next pass, with the database back: held and queued once, still nothing published.
    await ai.generateVodOverview(vod);
    st = await db.getVodAiState(V + 1);
    assert.strictEqual(st.ai_overview_review_rule, 'minors', 'held');
    assert.ok(!String(st.ai_overview || '').trim());
    assert.deepStrictEqual((await summaryRows('vod', V + 1)).map((r) => r.rule), ['minors'], 'queued for the moderators');
    assert.ok(!(await db.getVodsNeedingOverview(500)).some((r) => Number(r.id) === V + 1), 'and settled');

    // A clip, the same.
    await db.run('INSERT INTO clip_ai_state (clip_id) VALUES (?)', [C + 1]);
    const clip = { id: C + 1, user_id: 7, file_path: wav, audio_only: true };
    db.holdOverviewReview = async () => { throw new Error('database down'); };
    thrown = null;
    try { await ai.generateClipOverview(clip); } catch (e) { thrown = e; } finally { db.holdOverviewReview = hold0; }
    let cs = await db.getClipAiState(C + 1);
    assert.ok(!cs.ai_overview_short, 'the clip is not marked done either');
    assert.ok((await db.getClipsNeedingOverview(500)).some((r) => Number(r.id) === C + 1), 'still in the clip sweep');
    assert.ok(thrown, 'the failed hold reaches the caller');
    await ai.generateClipOverview(clip);
    cs = await db.getClipAiState(C + 1);
    assert.strictEqual(cs.ai_overview_review_rule, 'minors');
    assert.strictEqual((await summaryRows('clip', C + 1)).length, 1);
});

test('held-not-published', async () => {
    // Local path, VOD: held earlier; a redelivered vod.ready runs it again and this time a model answers.
    await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (?)', [V + 2]);
    respond = refused;
    await ai.generateVodOverview({ id: V + 2, user_id: 7, file_path: wav, audio_only: true });
    assert.ok((await db.getVodAiState(V + 2)).ai_overview_review, 'held');
    respond = () => answered('A summary written for the held recording.');
    await ai.generateVodOverview({ id: V + 2, user_id: 7, file_path: wav, audio_only: true });
    let st = await db.getVodAiState(V + 2);
    assert.ok(!String(st.ai_overview || '').trim() && !String(st.ai_overview_short || '').trim(), `nothing published over the hold: ${JSON.stringify(st.ai_overview)}`);
    assert.deepStrictEqual(JSON.parse(st.ai_transcript_json), SEGMENTS, 'the transcript still lands');
    assert.strictEqual((await summaryRows('vod', V + 2)).length, 1, 'one review');

    // Local path, clip: the same, and the transcript the overview pass heard is still stored.
    await db.run('INSERT INTO clip_ai_state (clip_id) VALUES (?)', [C + 2]);
    respond = refused;
    await ai.generateClipOverview({ id: C + 2, user_id: 7, file_path: wav, audio_only: true });
    assert.ok((await db.getClipAiState(C + 2)).ai_overview_review, 'held');
    await db.run('UPDATE clip_ai_state SET ai_transcript_json = NULL WHERE clip_id = ?', [C + 2]);
    respond = () => answered('A summary written for the held clip.');
    await ai.generateClipOverview({ id: C + 2, user_id: 7, file_path: wav, audio_only: true });
    const cs = await db.getClipAiState(C + 2);
    assert.ok(!String(cs.ai_overview || '').trim() && !String(cs.ai_overview_short || '').trim(), `nothing published over the clip's hold: ${JSON.stringify(cs.ai_overview)}`);
    assert.deepStrictEqual(JSON.parse(cs.ai_transcript_json), SEGMENTS, "the clip's transcript still lands");

    // media.analyze, changed while it waited: the run started on an unheld VOD, and a hold landed before its answer.
    process.env.LIVE_MEDIA_ANALYSIS = 'ai';
    try {
        await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (?)', [V + 3]);
        onAnalyze = () => db.holdOverviewReview('vod', V + 3, { review: 'r-while-waiting', rule: 'minors', userId: 7 });
        respond = () => ({ id: 'run_m', status: 'succeeded', synthetic: false, output: {
            overview: { text: 'An overview of a recording held while the run waited.', source: 'local_model' }, gaps: [],
            transcript: { available: true, language: 'en', text: 'Welcome everyone.', segments: SEGMENTS },
            streams: { video: true, audio: true }, highlights: [], scenes: [], signals: {}, duration_seconds: 1, analyzed_seconds: 1, speech_ratio: 1 } });
        await remote.analyze('vod', { id: V + 3, user_id: 7, status: 'ready' });
        st = await db.getVodAiState(V + 3);
        assert.ok(!String(st.ai_overview || '').trim(), `nothing published over a hold set while it waited: ${JSON.stringify(st.ai_overview)}`);
        assert.deepStrictEqual(JSON.parse(st.ai_transcript_json), SEGMENTS, 'the transcript still lands');
    } finally {
        onAnalyze = null;
        process.env.LIVE_MEDIA_ANALYSIS = 'local';
    }

    // An unheld recording is published as before.
    await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (?)', [V + 4]);
    respond = () => answered('An ordinary summary.');
    await ai.generateVodOverview({ id: V + 4, user_id: 7, file_path: wav, audio_only: true });
    assert.strictEqual((await db.getVodAiState(V + 4)).ai_overview, 'An ordinary summary.');
});

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-refused-legacy-'));
    wav = path.join(dir, 'tone.wav');
    try {
        execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-ac', '1', '-ar', '16000', wav], { stdio: 'ignore' });
    } catch {
        console.log('refused summary (local path): skipped (no ffmpeg)');
        process.exit(0);
    }
    await db.initDb();
    llm.isEnabled = async () => true;
    llm.withinBudget = async () => true;
    transcribe.available = () => true;
    transcribe.speechLanguage = async () => 'en';
    transcribe.transcribeMediaDetailed = async () => ({ text: 'Welcome everyone.', segments: SEGMENTS, ok: true });
    principal.serviceHeaders = async () => ({ Authorization: 'Bearer test-service-token' });
    media.signedMediaUrl = async (kind, id) => ({ url: `https://openvibe.media/${kind}/${id}?signature=test` });
    // Public recordings: the local overview pass asks Media first and waits while it cannot say (frame-visibility.js, #1894).
    media.getVod = async (id) => ({ id, status: 'ready', user_id: 7, duration_seconds: 1, visibility: 'public' });
    media.getClip = async (id) => ({ id, status: 'ready', user_id: 7, duration_seconds: 1, visibility: 'public' });
    media.getObjectV2 = async () => ({ id: 'med_resolved000000000000809' });
    const originalFetch = global.fetch;
    global.fetch = async (url, opts) => {
        const body = opts && opts.body ? JSON.parse(opts.body) : null;
        let out = { ok: true };
        if (body && body.workflow) {
            if (body.workflow === 'media.analyze' && onAnalyze) await onAnalyze();
            out = { run: respond(body) };
        }
        return new Response(JSON.stringify(out), { status: 201, headers: { 'Content-Type': 'application/json' } });
    };
    let failed = 0;
    try {
        for (const c of cases) {
            try { await c.fn(); console.log(`ok   ${c.name}`); } catch (e) { failed++; console.error(`FAIL ${c.name}:`, e); }
        }
    } finally {
        global.fetch = originalFetch;
        fs.rmSync(dir, { recursive: true, force: true });
        await db.run('DELETE FROM vod_ai_state WHERE vod_id BETWEEN ? AND ?', [V, V + 99]).catch(() => {});
        await db.run('DELETE FROM clip_ai_state WHERE clip_id BETWEEN ? AND ?', [C, C + 99]).catch(() => {});
        await db.run("DELETE FROM transcript_flags WHERE (kind = 'vod' AND item_id LIKE '845%') OR (kind = 'clip' AND item_id LIKE '846%')").catch(() => {});
    }
    if (failed) { console.error(`refused summary (local path): ${failed} case(s) failed`); process.exit(1); }
    console.log('refused summary (local path): a failed hold is retried, and nothing is published over a hold');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });

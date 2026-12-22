'use strict';
// Refused transcript summaries stay in moderator review (plan new 174): when OpenVibe.AI's model refuses to summarise a
// recording (hard floor, policy.floor_refused), media.analyze falls back to an overview that quotes the transcript.
// Live never publishes that one: it keeps the recording in the moderators' queue (transcript_flags, reason 'summary')
// and still stores the transcript. An ordinary long summary is published as before and flags nothing.
const assert = require('assert');
const db = require('../server/db/database');
const media = require('../server/media-client');
const principal = require('../server/net/network-principal');
const remote = require('../server/ai/ai-media-analyze');
const flags = require('../server/admin/transcript-flags');

process.env.LIVE_MEDIA_ANALYSIS = 'ai';
process.env.OV_AI_INTERNAL_URL = 'http://127.0.0.1:4700';

const LONG = Array.from({ length: 40 }, (_, i) => `Part ${i + 1}: the streamer walks through the build and answers chat.`).join(' ');
let output = null;
const run = (body) => {
    // Track registrations (captions, descriptions) answer as stored; analysis answers with the current output.
    if (body && Array.isArray(body.segments)) return { status: 201, body: { ok: true } };
    return { status: 201, body: { run: { id: 'run_1', status: 'succeeded', synthetic: false, output } } };
};
const analysis = (overview, gaps = []) => ({
    overview, gaps,
    transcript: { available: true, language: 'en', text: 'Welcome everyone.', segments: [{ start: 1, end: 2, text: 'Welcome everyone.' }] },
    streams: { video: true, audio: true }, highlights: [], scenes: [], signals: {}, duration_seconds: 30, analyzed_seconds: 30, speech_ratio: 0.1,
});
const REFUSED_GAP = 'The local model did not answer (policy.floor_refused).';

(async () => {
    await db.initDb();
    const originalFetch = global.fetch;
    global.fetch = async (url, opts) => {
        const r = run(opts && opts.body ? JSON.parse(opts.body) : null);
        return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'Content-Type': 'application/json' } });
    };
    principal.serviceHeaders = async () => ({ Authorization: 'Bearer test-service-token' });
    media.signedMediaUrl = async (kind, id) => ({ url: `https://openvibe.media/${kind}/${id}?signature=test` });
    media.getVod = async (id) => ({ id, status: 'ready', user_id: 7, duration_seconds: 30 });
    media.getObjectV2 = async () => ({ id: 'med_resolved000000000000808' });
    try {
        // Which outcomes count as a refused summary.
        assert.strictEqual(remote.refusedSummary(analysis({ text: 'Highlights: "…"', source: 'extractive' }, [REFUSED_GAP])), 'floor');
        assert.strictEqual(remote.refusedSummary(analysis({ text: 'x', source: 'extractive', floor: { rule: 'minors' } })), 'minors');
        assert.strictEqual(remote.refusedSummary(analysis({ text: 'x', source: 'paid' }, [REFUSED_GAP])), null, 'a model wrote it after all');
        assert.strictEqual(remote.refusedSummary(analysis({ text: LONG, source: 'local_model' })), null, 'a long ordinary summary');
        assert.strictEqual(remote.refusedSummary(analysis({ text: 'x', source: 'extractive' }, ['No local model is configured (AI_LOCAL_LLM_URL), so a model did not write this overview.'])), null);

        // A refused summary: no public overview, the transcript lands, the recording waits in the moderators' queue.
        await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (811)');
        output = analysis({ text: 'Highlights: 0:01–0:02 (speech): "the refused words".', source: 'extractive' }, [REFUSED_GAP]);
        assert.ok(await remote.analyze('vod', { id: 811, user_id: 7, status: 'ready' }), 'the analysis finished');
        let state = await db.getVodAiState(811);
        assert.ok(!state.ai_overview, 'the fallback that quotes the transcript is not published');
        assert.ok(!state.ai_overview_short);
        assert.deepStrictEqual(JSON.parse(state.ai_transcript_json), [{ start: 1, end: 2, text: 'Welcome everyone.' }], 'the transcript still lands');
        assert.strictEqual(state.transcript_status, 'done', 'no retry loop on the same refusal');
        let queue = await flags.list({ status: 'open' });
        const summary = queue.flags.find((f) => f.item_id === '811');
        assert.ok(summary, 'the refusal is in the queue');
        assert.deepStrictEqual({ kind: summary.kind, reason: summary.reason, rule: summary.rule, start_sec: summary.start_sec, url: summary.url, channel: summary.channel && summary.channel.id },
            { kind: 'vod', reason: 'summary', rule: 'floor', start_sec: null, url: '/vod/811', channel: 7 });
        assert.ok(!JSON.stringify(queue).includes('refused words'), 'never the words');

        // The same refusal again is the same row; a speech window at second 0 is a row of its own.
        await remote.analyze('vod', { id: 811, user_id: 7, status: 'ready' });
        await flags.record({ rule: 'floor', src: 'https://openvibe.media/vod/811', startSec: 0, ref: { kind: 'vod', id: '811', userId: 7 } });
        queue = await flags.list({ status: 'all' });
        const rows = queue.flags.filter((f) => f.item_id === '811').map((f) => `${f.reason}@${f.start_sec}`).sort();
        assert.deepStrictEqual(rows, ['speech@0', 'summary@null']);

        // An ordinary long summary is published and flags nothing.
        await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (812)');
        output = analysis({ text: LONG.slice(0, 600), source: 'local_model' });
        await remote.analyze('vod', { id: 812, user_id: 7, status: 'ready' });
        state = await db.getVodAiState(812);
        assert.strictEqual(state.ai_overview, LONG.slice(0, 600));
        assert.ok(!(await flags.list({ status: 'all' })).flags.some((f) => f.item_id === '812'), 'no flag for an ordinary summary');

        // The older local path records a refusal the same way (ai-service onRefused → recordSummary).
        assert.ok(await flags.recordSummary({ rule: 'minors', src: 'https://openvibe.media/clip/913?signature=x', ref: { kind: 'clip', id: '913', userId: 7 } }));
        const clip = (await flags.list({ status: 'open' })).flags.find((f) => f.item_id === '913');
        assert.deepStrictEqual({ reason: clip.reason, rule: clip.rule, url: clip.url, path: clip.path }, { reason: 'summary', rule: 'minors', url: '/clip/913', path: null });
        console.log('refused summary review: held from the public page, queued for moderators, ordinary summaries untouched');
    } finally {
        global.fetch = originalFetch;
        // Leave nothing behind for a test that shares this database.
        await db.run('DELETE FROM vod_ai_state WHERE vod_id IN (811, 812)').catch(() => {});
        await db.run("DELETE FROM transcript_flags WHERE item_id IN ('811', '812', '913')").catch(() => {});
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });

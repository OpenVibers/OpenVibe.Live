'use strict';
/**
 * Clip generation capture (#692 clip gating): Live's clip analysis captures the
 * verified clip snapshot BEFORE the run (clip id + exact window + verified clip
 * object, bound to the source's verified revision -- the same proof the clip
 * detail issues) and the captions registration sends source_revision only when
 * a fresh read still matches that exact proof. A replaced clip object (same
 * window), a re-trim, a replaced source, an unverified object, or a missing
 * proof all publish unstamped; the generation itself always lands. The proof
 * rides the persisted publish retry and fails closed there too.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/clip-generation-capture.test.js
 */
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
process.env.LIVE_MEDIA_ANALYSIS = 'ai';
process.env.LIVE_MEDIA_ANALYSIS_WAIT_MS = '0';   // a held fake run rejoins at once instead of polling
console.warn = () => {};

const REV = (c) => c.repeat(64);
const crypto = require('crypto');
const HASH_V1 = crypto.createHash('sha256').update('clip-bytes-v1').digest('hex');

// Backing Media state per case: clip -> vod -> stream, all stubbed below.
const cases = new Map();
function makeCase(n, opts = {}) {
    const c = {
        clipId: 401 + n, vodId: 301 + n, streamId: 910 + n,
        hash: HASH_V1, bytes: 'clip-bytes-v1', objectVerified: true, duringRun: null, refuseTranslateOnce: false,
        ...opts,
    };
    c.clip = { id: c.clipId, app_id: 'live', user_id: 3, channel_user_id: 3, stream_id: null, vod_id: c.vodId, title: 'Capture clip', visibility: 'public', is_public: 1, status: 'ready', start_time: 3, end_time: 15, duration_seconds: 12, created_at: '2026-10-26T11:00:00.000Z' };
    c.vod = { id: c.vodId, app_id: 'live', user_id: 3, stream_id: c.streamId, title: 'Capture source', visibility: 'public', is_public: 1, status: 'ready', duration_seconds: 60, content_revision: REV('b'), created_at: '2026-10-26T11:00:00.000Z' };
    c.objId = 'med_' + String(c.clipId).padStart(26, '0');
    cases.set(c.clipId, c);
    return c;
}
const byClip = (id) => cases.get(Number(id));
const byVod = (id) => [...cases.values()].find((c) => c.vodId === Number(id));

const translateBodies = [];
const runUrls = [];
const runInputs = [];
const runKeys = [];
const signedObjectCalls = [];
let refuseNextTranslate = false;
function answer(body) {
    if (body && Array.isArray(body.segments)) {
        translateBodies.push(body);
        if (refuseNextTranslate) { refuseNextTranslate = false; return { status: 503, body: { code: 'track.store_failed', detail: 'store down' } }; }
        return { status: 201, body: { run: { id: `trk_${translateBodies.length}`, status: 'succeeded' } } };
    }
    if (body && body.workflow === 'media.analyze') {
        runUrls.push(body.input && body.input.media_url);
        runInputs.push(body.input || {});
        runKeys.push(body.idempotency_key);
        const targetId = Number(body.target && body.target.id);
        const c = byClip(targetId);
        if (c && c.holdRun) return { status: 202, body: { run: { id: `run_${targetId}`, status: 'running' } } };
        if (c && c.verifyError && body.input && body.input.media_sha256) return { status: 201, body: { run: { id: `run_${targetId}`, status: 'failed', error: { code: c.verifyError, detail: 'verification refused' } } } };
        if (c && c.holdFallbackOnce && !body.input?.media_sha256) {
            c.holdFallbackOnce = false;
            return { status: 202, body: { run: { id: `run_${targetId}_stream`, status: 'running' } } };
        }
        if (c && c.duringRun) { const fn = c.duringRun; c.duringRun = null; fn(c); }
        const ingestedHash = crypto.createHash('sha256').update(Buffer.from((c && c.bytes) || 'clip-bytes-v1')).digest('hex');
        if (c && c.flipBackAfterRun) c.bytes = 'clip-bytes-v1';
        return { status: 201, body: { run: {
            id: `run_${targetId}`, status: 'succeeded', synthetic: false,
            output: {
                overview: { text: 'A creator explains the project. Then the stream ends.', source: 'local_model' },
                transcript: { available: true, language: 'en', text: 'Welcome everyone.', segments: [{ start: 1.25, end: 2.8, text: 'Welcome' }, { start: 2.9, end: 4.1, text: 'everyone.' }] },
                streams: { video: true, audio: true }, highlights: [], scenes: [], signals: {}, gaps: [], duration_seconds: 30, analyzed_seconds: 30, speech_ratio: 0.1, media_sha256: body.input?.media_sha256 || c?.unexpectedFallbackHash ? ingestedHash : null,
            },
        } } };
    }
    return { status: 201, body: { run: { id: 'run_generic', status: 'succeeded' } } };
}
const aiServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
        const result = answer(raw ? JSON.parse(raw) : {});
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = result.status;
        res.end(JSON.stringify(result.body));
    });
});

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    await raw.prepare(`INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?)`).run(3, 'alice', 'alice', 'a'.repeat(32));

    const all = [makeCase(0), makeCase(1, { objectVerified: false }), makeCase(2), makeCase(3), makeCase(4), makeCase(5), makeCase(6), makeCase(7), makeCase(8), makeCase(9), makeCase(10), makeCase(11), makeCase(12), makeCase(13), makeCase(14), makeCase(15), makeCase(16)];
    for (const c of all) {
        await db.run("INSERT INTO streams (id, user_id, title, started_at, ended_at) OVERRIDING SYSTEM VALUE VALUES (?, 3, 'capture stream', '2026-10-26 11:00:00', '2026-10-26 11:01:00')", [c.streamId]);
        await db.run('INSERT INTO clip_ai_state (clip_id) VALUES (?)', [c.clipId]);
    }

    const media = require('../server/media-client');
    const principal = require('../server/net/network-principal');
    const notFound = (what) => new media.MediaApiError(`${what} not found`, 404, { error: `${what} not found` });
    media.signedMediaUrl = async (kind, id) => ({ url: `https://openvibe.media/${kind}/${id}?signature=test` });
    media.signedObjectUrl = async (objectId) => { signedObjectCalls.push(objectId); return { url: `https://openvibe.media/o/${objectId}?signature=test` }; };
    media.objectBytes = async (objectId) => { const c = [...cases.values()].find((x) => x.objId === objectId); return Buffer.from((c && c.bytes) || 'clip-bytes-v1'); };
    media.getClip = async (id) => { const c = byClip(id); if (!c) throw notFound('Clip'); return { ...c.clip }; };
    media.getVod = async (id) => { const c = byVod(id); if (!c) throw notFound('VOD'); return { ...c.vod }; };
    media.getObjectV2 = async (ref) => {
        const m = /:clip:(\d+)$/.exec(String(ref));
        const c = m && byClip(m[1]);
        if (!c) throw notFound('Object');
        return { id: c.objId, content_hash: c.hash, lifecycle_status: 'ready', metadata: c.objMeta || {}, readiness: { bytes_verified: true, hash_verified: c.objectVerified } };
    };
    media.listClips = async () => ({ clips: [] });
    media.viewCounts = async () => ({});
    principal.serviceHeaders = async () => ({ Authorization: 'Bearer [REDACTED]' });

    // Title generation is a separate delayed background job; keep it off this
    // test's fixture servers and database so it cannot race their teardown.
    require('../server/ai/clip-title').soon = () => {};

    const commentsPath = require.resolve('../server/media-proxy/comments');
    require.cache[commentsPath] = { id: commentsPath, filename: commentsPath, loaded: true, exports: { commentCount: async () => 0 } };

    await new Promise((resolve, reject) => { aiServer.once('error', reject); aiServer.listen(0, '127.0.0.1', resolve); });
    process.env.OV_AI_INTERNAL_URL = `http://127.0.0.1:${aiServer.address().port}`;

    const express = require('express');
    const app = express();
    app.use('/api/clips', require('../server/media-proxy/clips'));
    const webServer = http.createServer(app).listen(0);
    await new Promise((r) => (webServer.listening ? r() : webServer.once('listening', r)));
    const detailStamp = async (clipId) => new Promise((resolve, reject) => {
        http.get({ port: webServer.address().port, path: `/api/clips/${clipId}?fresh=1`, headers: { 'cf-connecting-ip': '203.0.113.9', 'x-forwarded-for': '203.0.113.9' } }, (res) => {
            let body = '';
            res.on('data', (chunk) => { body += chunk; });
            res.on('end', () => resolve(JSON.parse(body || '{}').clip?.source_revision || null));
        }).on('error', reject);
    });

    const remote = require('../server/ai/ai-media-analyze');
    const bodiesFor = (c) => translateBodies.filter((b) => b.object_id === c.objId);
    const analyzeCase = async (c) => {
        const before = bodiesFor(c).length;
        const out = await remote.analyze('clip', { ...c.clip });
        assert.ok(out, `case clip ${c.clipId}: analysis ran`);
        const st = await db.getClipAiState(c.clipId);
        assert.strictEqual(st.transcript_status, 'done', `case clip ${c.clipId}: transcript landed regardless of stamp`);
        const bodies = bodiesFor(c).slice(before);
        assert.strictEqual(bodies.length, 1, `case clip ${c.clipId}: one captions registration`);
        return bodies[0];
    };

    try {
        // 1. Happy: the registration carries exactly the stamp the detail issues.
        const happy = await analyzeCase(all[0]);
        const stamp0 = await detailStamp(all[0].clipId);
        assert.match(happy.source_revision || '', /^[0-9a-f]{64}$/, 'happy: registration stamped');
        assert.strictEqual(happy.source_revision, stamp0, 'happy: capture stamp equals the detail-issued stamp');
        assert.ok(signedObjectCalls.includes(all[0].objId), 'happy: byte source is the object-bound signed URL');
        assert.ok(String(runUrls[0]).includes(`/o/${all[0].objId}`), 'happy: the run reads the version-bound object URL, not the mutable clip id');
        assert.strictEqual(runInputs[0].media_sha256, HASH_V1, 'happy: the captured content hash goes to ingest verification');

        // 2. Unverified clip object: no proof, unstamped, generation still lands.
        const unverified = await analyzeCase(all[1]);
        assert.ok(!('source_revision' in unverified), 'unverified object: unstamped');

        // 3. Same-window clip-object replacement during the run: unstamped.
        all[2].duringRun = (c) => { c.hash = REV('e'); };
        const replaced = await analyzeCase(all[2]);
        assert.ok(!('source_revision' in replaced), 'same-window object replacement: unstamped');

        // 4. Source replacement during the run: unstamped.
        all[3].duringRun = (c) => { c.vod.content_revision = REV('c'); };
        const sourceSwapped = await analyzeCase(all[3]);
        assert.ok(!('source_revision' in sourceSwapped), 'source replacement: unstamped');

        // 5. Re-trim during the run: unstamped.
        all[4].duringRun = (c) => { c.clip.start_time = 8; c.clip.end_time = 20; };
        const retrimmed = await analyzeCase(all[4]);
        assert.ok(!('source_revision' in retrimmed), 're-trim during run: unstamped');

        // 6. Publish retry carries the proof: refused once, then re-presented unchanged -> stamped.
        refuseNextTranslate = true;
        const firstTry = await analyzeCase(all[5]);
        assert.strictEqual(firstTry.source_revision, await detailStamp(all[5].clipId), 'retry case: first attempt already bound to the proof');
        let st5 = await db.getClipAiState(all[5].clipId);
        assert.ok(st5.caption_publish_next_at, 'retry case: refusal scheduled a retry');
        await db.run("UPDATE clip_ai_state SET caption_publish_next_at = '2000-01-01 00:00:00' WHERE clip_id = ?", [all[5].clipId]);
        const before6 = bodiesFor(all[5]).length;
        assert.strictEqual(await remote.publishDueRetries('clip'), 1, 'retry case: one due retry ran');
        const retried = bodiesFor(all[5]).slice(before6);
        assert.strictEqual(retried.length, 1);
        assert.strictEqual(retried[0].source_revision, firstTry.source_revision, 'retry case: unchanged proof re-stamps on retry');

        // 7. Publish retry after the object changed underneath: unstamped, never re-stamped fresh.
        refuseNextTranslate = true;
        await analyzeCase(all[6]);
        all[6].hash = REV('e');
        await db.run("UPDATE clip_ai_state SET caption_publish_next_at = '2000-01-01 00:00:00' WHERE clip_id = ?", [all[6].clipId]);
        const before7 = bodiesFor(all[6]).length;
        await remote.publishDueRetries('clip');
        const retried7 = bodiesFor(all[6]).slice(before7);
        assert.strictEqual(retried7.length, 1);
        assert.ok(!('source_revision' in retried7[0]), 'changed object on retry: unstamped');

        // 8. Replacement while the run is QUEUED: the proof froze at first
        // submission, so the rejoined (old) transcript never stamps as the new clip.
        all[7].holdRun = true;
        const queued = await remote.analyze('clip', { ...all[7].clip });
        assert.strictEqual(queued, null, 'queued case: rejoin later, nothing returned yet');
        assert.strictEqual(bodiesFor(all[7]).length, 0, 'queued case: no registration while running');
        all[7].hash = REV('e');
        all[7].holdRun = false;
        // Simulate a restart: a fresh module instance has lost the in-memory
        // freeze, so only the persisted proof can protect the old transcript.
        delete require.cache[require.resolve('../server/ai/ai-media-analyze')];
        const remoteAfterRestart = require('../server/ai/ai-media-analyze');
        const before8 = bodiesFor(all[7]).length;
        const out8 = await remoteAfterRestart.analyze('clip', { ...all[7].clip });
        assert.ok(out8, 'queued case: rejoined run completes');
        const bodies8 = bodiesFor(all[7]).slice(before8);
        assert.strictEqual(bodies8.length, 1, 'queued case: one registration');
        assert.ok(!('source_revision' in bodies8[0]), 'queued case: persisted frozen proof, replacement never stamps the old transcript');

        // 9. Interleaved retry of the same generation: a second analyze after the
        // clip changed reuses the frozen proof (never recaptures), so it unstamps.
        refuseNextTranslate = true;
        const first9 = await analyzeCase(all[8]);
        assert.strictEqual(first9.source_revision, await detailStamp(all[8].clipId), 'interleave case: first generation stamped');
        const st9 = await db.getClipAiState(all[8].clipId);
        assert.ok(st9.caption_publish_next_at, 'interleave case: refusal owed a retry');
        all[8].hash = REV('e');
        const second9 = await analyzeCase(all[8]);
        assert.ok(!('source_revision' in second9), 'interleave case: frozen generation proof does not follow the replacement');

        // 10. Destination mismatch: registration resolves a different object than
        // the proven one (item carries a wrong object_id) -> stamp withheld.
        const wrongId = 'med_' + '9'.repeat(26);
        const before10 = translateBodies.filter((b) => b.object_id === wrongId).length;
        const out10 = await remote.analyze('clip', { ...all[9].clip, object_id: wrongId });
        assert.ok(out10, 'destination case: analysis ran');
        const bodies10 = translateBodies.filter((b) => b.object_id === wrongId).slice(before10);
        assert.strictEqual(bodies10.length, 1, 'destination case: registration went to the resolved destination');
        assert.ok(bodies10[0].object_id === wrongId && !('source_revision' in bodies10[0]), 'destination case: mismatched destination withholds the stamp');

        // 12. Persisted proof of a DIFFERENT generation than the stored
        // transcript (the attempt counter moved): the retry registers unstamped.
        const c12 = all[6];
        await db.run("UPDATE clip_ai_state SET caption_publish_next_at = '2000-01-01 00:00:00', ai_transcript_generation = 99 WHERE clip_id = ?", [c12.clipId]);
        const before12 = bodiesFor(c12).length;
        await remote.publishDueRetries('clip');
        const bodies12 = bodiesFor(c12).slice(before12);
        assert.strictEqual(bodies12.length, 1, 'generation case: retry still registers');
        assert.ok(!('source_revision' in bodies12[0]), 'generation case: proof attempt != transcript generation publishes unstamped');

        // 13. Proof write failure BEFORE submission: no run is submitted under
        // the unpersisted identity; the next attempt mints a fresh one and stamps.
        const origSetProof = db.setClipGenerationProof;
        let failProofOnce = true;
        db.setClipGenerationProof = async (...a) => { if (failProofOnce) { failOnceReset(); throw new Error('proof write failed'); } return origSetProof(...a); };
        function failOnceReset() { failProofOnce = false; }
        const runsBefore13 = runUrls.length;
        const out13a = await remote.analyze('clip', { ...all[10].clip });
        db.setClipGenerationProof = origSetProof;
        assert.strictEqual(out13a, null, 'persist case: proof write failure aborts the analysis');
        assert.strictEqual(runUrls.length, runsBefore13, 'persist case: no run submitted under an unpersisted identity');
        const body13 = await analyzeCase(all[10]);
        assert.match(body13.source_revision || '', /^[0-9a-f]{64}$/, 'persist case: fresh attempt identity captures and stamps');

        // 14. An unrelated transcript replacement clears generation provenance.
        await db.setClipTranscript(all[6].clipId, 'replaced elsewhere', [{ start: 0, end: 1, text: 'x' }]);
        const st14 = await db.getClipAiState(all[6].clipId);
        assert.strictEqual(st14.ai_transcript_generation, null, 'clear case: unrelated replacement clears transcript generation');
        assert.strictEqual(st14.ai_proof_attempt, null, 'clear case: unrelated replacement clears the generation proof');

        // 15. signedObjectUrl against faithful Media download shapes: a public
        // object's mutable legacy /c/:id answer is replaced with the object
        // address; a private object's signed /o/:id URL passes through.
        const seenFormats = [];
        const fakeMediaServer = http.createServer((req, res) => {
            const u = new URL(req.url, 'http://x');
            seenFormats.push(u.searchParams.get('format'));
            const m = /^\/api\/v2\/[^/]+\/objects\/(med_[^/]+)\/download$/.exec(u.pathname);
            res.setHeader('Content-Type', 'application/json');
            if (m && m[1].includes('priv')) res.end(JSON.stringify({ url: 'http://public.test/o/med_priv_000000000000000001?exp=1&sig=abc', expires_at: '2026-01-01T00:00:00.000Z', public: false }));
            else if (m) res.end(JSON.stringify({ url: 'http://public.test/c/401', expires_at: null, public: true }));
            else { res.statusCode = 404; res.end('{}'); }
        });
        await new Promise((r) => fakeMediaServer.listen(0, '127.0.0.1', r));
        const mediaPath = require.resolve('../server/media-client');
        const originalMediaModule = require.cache[mediaPath];
        const prevMediaUrl = process.env.MEDIA_URL, prevPublicUrl = process.env.MEDIA_PUBLIC_URL;
        try {
            process.env.MEDIA_URL = `http://127.0.0.1:${fakeMediaServer.address().port}`;
            process.env.MEDIA_PUBLIC_URL = 'http://public.test';
            delete require.cache[mediaPath];
            const freshMedia = require('../server/media-client');
            const priv = await freshMedia.signedObjectUrl('med_priv_000000000000000001');
            assert.match(priv.url, /\/o\/med_priv_000000000000000001\?exp=1&sig=abc/, 'private shape: signed object URL passes through');
            const pub = await freshMedia.signedObjectUrl('med_pub_0000000000000000001');
            assert.strictEqual(pub.url, 'http://public.test/o/med_pub_0000000000000000001', 'public shape: mutable legacy URL replaced with the object address');
            assert.ok(seenFormats.length >= 2 && seenFormats.every((f) => f === 'json'), 'download always requested as JSON (no redirect)');
        } finally {
            if (prevMediaUrl === undefined) delete process.env.MEDIA_URL; else process.env.MEDIA_URL = prevMediaUrl;
            if (prevPublicUrl === undefined) delete process.env.MEDIA_PUBLIC_URL; else process.env.MEDIA_PUBLIC_URL = prevPublicUrl;
            delete require.cache[mediaPath];
            if (originalMediaModule) require.cache[mediaPath] = originalMediaModule;
            fakeMediaServer.close();
        }

        // 16. Timeline-served (virtual, non-materialized) clip object: its served
        // bytes are generated from the source timeline at fetch time and can
        // change under the same object id, so no immutable input exists -- the
        // generation lands unstamped however fresh every other read is.
        all[11].objMeta = { virtual: true };
        const virtualBody = await analyzeCase(all[11]);
        assert.ok(!('source_revision' in virtualBody), 'virtual case: timeline-served object never stamps');

        // 17a. An overview-only update (transcript unchanged) keeps the valid
        // retry proof: provenance clears only on actual transcript replacement.
        await db.setClipAiOverview(all[10].clipId, { overview: 'Overview only change' });
        const st17a = await db.getClipAiState(all[10].clipId);
        assert.ok(st17a.ai_transcript_generation != null && st17a.ai_proof_attempt != null, 'overview-only case: provenance survives when the transcript is unchanged');
        // 17b. Replacing the transcript words clears provenance in the same write.
        await db.setClipAiOverview(all[10].clipId, { overview: 'Replacement words', segments: [{ start: 0, end: 1, text: 'x' }] });
        const st17 = await db.getClipAiState(all[10].clipId);
        assert.strictEqual(st17.ai_transcript_generation, null, 'overview case: generation cleared with the words');
        assert.strictEqual(st17.ai_proof_attempt, null, 'overview case: proof cleared with the words');

        // 18. Ingest flip-back: the bytes AI ingested were v2 (a re-cut landed
        // before the fetch), restored to v1 before publication. Every
        // publication-time read shows v1 again, but the ingest hash says v2 --
        // the v2 words never carry the v1 stamp.
        all[12].duringRun = (c) => { c.bytes = 'clip-bytes-v2'; c.flipBackAfterRun = true; };
        const flipped = await analyzeCase(all[12]);
        assert.ok(!('source_revision' in flipped), 'ingest case: flip-back after ingest never stamps the wrong version words');

        // 19. Capacity: AI refuses the verification download (media.no_space).
        // Streaming still analyzes the clip, unstamped even if the response
        // unexpectedly includes a checksum. Neither durable retry may stamp it.
        const c19 = all[13];
        c19.verifyError = 'media.no_space';
        c19.unexpectedFallbackHash = true;
        refuseNextTranslate = true;
        const runsBefore19 = runUrls.length;
        const body19 = await analyzeCase(c19);
        assert.ok(!('source_revision' in body19), 'capacity case: streaming fallback publishes unstamped');
        assert.strictEqual(runUrls.length, runsBefore19 + 2, 'capacity case: verified attempt then streaming attempt');
        assert.ok(!runInputs[runInputs.length - 1].media_sha256, 'capacity case: the fallback run sends no ingest expectation');
        assert.strictEqual(runKeys[runsBefore19 + 1], runKeys[runsBefore19] + ':stream', 'capacity case: the fallback uses a distinct idempotency key');
        assert.strictEqual((await db.getClipAiState(c19.clipId)).ai_analyzed_sha256, null, 'capacity case: ignore unexpected fallback hash in durable state');
        await db.run("UPDATE clip_ai_state SET caption_publish_next_at = '2000-01-01 00:00:00' WHERE clip_id = ?", [c19.clipId]);
        assert.strictEqual(await remote.publishDueRetries('clip'), 1);
        assert.ok(!('source_revision' in bodiesFor(c19).at(-1)), 'capacity case: publish retry stays unstamped');

        // 20. A generic source.too_large can be an intentional bound rather than
        // a disk refusal. Never switch to streaming on that or on a mismatch.
        for (const [c, verifyError] of [[all[14], 'source.too_large'], [all[15], 'media.hash_mismatch']]) {
            c.verifyError = verifyError;
            const before = runKeys.length;
            assert.strictEqual(await remote.analyze('clip', { ...c.clip }), null, verifyError);
            assert.strictEqual(runKeys.length, before + 1, verifyError + ' must not trigger streaming');
            assert.strictEqual(bodiesFor(c).length, 0, verifyError + ' must not register a track');
        }

        // 21. A queued fallback is rejoined under the same stream key.
        const c21 = all[16];
        c21.verifyError = 'media.no_space';
        c21.holdFallbackOnce = true;
        const before21 = runKeys.length;
        assert.strictEqual(await remote.analyze('clip', { ...c21.clip }), null, 'queued fallback waits');
        assert.strictEqual(bodiesFor(c21).length, 0, 'queued fallback registers nothing');
        assert.ok(!('source_revision' in await analyzeCase(c21)), 'rejoined fallback stays unstamped');
        const [first, streamed] = runKeys.slice(before21);
        assert.deepStrictEqual(runKeys.slice(before21), [first, streamed, first, streamed], 'rejoin uses both original identities');
        assert.strictEqual(streamed, first + ':stream');

        console.log('clip-generation-capture: all cases pass');
    } finally {
        aiServer.close();
        webServer.close();
        // Close the Live preload lease too, not just the adopted query pool.
        if (globalThis.__ovLiveTestDbClose) await globalThis.__ovLiveTestDbClose();
        else await db.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });

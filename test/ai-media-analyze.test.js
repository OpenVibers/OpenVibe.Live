'use strict';
const assert = require('assert');
const { createHash } = require('node:crypto');
const http = require('http');
const db = require('../server/db/database');
const media = require('../server/media-client');
const principal = require('../server/net/network-principal');
const local = require('../server/ai/ai-analysis');
const remote = require('../server/ai/ai-media-analyze');
const backfill = require('../server/ai/backfill-job');
const { aiStoredCues, insideSegments } = require('./helpers/ai-sound-cues');

process.env.LIVE_MEDIA_ANALYSIS = 'ai';
let calls = [];
let refuse = false;
let refuseTranslate = false;
let stillRunning = false;
let heardNothing = false;   // the run hears no speech (in English)
function answer(body) {
    calls.push(body);
    if (refuse) return { status: 503, body: { code: 'media.no_space', detail: 'disk is full' } };
    if (refuseTranslate && body && Array.isArray(body.segments)) return { status: 503, body: { code: 'track.store_failed', detail: 'store down' } };
    if (stillRunning) return { status: 202, body: { run: { id: `run_${calls.length}`, status: 'running' } } };
    return { status: 201, body: { run: {
        id: `run_${calls.length}`, status: 'succeeded', synthetic: false,
        output: {
            overview: { text: 'A creator explains the project. Then the stream ends.', source: 'local_model' },
            transcript: heardNothing ? { available: true, language: 'en', text: '', segments: [] } : { available: true, language: 'en', text: 'Welcome everyone.', segments: [
                { start: 1.25, end: 2.8, text: 'Welcome' },
                { start: 2.9, end: 4.1, text: 'everyone.' },
            ] },
            streams: { video: true, audio: true },
            highlights: [{ start: 1, end: 5, score: 2, reasons: ['speech'], excerpt: 'Welcome everyone.' }],
            scenes: [], signals: {}, gaps: [], duration_seconds: 30, analyzed_seconds: 30, speech_ratio: 0.1,
        },
    } } };
}
const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
        const result = answer(raw ? JSON.parse(raw) : { poll: req.url });
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = result.status;
        res.end(JSON.stringify(result.body));
    });
});

(async () => {
    await db.initDb();
    const originalFetch = global.fetch;
    let listening = false;
    try {
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', resolve);
        });
        listening = true;
    } catch (e) {
        if (e.code !== 'EPERM') throw e;
        // Some sandboxes forbid listening sockets. Exercise the same fake AI
        // response through fetch while preserving the normal HTTP server path.
        global.fetch = async (url, opts) => {
            const result = answer(JSON.parse(opts.body));
            return new Response(JSON.stringify(result.body), { status: result.status, headers: { 'Content-Type': 'application/json' } });
        };
    }
    process.env.OV_AI_INTERNAL_URL = listening ? `http://127.0.0.1:${server.address().port}` : 'http://127.0.0.1:4700';
    principal.serviceHeaders = async () => ({ Authorization: 'Bearer test-service-token' });
    media.signedMediaUrl = async (kind, id) => ({ url: `https://openvibe.media/${kind}/${id}?signature=test` });
    media.getVod = async id => ({ id, status: 'ready', user_id: 7, duration_seconds: 30 });
    media.getClip = async id => ({ id, status: 'ready', user_id: 7, duration_seconds: 30 });
    const objectRefs = [];
    media.getObjectV2 = async (ref) => { objectRefs.push(ref); return { id: 'med_resolved000000000000808' }; };
    let localCalls = 0;
    local.transcriptionEnabled = async () => { localCalls++; return true; };
    local.generateVodTranscript = async () => { localCalls++; throw new Error('local VOD transcription started'); };
    local.generateClipTranscript = async () => { localCalls++; throw new Error('local clip transcription started'); };
    local.generateVodOverview = async () => { localCalls++; throw new Error('local VOD overview started'); };
    local.generateClipOverview = async () => { localCalls++; throw new Error('local clip overview started'); };
    local.isEnabled = async () => true;
    local.pasteAnalysisEnabled = async () => false;
    try {
        await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (801)');
        await db.run('INSERT INTO clip_ai_state (clip_id, clip_notified) VALUES (901, 1)');
        await backfill.tick();
        assert.deepStrictEqual(calls.map(c => c.workflow).filter(Boolean), ['media.analyze', 'media.analyze']);
        const backfillPubs = calls.filter(c => c && Array.isArray(c.segments));
        assert.strictEqual(backfillPubs.length, 2, 'both backfilled items publish their source track (Review 7 resolution)');
        assert.ok(backfillPubs.every(c => c.object_id === 'med_resolved000000000000808'), 'resolved authoritatively, though Media items carry no object_id');
        assert.deepStrictEqual(calls.filter(c => c.workflow === 'media.analyze').map(c => c.input.media_url), [
            'https://openvibe.media/vod/801?signature=test', 'https://openvibe.media/clip/901?signature=test',
        ]);
        assert.ok(calls.filter(c => c.workflow === 'media.analyze').every(c => c.input.allow_paid === false && c.input.language === 'en'));
        const vod = await db.getVodAiState(801);
        const clip = await db.getClipAiState(901);
        assert.strictEqual(clip.clip_notified, 1, 'unmapped clip state survives analysis');
        for (const state of [vod, clip]) {
            assert.strictEqual(state.ai_overview, 'A creator explains the project. Then the stream ends.');
            assert.ok(state.ai_overview_short);
            assert.deepStrictEqual(JSON.parse(state.ai_transcript_json), [
                { start: 1.25, end: 2.8, text: 'Welcome' }, { start: 2.9, end: 4.1, text: 'everyone.' },
            ]);
            assert.strictEqual(state.transcript_status, 'done');
        }
        assert.strictEqual(localCalls, 0);

        await db.run("INSERT INTO vod_ai_state (vod_id, ai_overview, ai_overview_short) VALUES (802, 'Existing', 'Existing')");
        refuse = true;
        const before = remote.stats().failures;
        await backfill.tick();
        const failed = await db.getVodAiState(802);
        assert.strictEqual(failed.ai_overview, 'Existing');
        assert.strictEqual(failed.ai_overview_short, 'Existing');
        assert.strictEqual(failed.ai_transcript_json, null);
        assert.strictEqual(failed.transcript_status, 'retry');
        assert.ok(failed.transcript_next_at);
        assert.strictEqual(remote.stats().failures, before + 1);
        const attempted = calls.length;
        await backfill.tick();
        assert.strictEqual(calls.length, attempted, 'backoff prevents an immediate retry');
        assert.strictEqual(localCalls, 0, 'AI failure never starts the local path');

        // An overview Live already has is kept: AI's fills only a missing one (the transcript still lands).
        refuse = false;
        await db.run("INSERT INTO vod_ai_state (vod_id, ai_overview, ai_overview_short) VALUES (803, 'A model overview', 'A model overview')");
        await backfill.tick();
        const kept = await db.getVodAiState(803);
        assert.strictEqual(kept.ai_overview, 'A model overview', 'never replaced by AI\'s');
        assert.ok(kept.ai_transcript_json && JSON.parse(kept.ai_transcript_json).length === 2, 'the transcript landed');
        assert.strictEqual(calls.filter(c => c.workflow === 'media.analyze').pop().idempotency_key, 'live.media.analyze:vod:803:0', 'one AI run per attempt');

        // A run still going when the poll budget ends is re-joined later by the same key, not counted as a failure.
        stillRunning = true;
        process.env.LIVE_MEDIA_ANALYSIS_WAIT_MS = '0';
        await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (804)');
        const failuresBefore = remote.stats().failures;
        const vod804 = { id: 804, status: 'ready', user_id: 7, duration_seconds: 30 };
        await remote.analyze('vod', vod804);
        const pending = await db.getVodAiState(804);
        assert.strictEqual(pending.transcript_status, 'retry');
        assert.strictEqual(Number(pending.transcript_attempts) || 0, 0, 'no attempt counted while AI is still working');
        assert.strictEqual(remote.stats().failures, failuresBefore, 'not a failure');
        stillRunning = false;
        await remote.analyze('vod', vod804);
        const runKeys804 = calls.filter(c => c.workflow === 'media.analyze').map(c => c.idempotency_key);
        assert.strictEqual(runKeys804[runKeys804.length - 1], runKeys804[runKeys804.length - 2], 'the same key re-joins the run');
        assert.strictEqual((await db.getVodAiState(804)).transcript_status, 'done');
        delete process.env.LIVE_MEDIA_ANALYSIS_WAIT_MS;

        // Source captions registration (M33): a stored transcript with an object id publishes
        // to AI's track store; a refused store never fails the analysis it rode along with.
        {
            await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (805)');
            const item805 = { id: 805, status: 'ready', user_id: 7, duration_seconds: 30, object_id: 'med_01M33TESTOBJECT000000001' };
            const before805 = calls.length;
            await remote.analyze('vod', item805);
            assert.strictEqual((await db.getVodAiState(805)).transcript_status, 'done', 'the analysis landed');
            const published = calls.slice(before805).filter((c) => c && c.object_id === item805.object_id);
            assert.strictEqual(published.length, 1, 'one source-track registration for the object');
            assert.strictEqual(published[0].lang, 'en');
            assert.strictEqual(published[0].source_lang, 'en');
            assert.deepStrictEqual(published[0].segments, [{ from: 1.25, to: 2.8, text: 'Welcome' }, { from: 2.9, to: 4.1, text: 'everyone.' }], 'segments map start/end to from/to');

            await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (806)');
            refuseTranslate = true;
            const item806 = { ...item805, id: 806, object_id: 'med_01M33TESTOBJECT000000002' };
            await remote.analyze('vod', item806);
            refuseTranslate = false;
            const state806 = await db.getVodAiState(806);
            assert.strictEqual(state806.transcript_status, 'done', 'a refused track store does not fail the analysis');
            assert.ok(JSON.parse(state806.ai_transcript_json).length === 2, 'the transcript itself still landed locally');

            const callsBeforeUnits = calls.length;
            assert.strictEqual(await remote.publishSourceCaptions('vod', { id: 807 }, [{ start: 0, end: 1, text: 'x' }], 'auto'), 'skip', 'an unnameable language registers nothing');
            assert.strictEqual(await remote.publishSourceCaptions('vod', { id: 807, object_id: 'med_x' }, [{ start: 0, end: 1, text: 'x'.repeat(200001) }], 'en'), 'skip', 'an over-cap transcript is skipped, not sent to fail');
            assert.strictEqual(calls.length, callsBeforeUnits, 'the skipped registrations made no AI call');

            // Real Media shape (Review 7): the item carries NO object_id (Media's vod view
            // never sends one); the publisher resolves it authoritatively by legacy ref.
            await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (808)');
            objectRefs.length = 0;
            const before808 = calls.length;
            await remote.analyze('vod', { id: 808, status: 'ready', user_id: 7, duration_seconds: 30 });
            assert.deepStrictEqual(objectRefs, ['legacy:live:vod:808'], 'an unstamped run resolves the registration object without probing byte proof');
            const pub808 = calls.slice(before808).filter((c) => c && c.object_id === 'med_resolved000000000000808');
            assert.strictEqual(pub808.length, 1, 'the resolved id is what registers');
            assert.strictEqual((await db.getVodAiState(808)).transcript_status, 'done');

            // Outcome classification (transient vs permanent) drives the persisted retry.
            const aiService = require('../server/ai/ai-service');
            const realPost = aiService.postAudioRoute;
            const unitSegs = [{ start: 0, end: 1, text: 'x' }];
            const unitItem = { id: 900, object_id: 'med_unit000000000000000009' };
            let sentBody = null;
            aiService.postAudioRoute = async (path, body) => { sentBody = body; return { status: 200, body: {} }; };
            assert.strictEqual(await remote.publishSourceCaptions('vod', { ...unitItem, source_revision: 'e'.repeat(64) }, unitSegs, 'en'), 'done');
            assert.ok(!('source_revision' in sentBody), 'no captured generation proof: a bare item stamp is never sent');
            sentBody = null;
            assert.strictEqual(await remote.publishSourceCaptions('vod', unitItem, unitSegs, 'en'), 'done');
            assert.ok(!('source_revision' in sentBody), 'no stamp on the snapshot: none sent (AI stores unstamped)');
            sentBody = null;
            assert.strictEqual(await remote.publishSourceCaptions('vod', { ...unitItem, source_revision: 'not-a-stamp' }, unitSegs, 'en'), 'done');
            assert.ok(!('source_revision' in sentBody), 'a malformed stamp is never sent');
            aiService.postAudioRoute = async () => ({ status: 503, body: {} });
            assert.strictEqual(await remote.publishSourceCaptions('vod', unitItem, unitSegs, 'en'), 'retry', 'a 503 is transient');
            aiService.postAudioRoute = async () => ({ status: 0, body: null });
            assert.strictEqual(await remote.publishSourceCaptions('vod', unitItem, unitSegs, 'en'), 'retry', 'unreachable is transient');
            aiService.postAudioRoute = async () => ({ status: 403, body: {} });
            assert.strictEqual(await remote.publishSourceCaptions('vod', unitItem, unitSegs, 'en'), 'skip', 'a 403 is permanent');
            aiService.postAudioRoute = realPost;

            // Only a proven single public file and the exact AI receipt are enough
            // to stamp a VOD. All legacy jobs still run and publish unstamped.
            {
                const { sourceRevisionOf } = require('../server/media-proxy/source-revision');
                const realGetVod = media.getVod, realObject = media.getObjectV2;
                const realStream = db.getStreamById, realRun = aiService.run;
                const start = '2026-12-01T01:00:00.000Z', end = '2026-12-01T01:00:30.000Z';
                let state = 'A', ready = true, joined = false, malformed = false, shiftClock = false;
                let receipt = null, queueNext = false, replaceWhileRunning = false, replaceOnRead = null;
                const savedVodFlag = process.env.LIVE_VOD_CAPTION_REVISION;
                delete process.env.LIVE_VOD_CAPTION_REVISION;
                const runs = [];
                const objectFor = () => ({
                    id: 'med_' + state.repeat(26), content_hash: state.toLowerCase().repeat(64), size_bytes: 42,
                    kind: 'vod', lifecycle_status: 'ready', visibility: 'public', readiness: { bytes_verified: ready, hash_verified: ready },
                });
                const raw = id => {
                    const obj = objectFor();
                    const content_revision = malformed ? 'malformed' : createHash('sha256').update(JSON.stringify({
                        v: 2, oid: obj.id, content_hash: obj.content_hash, size_bytes: obj.size_bytes,
                    })).digest('hex');
                    return { id, status: 'ready', visibility: 'public', user_id: 7, stream_id: 55, duration_seconds: 30, content_revision,
                        ...(joined ? { recording: { parts: [{ vod_id: id }, { vod_id: id + 1 }] } } : {}) };
                };
                const snapshot = id => {
                    const v = raw(id);
                    return { ...v, source_revision: sourceRevisionOf({ ...v, stream_started_at: start, stream_ended_at: end }, new Map()) };
                };
                const analyze = async (id, item = snapshot(id)) => {
                    const before = calls.length;
                    await remote.analyze('vod', item);
                    return calls.slice(before).filter(c => Array.isArray(c?.segments));
                };
                const due = async (id) => {
                    await db.run("UPDATE vod_ai_state SET caption_publish_next_at = '2000-01-01 00:00:00' WHERE vod_id = ?", [id]);
                    const before = calls.length;
                    assert.equal(await remote.publishDueRetries('vod'), 1);
                    return calls.slice(before).filter(c => Array.isArray(c?.segments));
                };
                media.getVod = async id => {
                    if (id === replaceOnRead) {
                        replaceOnRead = null;
                        await db.setVodTranscript(id, 'new local words', [{ start: 0, end: 1, text: 'new local words' }]);
                    }
                    return raw(id);
                };
                media.getObjectV2 = async () => objectFor();
                db.getStreamById = async id => Number(id) === 55
                    ? { started_at: shiftClock ? '2026-12-01T00:59:00.000Z' : start, ended_at: end } : realStream(id);
                aiService.run = async (workflow, input, opts) => {
                    runs.push({ input, key: opts.idempotencyKey });
                    if (queueNext) { queueNext = false; return { status: 'queued' }; }
                    const run = await realRun(workflow, input, opts);
                    if (receipt && run?.output) run.output.media_sha256 = receipt;
                    if (replaceWhileRunning) await db.bumpVodTranscriptAttempt(Number(opts.target.id));
                    return run;
                };
                try {
                    receipt = 'a'.repeat(64);
                    let tracks = await analyze(826);
                    assert.equal(tracks[0].source_revision, undefined, 'ordinary Media descriptions stay compatible by default');
                    assert.equal(runs.at(-1).input.media_sha256, undefined, 'the opt-in adds no download cost while disabled');
                    process.env.LIVE_VOD_CAPTION_REVISION = '1';
                    tracks = await analyze(810);
                    assert.equal(tracks[0].source_revision, snapshot(810).source_revision, 'confirmed receipt stamps the exact Live revision');
                    assert.equal(new URL(runs.at(-1).input.media_url).pathname, '/o/' + objectFor().id, 'only the immutable object URL enters verified analysis');
                    assert.equal(runs.at(-1).input.media_sha256, objectFor().content_hash);
                    assert.match(runs.at(-1).key, /:verified:/, 'does not join older legacy runs');
                    assert.equal((await db.getVodAiState(810)).ai_proof_sha256, objectFor().content_hash);

                    const { content_revision: _ignored811, ...legacy811 } = raw(811);
                    tracks = await analyze(811, legacy811);
                    assert.equal(tracks[0].source_revision, undefined, 'raw production-shaped jobs are still unstamped');
                    assert.equal(runs.at(-1).input.media_sha256, undefined);
                    assert.equal(runs.at(-1).key, 'live.media.analyze:vod:811:0');

                    receipt = 'b'.repeat(64);
                    tracks = await analyze(812);
                    assert.equal(tracks[0].source_revision, undefined, 'wrong receipt never stamps');
                    assert.equal((await db.getVodAiState(812)).ai_proof_sha256, null);
                    receipt = null;
                    tracks = await analyze(813);
                    assert.equal(tracks[0].source_revision, undefined, 'missing receipt never stamps');

                    const revisionA = snapshot(814).source_revision;
                    queueNext = true;
                    assert.deepEqual(await analyze(814), []);
                    const first = runs.at(-1);
                    assert.equal((await db.getVodAiState(814)).ai_proof_revision, null, 'pending proof is not proof of stored words');
                    state = 'B';
                    receipt = 'a'.repeat(64); // the queued run actually read A
                    tracks = await analyze(814);
                    assert.deepEqual(runs.at(-1), first, 'rejoin retains the original immutable input, hash, and key despite replacement metadata');
                    assert.equal(tracks[0].source_revision, undefined, 'replacement can never relabel A words as B');
                    assert.equal((await db.getVodAiState(814)).ai_proof_revision, revisionA, 'stored words retain their own generation proof');
                    state = 'A';

                    queueNext = true;
                    const { content_revision: _ignored815, ...legacy815 } = raw(815);
                    await analyze(815, legacy815);
                    const legacy = runs.at(-1);
                    tracks = await analyze(815);
                    assert.deepEqual(runs.at(-1), legacy, 'a rejoined unproved attempt does not acquire a newly available proof');
                    assert.equal(tracks[0].source_revision, undefined);
                    assert.equal((await db.getVodAiState(815)).ai_proof_revision, null);

                    ready = false;
                    tracks = await analyze(816);
                    assert.equal(tracks[0].source_revision, undefined);
                    assert.equal(runs.at(-1).input.media_sha256, undefined, 'unverified object keeps existing streaming');
                    ready = true;
                    const goodCandidate = snapshot(817);
                    joined = true;
                    tracks = await analyze(817, goodCandidate);
                    assert.equal(tracks[0].source_revision, undefined, 'a joined presentation cannot borrow the primary file receipt');
                    assert.equal(runs.at(-1).input.media_sha256, undefined);
                    joined = false;

                    refuseTranslate = true;
                    await analyze(818);
                    refuseTranslate = false;
                    tracks = await due(818);
                    assert.equal(tracks[0].source_revision, snapshot(818).source_revision, 'persisted verified proof survives a registration retry');
                    delete process.env.LIVE_VOD_CAPTION_REVISION;
                    tracks = await due(818);
                    assert.equal(tracks[0].source_revision, undefined, 'turning the rollout off also withholds already-stored proof');
                    process.env.LIVE_VOD_CAPTION_REVISION = '1';

                    await analyze(825);
                    replaceOnRead = 825;
                    assert.deepEqual(await due(825), [], 'a replacement during fresh verification prevents even an unstamped stale write');
                    assert.equal(JSON.parse((await db.getVodAiState(825)).ai_transcript_json)[0].text, 'new local words');
                    await db.clearVodCaptionPublish(825, 'en');

                    const old = snapshot(819);
                    await analyze(819);
                    shiftClock = true;
                    tracks = await due(819);
                    assert.equal(tracks[0].source_revision, undefined, 'current Live clock changed even though Media returned the same bytes');
                    shiftClock = false;
                    malformed = true;
                    tracks = await due(819);
                    assert.equal(tracks[0].source_revision, undefined, 'malformed fresh Media revision cannot verify the old proof');
                    malformed = false;
                    assert.equal((await db.getVodAiState(819)).ai_proof_revision, old.source_revision);

                    await db.setVodTranscript(819, 'unproved replacement', [{ start: 0, end: 1, text: 'unproved replacement' }]);
                    const rewritten = await db.getVodAiState(819);
                    assert.equal(rewritten.ai_proof_object_id, null);
                    assert.equal(rewritten.ai_proof_sha256, null);
                    assert.equal(rewritten.ai_proof_revision, null);
                    tracks = await due(819);
                    assert.equal(tracks[0].segments[0].text, 'unproved replacement');
                    assert.equal(tracks[0].source_revision, undefined, 'local transcript cannot borrow the preceding proof');

                    tracks = await analyze(821, raw(821));
                    assert.equal(tracks[0].source_revision, snapshot(821).source_revision, 'eligible raw Media input uses independently proved Live revision');

                    const { content_revision: _eventContent, ...event } = raw(822);
                    tracks = await analyze(822, { ...event, file_size: 42 });
                    assert.equal(tracks[0].source_revision, snapshot(822).source_revision, 'vod.ready event needs no caller-supplied revision');
                    tracks = await analyze(823, { ...event, id: 823, file_size: 4 * 1024 * 1024 * 1024 });
                    assert.equal(tracks[0].source_revision, undefined);
                    assert.equal(runs.at(-1).input.media_sha256, undefined, 'large finalized VODs retain the unverified streaming path');

                    replaceWhileRunning = true;
                    assert.deepEqual(await analyze(820), [], 'a displaced generation does not register its result');
                    replaceWhileRunning = false;
                    const displaced = await db.getVodAiState(820);
                    assert.equal(displaced.ai_transcript_json, null);
                    assert.equal(displaced.ai_proof_revision, null);
                    // The replacement now owns this isolated fixture. Don't let
                    // an unrelated final network-down assertion sweep it again.
                    await db.setVodTranscriptStatus(820, 'processing');
                } finally {
                    refuseTranslate = false;
                    if (savedVodFlag === undefined) delete process.env.LIVE_VOD_CAPTION_REVISION;
                    else process.env.LIVE_VOD_CAPTION_REVISION = savedVodFlag;
                    media.getVod = realGetVod;
                    media.getObjectV2 = realObject;
                    db.getStreamById = realStream;
                    aiService.run = realRun;
                }
            }

            // Persisted retry (806 refused earlier): attempts+next_at recorded, then the
            // due sweep re-registers from the stored transcript — no re-transcription.
            const st806 = await db.getVodAiState(806);
            assert.strictEqual(Number(st806.caption_publish_attempts) || 0, 1, 'the refused registration persisted one attempt');
            assert.ok(st806.caption_publish_next_at, 'a retry is scheduled');
            assert.strictEqual(st806.caption_publish_lang, 'en');
            await db.run("UPDATE vod_ai_state SET caption_publish_next_at = '2000-01-01 00:00:00' WHERE vod_id = 806");
            objectRefs.length = 0;
            const beforeDue = calls.length;
            assert.strictEqual(await remote.publishDueRetries('vod'), 1, 'the due retry runs once');
            const duePub = calls.slice(beforeDue).filter((c) => c && Array.isArray(c.segments));
            assert.strictEqual(duePub.length, 1, 'the retry re-registers the stored segments');
            assert.strictEqual(duePub[0].object_id, 'med_resolved000000000000808', 'the retry resolves the object authoritatively');
            const cleared806 = await db.getVodAiState(806);
            assert.strictEqual(Number(cleared806.caption_publish_attempts) || 0, 0, 'success clears the retry');
            assert.strictEqual(cleared806.caption_publish_next_at, null);
        }

        // Sound descriptions registration (M34): a streamed VOD's timeline sound events
        // register as its descriptions track; clips register none (v1).
        {
            const realGetTimeline = db.getTimeline;
            db.getTimeline = async () => ([
                { start_sec: 5, end_sec: 7, label: 'Laughter', confidence: 0.95 },
                { start_sec: 9, end_sec: 10, label: 'Speech', confidence: 0.99 },
                { start_sec: 12, end_sec: 13, label: 'Applause', confidence: 0.8 },
            ]);
            const histUser = (await db.get("INSERT INTO users (username, password_hash) VALUES ('histowner', 'x') RETURNING id")).id;
            const histStream = (await db.get('INSERT INTO streams (user_id) VALUES (?) RETURNING id', [histUser])).id;
            await db.run(`INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id, detail, created_at)
                VALUES (${histStream}, 'part', 0, 30, 910, '{"part":1}', '2026-01-01 00:00:00')`);
            await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (910)');
            const before910 = calls.length;
            await remote.analyze('vod', { id: 910, status: 'ready', user_id: 7, duration_seconds: 30, stream_id: histStream, object_id: 'med_desc000000000000000001' });
            const descCalls = calls.slice(before910).filter((c) => c && Array.isArray(c.events));
            assert.strictEqual(descCalls.length, 1, 'one descriptions registration');
            assert.strictEqual(descCalls[0].object_id, 'med_desc000000000000000001');
            assert.strictEqual(descCalls[0].lang, 'en');
            assert.strictEqual(descCalls[0].duration, 30);
            assert.deepStrictEqual(descCalls[0].events.map((e) => e.label), ['Laughter', 'Speech', 'Applause'], 'events publish in time order');
            assert.deepStrictEqual([descCalls[0].events[0].start_sec, descCalls[0].events[0].end_sec], [5, 7], 'event times ride along');
            await db.run('INSERT INTO clip_ai_state (clip_id) VALUES (911)');
            const before911 = calls.length;
            await remote.analyze('clip', { id: 911, status: 'ready', user_id: 7, duration_seconds: 30, stream_id: 55, object_id: 'med_desc000000000000000002' });
            assert.strictEqual(calls.slice(before911).filter((c) => c && Array.isArray(c.events)).length, 0, 'clips skip descriptions v1');
            db.getTimeline = realGetTimeline;

            // Unverified mapping (Review 8): no recording, no history part — publish
            // NOTHING (never raw stream times); the persisted retry owns it from here.
            db.getTimeline = async () => ([{ start_sec: 5, end_sec: 7, label: 'Laughter', confidence: 0.95 }]);
            await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (930)');
            const before930 = calls.length;
            await remote.analyze('vod', { id: 930, status: 'ready', user_id: 7, duration_seconds: 30, stream_id: 99, object_id: 'med_desc000000000000000003' });
            assert.strictEqual(calls.slice(before930).filter((c) => c && Array.isArray(c.events)).length, 0, 'no descriptions published without a verified mapping');
            const st930 = await db.getVodAiState(930);
            assert.ok(Number(st930.caption_publish_attempts) >= 1, 'the unverified mapping rides the bounded retry');

            // Later part (Review 8): history part at stream 100s maps 150→50; the event
            // outside the part (250, higher confidence) is dropped BEFORE any cap.
            await db.run(`INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id, detail, created_at)
                VALUES (${histStream}, 'part', 100, 200, 920, '{"part":2}', '2026-01-01 00:00:00')`);
            db.getTimeline = async () => ([
                { start_sec: 250, end_sec: 260, label: 'Applause', confidence: 0.99 },
                { start_sec: 150, end_sec: 160, label: 'Laughter', confidence: 0.5 },
            ]);
            await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (920)');
            const before920 = calls.length;
            await remote.analyze('vod', { id: 920, status: 'ready', user_id: 7, duration_seconds: 100, stream_id: histStream, object_id: 'med_desc000000000000000004' });
            const desc920 = calls.slice(before920).filter((c) => c && Array.isArray(c.events));
            assert.strictEqual(desc920.length, 1, 'the later part publishes its in-window event');
            assert.deepStrictEqual(desc920[0].events.map((e) => [e.start_sec, e.label]), [[50, 'Laughter']], 'mapped by part offset; outside event dropped');

            // Direct part bounds (03:27): a 60 s part (stream 0-60) drops a cue starting
            // AT its end instant and clamps a straddling end to the part end -- never a
            // start at 60 or an end beyond the part.
            await db.run(`INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id, detail, created_at)
                VALUES (${histStream}, 'part', 0, 60, 990, '{"part":1}', '2026-01-01 00:00:00')`);
            db.getTimeline = async () => ([
                { start_sec: 60, end_sec: 70, label: 'AtEnd', confidence: 0.99 },
                { start_sec: 50, end_sec: 80, label: 'Straddle', confidence: 0.9 },
                { start_sec: 0, end_sec: 5, label: 'Start', confidence: 0.85 },
            ]);
            await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (990)');
            const before990 = calls.length;
            await remote.analyze('vod', { id: 990, status: 'ready', user_id: 7, duration_seconds: 60, stream_id: histStream, object_id: 'med_desc000000000000000011' });
            const desc990 = calls.slice(before990).filter((c) => c && Array.isArray(c.events));
            assert.strictEqual(desc990.length, 1, 'the direct-part fixture publishes');
            assert.deepStrictEqual(desc990[0].events.map((e) => [e.start_sec, e.end_sec, e.label]),
                [[0, 5, 'Start'], [50, 60, 'Straddle']],
                'direct part: end-instant start drops, straddle clamps to the part end');
            db.getTimeline = realGetTimeline;

            // Open history row (03:51): no part end, but the finalized VOD is 60 s -- the
            // VOD duration is the bound. Cues past 60 s drop; a straddle clamps to 60.
            await db.run(`INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id, detail, created_at)
                VALUES (${histStream}, 'part', 0, NULL, 991, '{"part":1}', '2026-01-01 00:00:00')`);
            db.getTimeline = async () => ([
                { start_sec: 70, end_sec: 80, label: 'Beyond', confidence: 0.99 },
                { start_sec: 50, end_sec: 80, label: 'Straddle', confidence: 0.9 },
                { start_sec: 60, end_sec: 65, label: 'AtEnd', confidence: 0.85 },
            ]);
            await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (991)');
            const before991 = calls.length;
            await remote.analyze('vod', { id: 991, status: 'ready', user_id: 7, duration_seconds: 60, stream_id: histStream, object_id: 'med_desc000000000000000012' });
            const desc991 = calls.slice(before991).filter((c) => c && Array.isArray(c.events));
            assert.strictEqual(desc991.length, 1, 'the open-row fixture publishes');
            assert.deepStrictEqual(desc991[0].events.map((e) => [e.start_sec, e.end_sec, e.label]),
                [[50, 60, 'Straddle']],
                'open history row: the finalized VOD duration caps the part (past-60 cues drop)');

            // No finite bound at all (04:08): open history row AND a durationless VOD --
            // Infinity must not pass as verified timing; nothing publishes.
            await db.run(`INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id, detail, created_at)
                VALUES (${histStream}, 'part', 500, NULL, 993, '{"part":1}', '2026-01-01 00:00:00')`);
            db.getTimeline = async () => ([
                { start_sec: 550, end_sec: 560, label: 'Unbounded', confidence: 0.99 },
            ]);
            await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (993)');
            const before993 = calls.length;
            await remote.analyze('vod', { id: 993, status: 'ready', user_id: 7, stream_id: histStream, object_id: 'med_desc000000000000000013' });
            const desc993 = calls.slice(before993).filter((c) => c && Array.isArray(c.events));
            assert.strictEqual(desc993.length, 0, 'no finite positive bound: no descriptions publish');
            db.getTimeline = realGetTimeline;

            // Standalone exact Media bound: an 8.3 s part (duration_seconds rounds to 8) with an
            // open history row keeps its playable tail at duration 8.3, half-open at the end. Media's
            // detail has no top-level duration_ms: the exact length is recording.this_part.duration_ms.
            // AI pads every event to >= 1.5 s and never clamps: a laugh 0.1 s before the end would be
            // stored to 9.7 s, so it cannot be sent; one that fits is.
            await db.run(`INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id, detail, created_at)
                VALUES (${histStream}, 'part', 0, NULL, 992, '{"part":1}', '2026-01-01 00:00:00')`);
            db.getTimeline = async () => ([
                { start_sec: 7.9, end_sec: 8.2, label: 'TailStraddle', confidence: 0.99 },
                { start_sec: 8.3, end_sec: 8.5, label: 'AtExactEnd', confidence: 0.9 },
                { start_sec: 6.5, end_sec: 6.9, label: 'Applause', confidence: 0.9 },
                { start_sec: 8.2, end_sec: 8.25, label: 'Laughter', confidence: 0.9 },
            ]);
            await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (992)');
            const before992 = calls.length;
            await remote.analyze('vod', { id: 992, status: 'ready', user_id: 7, duration_seconds: 8, stream_id: histStream, object_id: 'med_desc000000000000000017',
                recording: { id: 'med_rec992', vod_id: 994, parts: [{ seq: 1, vod_id: 994, start_ms: 0, duration_ms: 4000 }, { seq: 2, vod_id: 992, start_ms: 4000, duration_ms: 8300 }],
                    this_part: { seq: 2, vod_id: 992, start_ms: 4000, duration_ms: 8300 } } });
            const desc992 = calls.slice(before992).filter((c) => c && Array.isArray(c.events));
            assert.strictEqual(desc992.length, 1, 'the standalone exact-ms fixture publishes');
            assert.strictEqual(desc992[0].object_id, 'med_desc000000000000000017', 'on its own object');
            assert.strictEqual(desc992[0].duration, 8.3, 'published at the exact Media duration, not rounded seconds');
            assert.deepStrictEqual(desc992[0].events.map((e) => [e.start_sec, e.end_sec, e.label]),
                [[6.5, 6.9, 'Applause'], [7.9, 8.2, 'TailStraddle']], 'playable tail kept; the exact-end start and the unfittable laugh drop');
            assert.ok(insideSegments(aiStoredCues(desc992[0].events), [{ start: 0, end: 8.3 }]), 'every cue AI stores ends by 8.3 s');
            db.getTimeline = realGetTimeline;

            // Read failure is not verified-empty (04:36): with the timeline table
            // unreadable, the strict read throws and a caption run keeps the
            // descriptions retry owed instead of clearing it as completed-empty.
            await db.run('ALTER TABLE stream_timeline_events RENAME TO stream_timeline_events_hidden');
            try {
                await assert.rejects(() => db.getTimeline(55, { kind: 'sound', strict: true }), 'the strict read surfaces the SQL failure');
                assert.deepStrictEqual(await db.getTimeline(55, { kind: 'sound' }), [], 'the legacy read still answers empty');
                await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (995)');
                await remote.analyze('vod', { id: 995, status: 'ready', user_id: 7, duration_seconds: 60, stream_id: 55, object_id: 'med_desc000000000000000014' });
                const st995 = await db.get('SELECT caption_publish_attempts, caption_publish_next_at FROM vod_ai_state WHERE vod_id = 995');
                assert.ok(Number(st995.caption_publish_attempts) >= 1 && st995.caption_publish_next_at, 'a failed timeline read keeps the retry owed');
            } finally {
                await db.run('ALTER TABLE stream_timeline_events_hidden RENAME TO stream_timeline_events');
            }

            // Another stream's history part is not this VOD's mapping (04:46): the
            // part row names a different stream, so nothing publishes.
            await db.run(`INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id, detail, created_at)
                VALUES (${histStream}, 'part', 0, 60, 997, '{"part":1}', '2026-01-01 00:00:00')`);
            db.getTimeline = async () => ([
                { start_sec: 5, end_sec: 7, label: 'OtherStream', confidence: 0.99 },
            ]);
            await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (997)');
            const before997 = calls.length;
            await remote.analyze('vod', { id: 997, status: 'ready', user_id: 7, duration_seconds: 60, stream_id: 424242, object_id: 'med_desc000000000000000015' });
            const desc997 = calls.slice(before997).filter((c) => c && Array.isArray(c.events));
            assert.strictEqual(desc997.length, 0, 'a history part from another stream supplies no mapping');
            db.getTimeline = realGetTimeline;

            // Joined recording with a gap (Review 8): part1 event keeps its time, the gap
            // event drops, the part2 event lands at joined time (100 + elapsed in part 2).
            const recordings = require('../server/streaming/recordings');
            const realPresent = recordings.presentParts;
            recordings.presentParts = async () => ([
                { vod_id: 919, start_sec: 0, duration_sec: 100, stream_offset_sec: 0 },
                { vod_id: 921, start_sec: 100, duration_sec: 100, stream_offset_sec: 130 },
            ]);
            db.getTimeline = async () => ([
                { start_sec: 50, end_sec: 55, label: 'Laughter', confidence: 0.9 },
                { start_sec: 115, end_sec: 118, label: 'Applause', confidence: 0.95 },
                { start_sec: 150, end_sec: 155, label: 'Music', confidence: 0.85 },
            ]);
            await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (919)');
            const before919 = calls.length;
            await remote.analyze('vod', { id: 919, status: 'ready', user_id: 7, duration_seconds: 200, stream_id: 55, object_id: 'med_desc000000000000000005',
                recording: { vod_id: 919, hls_url: 'https://example.test/hls.m3u8', parts: [{ vod_id: 919 }, { vod_id: 921 }] } });
            const desc919 = calls.slice(before919).filter((c) => c && Array.isArray(c.events));
            // Media serves the joined recording (source and translated tracks) from its first part's
            // object, so the whole recording lands there in joined time at the joined length.
            assert.strictEqual(desc919.length, 1, 'the joined recording publishes one track');
            assert.deepStrictEqual([desc919[0].object_id, desc919[0].duration, desc919[0].events.map((e) => e.start_sec)],
                ['med_desc000000000000000005', 200, [50, 120]], 'first part object, joined length, gap dropped, part 2 at joined time');
            recordings.presentParts = realPresent;
            db.getTimeline = realGetTimeline;

            // Revalidate at millisecond precision: keep a playable 3 ms cue, but
            // never publish one that still collapses to zero length after rounding.
            recordings.presentParts = async () => ([
                { vod_id: 923, start_sec: 0, duration_sec: 100, stream_offset_sec: 0 },
                { vod_id: 921, start_sec: 100, duration_sec: 100, stream_offset_sec: 130 },
            ]);
            db.getTimeline = async () => ([
                { start_sec: 99.996, end_sec: 99.999, label: 'Edge', confidence: 0.99 },
                { start_sec: 99.9991, end_sec: 99.9993, label: 'SubMs', confidence: 0.99 },
                { start_sec: 98.2, end_sec: 99.4, label: 'NearEdge', confidence: 0.9 },
            ]);
            await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (923)');
            const before923 = calls.length;
            await remote.analyze('vod', { id: 923, status: 'ready', user_id: 7, duration_seconds: 100, stream_id: 55, object_id: 'med_desc000000000000000016',
                recording: { vod_id: 923, hls_url: 'https://example.test/hls.m3u8', duration_ms: 200000, parts: [{ vod_id: 923 }, { vod_id: 921 }] } });
            const desc923 = calls.slice(before923).filter((c) => c && Array.isArray(c.events));
            assert.strictEqual(desc923.length, 1, 'the join-rounding fixture publishes');
            assert.strictEqual(desc923[0].duration, 200, 'the joined clock, its joined length and its first part object together');
            assert.deepStrictEqual(desc923[0].events.map((e) => [e.start_sec, e.end_sec, e.label]),
                [[98.2, 99.4, 'NearEdge'], [99.99, 100, 'Edge']], 'the sub-ms cue collapses and drops; Edge sits on AI\'s 0.01 s grid inside part 1');
            recordings.presentParts = realPresent;
            db.getTimeline = realGetTimeline;

            // Rounded endpoints validated against their source part (05:06): a cue at
            // a fractional part start must not round into the previous part, and an
            // end rounding past the part exclusive end drops instead of extending.
            {
                const { inVodTime } = require('../server/media-proxy/vod-time');
                const jvod = { id: 960, duration_seconds: 300, recording: { vod_id: 960, hls_url: 'https://x/hls.m3u8', parts: [{ vod_id: 960 }, { vod_id: 961 }] } };
                const jparts = [
                    { vod_id: 960, start_sec: 100.4, duration_sec: 100, stream_offset_sec: 130 },
                    { vod_id: 961, start_sec: 200.4, duration_sec: 100.2, stream_offset_sec: 230 },
                ];
                const mapped = await inVodTime(jvod, [
                    { start: 130, end: 131, label: 'BoundaryStart' },
                    { start: 320, end: 330.1, label: 'EndBeyond' },
                    { start: 230.5, end: 231.5, label: 'Kept' },
                ], 'start', { mapping: { parts: jparts } });
                assert.deepStrictEqual(mapped.map((e) => [e.start, e.end, e.label]), [[201, 202, 'Kept']],
                    'boundary-start and past-end rounded cues drop; the in-part cue keeps its place');
            }

            // Exact part boundaries (23:51): both endpoints resolve against the SAME part.
            // Gap fixture (parts 0-100, 130-230 stream): a cue starting at 100 (part 1's
            // last instant, the gap's edge) drops instead of drawing over part 2; one
            // straddling the gap clamps to its part's end; part 2's tail clamps to 200.
            recordings.presentParts = async () => ([
                { vod_id: 919, start_sec: 0, duration_sec: 100, stream_offset_sec: 0 },
                { vod_id: 921, start_sec: 100, duration_sec: 100, stream_offset_sec: 130 },
            ]);
            db.getTimeline = async () => ([
                { start_sec: 100, end_sec: 110, label: 'BoundaryGap', confidence: 0.99 },
                { start_sec: 95, end_sec: 140, label: 'Straddle', confidence: 0.9 },
                { start_sec: 229, end_sec: 240, label: 'Part2Tail', confidence: 0.85 },
            ]);
            await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (929)');
            const before919b = calls.length;
            await remote.analyze('vod', { id: 929, status: 'ready', user_id: 7, duration_seconds: 200, stream_id: 55, object_id: 'med_desc000000000000000010',
                recording: { vod_id: 929, hls_url: 'https://example.test/hls.m3u8', parts: [{ vod_id: 919 }, { vod_id: 921 }] } });
            const desc919b = calls.slice(before919b).filter((c) => c && Array.isArray(c.events));
            assert.strictEqual(desc919b.length, 1, 'the boundary fixture publishes');
            assert.deepStrictEqual(desc919b[0].events.map((e) => [e.start_sec, e.end_sec, e.label]),
                [[95, 100, 'Straddle'], [199, 200, 'Part2Tail']],
                'gap-edge cue dropped (never drawn over part 2); straddles clamp to their own part');
            recordings.presentParts = realPresent;
            db.getTimeline = realGetTimeline;

            // Contiguous parts (0-100, 100-200): the boundary instant belongs to the part
            // STARTING there -- kept at joined 100, clamped inside part 2; the cue ending
            // across the seam clamps to part 1's end.
            recordings.presentParts = async () => ([
                { vod_id: 980, start_sec: 0, duration_sec: 100, stream_offset_sec: 0 },
                { vod_id: 981, start_sec: 100, duration_sec: 100, stream_offset_sec: 100 },
            ]);
            db.getTimeline = async () => ([
                { start_sec: 100, end_sec: 110, label: 'Boundary', confidence: 0.99 },
                { start_sec: 95, end_sec: 105, label: 'PreBoundary', confidence: 0.9 },
            ]);
            await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (980)');
            const before970b = calls.length;
            await remote.analyze('vod', { id: 980, status: 'ready', user_id: 7, duration_seconds: 200, stream_id: 55, object_id: 'med_desc000000000000000009',
                recording: { vod_id: 980, hls_url: 'https://example.test/hls.m3u8', parts: [{ vod_id: 980 }, { vod_id: 981 }] } });
            const desc970b = calls.slice(before970b).filter((c) => c && Array.isArray(c.events));
            assert.strictEqual(desc970b.length, 1, 'the contiguous fixture publishes');
            assert.deepStrictEqual(desc970b[0].events.map((e) => [e.start_sec, e.end_sec, e.label]),
                [[95, 100, 'PreBoundary'], [100, 110, 'Boundary']],
                'contiguous boundary cue sits in the part starting there, seam straddle clamped to part 1');
            recordings.presentParts = realPresent;
            db.getTimeline = realGetTimeline;

            // Descriptions stay owed through read failures (21:53): a timeline read failure
            // schedules the bounded retry even though captions land; a Media outage on the
            // retry sweep's re-read keeps it owed too; recovery publishes at joined times.
            const joined940 = { id: 940, status: 'ready', user_id: 7, duration_seconds: 200, stream_id: 55, object_id: 'med_desc000000000000000006',
                recording: { vod_id: 940, hls_url: 'https://example.test/hls.m3u8', parts: [{ vod_id: 940 }, { vod_id: 941 }] } };
            recordings.presentParts = async () => ([
                { vod_id: 940, start_sec: 0, duration_sec: 100, stream_offset_sec: 0 },
                { vod_id: 941, start_sec: 100, duration_sec: 100, stream_offset_sec: 130 },
            ]);
            await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (940)');
            db.getTimeline = async () => { throw new Error('timeline read down'); };
            const before940 = calls.length;
            await remote.analyze('vod', joined940);
            assert.strictEqual(calls.slice(before940).filter((c) => c && Array.isArray(c.events)).length, 0, 'no descriptions while the timeline read fails');
            const st940 = await db.getVodAiState(940);
            assert.ok(Number(st940.caption_publish_attempts) >= 1, 'descriptions stay owed: the retry is scheduled although captions landed');
            assert.ok(st940.caption_publish_next_at, 'the retry is due-scheduled');
            db.getTimeline = async () => ([
                { start_sec: 50, end_sec: 55, label: 'Laughter', confidence: 0.9 },
                { start_sec: 150, end_sec: 155, label: 'Music', confidence: 0.85 },
            ]);
            await db.run("UPDATE vod_ai_state SET caption_publish_next_at = '2000-01-01 00:00:00' WHERE vod_id = 940");
            const realGetVod940 = media.getVod;
            media.getVod = async () => { throw new Error('Media 503'); };
            const before940d = calls.length;
            await remote.publishDueRetries('vod');
            assert.strictEqual(calls.slice(before940d).filter((c) => c && Array.isArray(c.events)).length, 0, 'no descriptions attempted without the Media view');
            const st940d = await db.getVodAiState(940);
            assert.ok(Number(st940d.caption_publish_attempts) > Number(st940.caption_publish_attempts), 'the Media outage keeps the retry owed, captions landing notwithstanding');
            assert.ok(st940d.caption_publish_next_at, 'still scheduled after the outage round');
            media.getVod = async (id) => (Number(id) === 940 ? joined940 : realGetVod940(id));
            await db.run("UPDATE vod_ai_state SET caption_publish_next_at = '2000-01-01 00:00:00' WHERE vod_id = 940");
            const before940r = calls.length;
            await remote.publishDueRetries('vod');
            const desc940 = calls.slice(before940r).filter((c) => c && Array.isArray(c.events));
            assert.strictEqual(desc940.length, 1, 'recovery publishes the descriptions');
            assert.deepStrictEqual(desc940[0].events.map((e) => e.start_sec), [50, 120], 'joined timing on recovery (part 2 at 150-130+100)');
            const st940r = await db.getVodAiState(940);
            assert.strictEqual(Number(st940r.caption_publish_attempts) || 0, 0, 'success clears the owed retry');
            media.getVod = realGetVod940;
            recordings.presentParts = realPresent;
            db.getTimeline = realGetTimeline;

            // Empty speech does not lose descriptions (22:21): a due retry whose stored
            // transcript is empty still attempts the descriptions track independently.
            recordings.presentParts = async () => ([
                { vod_id: 950, start_sec: 0, duration_sec: 100, stream_offset_sec: 0 },
                { vod_id: 951, start_sec: 100, duration_sec: 100, stream_offset_sec: 130 },
            ]);
            const joined950 = { id: 950, status: 'ready', user_id: 7, duration_seconds: 200, stream_id: 55, object_id: 'med_desc000000000000000007',
                recording: { vod_id: 950, hls_url: 'https://example.test/hls.m3u8', parts: [{ vod_id: 950 }, { vod_id: 951 }] } };
            await db.run("INSERT INTO vod_ai_state (vod_id, transcript_status, ai_overview, ai_transcript_json, caption_publish_attempts, caption_publish_next_at, caption_publish_lang) VALUES (950, 'done', 'A silent recording.', '[]', 1, '2000-01-01 00:00:00', 'en')");
            db.getTimeline = async () => ([{ start_sec: 150, end_sec: 155, label: 'Music', confidence: 0.85 }]);
            const realGetVod950 = media.getVod;
            media.getVod = async (id) => (Number(id) === 950 ? joined950 : realGetVod950(id));
            const before950 = calls.length;
            assert.strictEqual(await remote.publishDueRetries('vod'), 1, 'the empty-speech due retry runs');
            const desc950 = calls.slice(before950).filter((c) => c && Array.isArray(c.events));
            assert.strictEqual(desc950.length, 1, 'descriptions publish despite empty stored speech');
            assert.deepStrictEqual(desc950[0].events.map((e) => e.start_sec), [120], 'joined timing on the empty-speech retry');
            assert.strictEqual(calls.slice(before950).filter((c) => c && Array.isArray(c.segments)).length, 0, 'no captions registration for empty speech');
            const st950 = await db.getVodAiState(950);
            assert.strictEqual(Number(st950.caption_publish_attempts) || 0, 0, 'success clears the retry');
            media.getVod = realGetVod950;
            recordings.presentParts = realPresent;
            db.getTimeline = realGetTimeline;

            // Incomplete joined mapping is retryable, never a silent partial (23:01): part 2
            // has no verified offset yet, so descriptions publish nothing and stay owed;
            // once the offset lands, recovery publishes at joined times.
            const joined960 = { id: 960, status: 'ready', user_id: 7, duration_seconds: 200, stream_id: 55, object_id: 'med_desc000000000000000008',
                recording: { vod_id: 960, hls_url: 'https://example.test/hls.m3u8', parts: [{ vod_id: 960 }, { vod_id: 961 }] } };
            await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (960)');
            recordings.presentParts = async () => ([
                { vod_id: 960, start_sec: 0, duration_sec: 100, stream_offset_sec: 0 },
                { vod_id: 961, start_sec: 100, duration_sec: 100, stream_offset_sec: null },
            ]);
            db.getTimeline = async () => ([
                { start_sec: 50, end_sec: 55, label: 'Laughter', confidence: 0.9 },
                { start_sec: 150, end_sec: 155, label: 'Music', confidence: 0.85 },
            ]);
            const before960 = calls.length;
            await remote.analyze('vod', joined960);
            assert.strictEqual(calls.slice(before960).filter((c) => c && Array.isArray(c.events)).length, 0, 'no partial descriptions from an incomplete mapping');
            const st960 = await db.getVodAiState(960);
            assert.ok(Number(st960.caption_publish_attempts) >= 1, 'the incomplete mapping rides the bounded retry');
            recordings.presentParts = async () => ([
                { vod_id: 960, start_sec: 0, duration_sec: 100, stream_offset_sec: 0 },
                { vod_id: 961, start_sec: 100, duration_sec: 100, stream_offset_sec: 130 },
            ]);
            const realGetVod960 = media.getVod;
            media.getVod = async (id) => (Number(id) === 960 ? joined960 : realGetVod960(id));
            await db.run("UPDATE vod_ai_state SET caption_publish_next_at = '2000-01-01 00:00:00' WHERE vod_id = 960");
            const before960r = calls.length;
            await remote.publishDueRetries('vod');
            const desc960 = calls.slice(before960r).filter((c) => c && Array.isArray(c.events));
            assert.strictEqual(desc960.length, 1, 'recovery publishes the descriptions once the offset lands');
            assert.deepStrictEqual(desc960[0].events.map((e) => e.start_sec), [50, 120], 'joined timing on recovery');
            media.getVod = realGetVod960;
            recordings.presentParts = realPresent;
            db.getTimeline = realGetTimeline;

            // Clipped at the gap (23:21): a cue starting before the part boundary ends where
            // its part ends -- never displayed or played across the recording gap.
            const joined970 = { id: 970, status: 'ready', user_id: 7, duration_seconds: 203, stream_id: 55, object_id: 'med_desc000000000000000009',
                recording: { vod_id: 970, hls_url: 'https://example.test/hls.m3u8', parts: [{ vod_id: 970 }, { vod_id: 971 }] } };
            await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (970)');
            recordings.presentParts = async () => ([
                { vod_id: 970, start_sec: 0, duration_sec: 100, stream_offset_sec: 0 },
                { vod_id: 971, start_sec: 103, duration_sec: 100, stream_offset_sec: 130 },
            ]);
            db.getTimeline = async () => ([
                { start_sec: 98, end_sec: 105, label: 'Laughter', confidence: 0.9 },
                { start_sec: 150, end_sec: 155, label: 'Music', confidence: 0.85 },
            ]);
            const before970 = calls.length;
            await remote.analyze('vod', joined970);
            const desc970 = calls.slice(before970).filter((c) => c && Array.isArray(c.events));
            assert.strictEqual(desc970.length, 1, 'descriptions publish for the gapped recording');
            assert.deepStrictEqual(desc970[0].events.map((e) => [e.start_sec, e.end_sec]), [[98, 100], [123, 128]], 'the pre-gap cue clips at its part boundary (100), never across the gap');
            recordings.presentParts = realPresent;
            db.getTimeline = realGetTimeline;

            // Joined seam, real tags (Live review): AI would merge a part-1 tail laugh with part 2's
            // opening laugh and pad it across the cut. One track on the first part's object; part 2's
            // opening keeps its own cue; every cue AI stores stays inside its part.
            const joined975 = { id: 975, status: 'ready', user_id: 7, duration_seconds: 16, stream_id: 55, object_id: 'med_desc000000000000000018',
                recording: { vod_id: 975, hls_url: 'https://example.test/hls.m3u8', duration_ms: 15803, parts: [{ vod_id: 975 }, { vod_id: 976 }] } };
            await db.run('INSERT INTO vod_ai_state (vod_id) VALUES (975)');
            recordings.presentParts = async () => ([
                { vod_id: 975, start_sec: 0, duration_sec: 8.303, stream_offset_sec: 0 },
                { vod_id: 976, start_sec: 8.303, duration_sec: 7.5, stream_offset_sec: 20 },
            ]);
            db.getTimeline = async () => ([
                { start_sec: 2, end_sec: 2.5, label: 'Applause', confidence: 0.9 },
                { start_sec: 7.5, end_sec: 8.3, label: 'Laughter', confidence: 0.9 },
                { start_sec: 20, end_sec: 20.7, label: 'Laughter', confidence: 0.9 },
            ]);
            const before975 = calls.length;
            await remote.analyze('vod', joined975);
            const desc975 = calls.slice(before975).filter((c) => c && Array.isArray(c.events));
            assert.strictEqual(desc975.length, 1, 'one joined track');
            assert.deepStrictEqual([desc975[0].object_id, desc975[0].duration], ['med_desc000000000000000018', 15.803], 'first part object, exact joined length');
            assert.deepStrictEqual(desc975[0].events.map((e) => [e.start_sec, e.end_sec, e.label]), [[2, 2.5, 'Applause'], [8.31, 9, 'Laughter']],
                'the part-1 tail that AI would carry across the cut drops; part 2 opens with its own laugh');
            assert.ok(insideSegments(aiStoredCues(desc975[0].events), [{ start: 0, end: 8.303 }, { start: 8.303, end: 15.803 }]), 'no stored cue crosses the cut');

            // The generation is rechecked at every handoff (Live review): a replacement that lands
            // while the object id is looked up publishes nothing.
            let current975 = true;
            const realObject975 = media.getObjectV2;
            media.getObjectV2 = async (ref) => { current975 = false; return realObject975(ref); };
            const before975s = calls.length;
            const stale975 = await remote.publishDescriptions('vod', { ...joined975, object_id: undefined }, 'en', async () => current975);
            media.getObjectV2 = realObject975;
            assert.strictEqual(stale975, 'stale', 'a generation change during the object lookup is stale');
            assert.strictEqual(calls.slice(before975s).filter((c) => c && Array.isArray(c.events)).length, 0, 'and writes nothing');

            // Seam keeps both fitting cues (Live review): an 8.303 s join, ordinary music and
            // laughter just after the seam, a laugh burst in part 1. Dropping the burst's tail
            // (4.65 s) is enough for the 3.3 s laugh to stay its own cue beside part 2's 9 s
            // laugh; dropping the burst's opener lost every part-1 laugh. Source and translated
            // tracks read this one stored track, so what AI stores is what both show.
            const joined977 = { id: 977, status: 'ready', user_id: 7, duration_seconds: 16, stream_id: 55, object_id: 'med_desc000000000000000019',
                recording: { vod_id: 977, hls_url: 'https://example.test/hls.m3u8', duration_ms: 15803, parts: [{ vod_id: 977 }, { vod_id: 978 }] } };
            recordings.presentParts = async () => ([
                { vod_id: 977, start_sec: 0, duration_sec: 8.303, stream_offset_sec: 0 },
                { vod_id: 978, start_sec: 8.303, duration_sec: 7.5, stream_offset_sec: 20 },
            ]);
            const seam977 = [{ start: 0, end: 8.303 }, { start: 8.303, end: 15.803 }];
            const fitting977 = [
                { start_sec: 0.5, end_sec: 0.9, label: 'Music', confidence: 0.9 },
                { start_sec: 3.3, end_sec: 3.6, label: 'Laughter', confidence: 0.9 },
                { start_sec: 4.65, end_sec: 5, label: 'Laughter', confidence: 0.9 },
                { start_sec: 20.007, end_sec: 20.4, label: 'Music', confidence: 0.9 },
                { start_sec: 20.7, end_sec: 21.2, label: 'Laughter', confidence: 0.9 },
            ];
            db.getTimeline = async () => fitting977.map((e) => ({ ...e }));
            const before977 = calls.length;
            assert.strictEqual(await remote.publishDescriptions('vod', joined977, 'en'), 'done');
            const desc977 = calls.slice(before977).filter((c) => c && Array.isArray(c.events));
            assert.strictEqual(desc977.length, 1, 'one joined track');
            const stored977 = aiStoredCues(desc977[0].events);
            assert.deepStrictEqual(stored977.map((c) => [c.sound, c.start, c.end]),
                [['music', 0.5, 3.5], ['laughter', 3.3, 4.8], ['music', 8.31, 11.31], ['laughter', 9, 10.5]],
                'music and laughter in part 1 and right after the seam in part 2, each its own cue');
            assert.ok(insideSegments(stored977, seam977), 'no stored cue crosses the cut');

            // seam-empty-refit-both-orders (Live review): the newer generation's refit keeps
            // nothing (its only sound is a part-1 tail that cannot fit), so it CLEARS the stored
            // sound cues; and an older generation's write still in flight lands before the newer
            // one writes, never after. A fake AI store: last write wins, as AI's does.
            const tail977 = [{ start_sec: 7.5, end_sec: 8.3, label: 'Laughter', confidence: 0.9 }];
            const store977 = new Map();
            let held977 = null;
            const aiService = require('../server/ai/ai-service');
            const realPost977 = aiService.postAudioRoute;
            aiService.postAudioRoute = async (path, body) => {
                if (held977) { const h = held977; held977 = null; h.started(); await h.landing; }
                store977.set(body.object_id, aiStoredCues(body.events));
                return { status: 200, body: {} };
            };
            const storedNow = () => store977.get(joined977.object_id);
            try {
                // Order 1: the older write lands first, then the newer empty refit.
                let gen = 1;
                db.getTimeline = async () => fitting977.map((e) => ({ ...e }));
                assert.strictEqual(await remote.publishDescriptions('vod', joined977, 'en', async () => gen === 1), 'done');
                assert.strictEqual(storedNow().length, 4, 'the older generation stored its cues');
                gen = 2;
                db.getTimeline = async () => tail977.map((e) => ({ ...e }));
                assert.strictEqual(await remote.publishDescriptions('vod', joined977, 'en', async () => gen === 2), 'done', 'the empty refit is a write');
                assert.deepStrictEqual(storedNow(), [], 'the empty refit cleared the older cues');

                // Order 2: the older write is still in flight when the newer generation lands.
                store977.clear();
                gen = 1;
                db.getTimeline = async () => fitting977.map((e) => ({ ...e }));
                let landOlder;
                const olderStarted = new Promise((started) => {
                    held977 = { started, landing: new Promise((resolve) => { landOlder = resolve; }) };
                });
                const olderP = remote.publishDescriptions('vod', joined977, 'en', async () => gen === 1);
                await olderStarted;   // the older generation passed its check; its write is on the wire
                gen = 2;
                db.getTimeline = async () => tail977.map((e) => ({ ...e }));
                let newerChecked;
                const newerAtTurn = new Promise((resolve) => { newerChecked = resolve; });
                const newerP = remote.publishDescriptions('vod', joined977, 'en', async () => { newerChecked(); return gen === 2; });
                await Promise.race([newerAtTurn, newerP]);
                for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
                assert.strictEqual(store977.has(joined977.object_id), false, 'the newer write waits for the older one in flight');
                landOlder();
                assert.strictEqual(await olderP, 'done');
                assert.strictEqual(await newerP, 'done');
                assert.deepStrictEqual(storedNow(), [], 'the latest generation prevails: no older cue survives');
            } finally {
                aiService.postAudioRoute = realPost977;
            }
            recordings.presentParts = realPresent;
            db.getTimeline = realGetTimeline;
        }

        // A second run that hears nothing keeps the first run's words, and so their language (card 67): the
        // replay would otherwise say English over Spanish captions.
        await db.run("INSERT INTO vod_ai_state (vod_id, transcript_status, ai_transcript_json, caption_publish_lang) VALUES (870, 'done', ?, 'es')",
            [JSON.stringify([{ start: 1, end: 2, text: 'Hola a todos.' }])]);
        heardNothing = true;
        try { await remote.analyze('vod', { id: 870, status: 'ready', user_id: 7, duration_seconds: 30 }); } finally { heardNothing = false; }
        const kept870 = await db.getVodAiState(870);
        assert.deepStrictEqual(JSON.parse(kept870.ai_transcript_json).map((x) => x.text), ['Hola a todos.'], 'the words are kept');
        assert.strictEqual(kept870.caption_publish_lang, 'es', 'and so is the language they were heard in');
        // A run that does replace the words names its own language.
        await remote.analyze('vod', { id: 870, status: 'ready', user_id: 7, duration_seconds: 30 });
        const new870 = await db.getVodAiState(870);
        assert.deepStrictEqual(JSON.parse(new870.ai_transcript_json).map((x) => x.text), ['Welcome', 'everyone.']);
        assert.strictEqual(new870.caption_publish_lang, 'en');

        await db.run("INSERT INTO clip_ai_state (clip_id, ai_overview, ai_overview_short) VALUES (902, 'Kept clip', 'Kept clip')");
        global.fetch = async () => { throw new Error('AI connection refused'); };
        await backfill.tick();
        const down = await db.getClipAiState(902);
        assert.strictEqual(down.ai_overview, 'Kept clip');
        assert.strictEqual(down.ai_overview_short, 'Kept clip');
        assert.strictEqual(down.transcript_status, 'retry');
        assert.ok(down.transcript_next_at);
        assert.strictEqual(remote.stats().failures, before + 2);
        assert.strictEqual(localCalls, 0);

        delete process.env.LIVE_MEDIA_ANALYSIS;
        assert.strictEqual(remote.enabled(), false, 'default remains local');
        console.log('AI media analyze: VOD, clip, retry, default mode, source captions + descriptions registration passed');
    } finally {
        global.fetch = originalFetch;
        if (listening) server.close();
    }
})().catch(e => { console.error(e); process.exit(1); });

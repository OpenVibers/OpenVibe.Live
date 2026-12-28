'use strict';
// Real migrated DB, actual Live adapter/writer, and local generated image only. No provider or service calls.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const db = require('../server/db/database');
const ai = require('../server/ai/ai-analysis');
const aiService = require('../server/ai/ai-service');
const llm = require('../server/ai/llm');
const sharp = require('sharp');
const http = require('node:http');

function stubModule(name, exports) {
    const file = require.resolve(name);
    require.cache[file] = { id: file, filename: file, loaded: true, exports };
}
function deferred() {
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    return { promise, resolve };
}

(async () => {
    await db.initDb();
    const temp = fs.mkdtempSync(path.join(process.env.LIVE_SCENE_FIXTURE_OUTPUT_ROOT || os.tmpdir(), 'live-scene-writer-'));
    if (process.env.LIVE_SCENE_FIXTURE_OUTPUT_ROOT) {
        assert.notEqual(fs.statSync(temp).dev, fs.statSync(os.tmpdir()).dev, 'fixture uses a different destination filesystem');
    }
    process.env.AI_MOMENTS_PATH = temp;
    let now = Date.UTC(2026, 11, 20, 12), captures = 0, runs = 0, captureGate, inferenceGate;
    const iso = ms => new Date(ms).toISOString();
    const actualNow = Date.now;
    const saved = { ...aiService };
    const actualSummarize = ai.summarizeStreamMemories;
    const actualInferLabels = db.inferStreamContentLabels;
    const actualAddMemory = db.addStreamMemory;
    Date.now = () => now;
    let gateServer = null;
    try {
        // A real, synthetic JPEG large enough to qualify for the former automatic Paste path.
        const rawPhoto = Buffer.alloc(240 * 180 * 3);
        for (let i = 0; i < rawPhoto.length; i++) rawPhoto[i] = (i * 131 + (i >> 3) * 17 + (i % 251)) & 255;
        const photo = await sharp(rawPhoto, { raw: { width: 240, height: 180, channels: 3 } }).jpeg({ quality: 90 }).toBuffer();
        assert.ok(photo.length > 2000, 'fixture frame is large enough to reach the paste path');
        const thumb = path.join(temp, 'fixture.jpg');
        fs.writeFileSync(thumb, photo);
        const queued = [];
        let titleFrames = 0, labelCalls = 0, pasteCalls = 0, summaryCalls = 0;
        stubModule('../server/utils/limit', () => ({ run: async fn => { queued.push(fn); } }));
        stubModule('../server/ai/stream-vision', { captureFrame: async () => {
            captures++;
            if (captureGate) { captureGate.started.resolve(); await captureGate.release.promise; }
            return photo;
        } });
        stubModule('../server/media-proxy/live-thumbs', { getStreamThumbnailState: async () => ({ filePath: thumb }) });
        stubModule('../server/streaming/auto-title-sources', {
            enabled: () => true,
            frame: () => { titleFrames++; },
        });
        stubModule('../server/ai/timeline-job', { timelineEnabled: async () => false });
        stubModule('../server/pastes-client', { createPaste: async () => { pasteCalls++; return null; } });
        // Media says each fixture stream's recording is public now, so its live frames may go (server/ai/frame-visibility.js);
        // a stream named in privateRecordings is recording privately.
        const privateRecordings = new Set();
        require('../server/media-client').listVods = async (q = {}) => ({
            vods: [{ id: 1, stream_id: Number(q.stream_id), visibility: privateRecordings.has(Number(q.stream_id)) ? 'private' : 'public' }] });
        llm.isEnabled = async () => true;
        ai.streamMemoryEnabled = async () => true;
        ai.captureIntervalSec = async () => 30;
        ai.withinBudget = async () => true;
        ai.transcriptionEnabled = async () => false;
        ai.summarizeStreamMemories = async () => { summaryCalls++; return null; };
        db.inferStreamContentLabels = async () => { labelCalls++; return []; };
        aiService.imageInput = async () => ({ type: 'image', fixture: true });
        const long = 'texture-'.repeat(10);
        const full = [long + 'A', 'gear', 'lens', 'monitor', 'panel', 'screen', 'window'];
        let output = { description: 'Frame observation', tags: ['legacy'], scene_tags_status: 'valid', scene_tags: full };
        aiService.structured = async (workflow) => {
            assert.equal(workflow, 'live.stream.describe_frame');
            runs++;
            if (inferenceGate) { inferenceGate.started.resolve(); await inferenceGate.release.promise; }
            return output;
        };

        const framePath = url => path.join(temp, url.slice('/data/ai-moments/'.length));
        // The public route as server/index.js mounts it: the visibility gate, then the files. A stored frame URL must
        // answer there, not only exist on disk (review of d0f417b4, point 1: every new frame name answered 404).
        const express = require('express');
        const app = express();
        app.use('/data/ai-moments', require('../server/media-proxy/hidden-streams').pictureGate,
            express.static(temp, { maxAge: '5m', index: false, dotfiles: 'deny' }));
        gateServer = await new Promise(resolve => { const srv = http.createServer(app).listen(0, '127.0.0.1', () => resolve(srv)); });
        const served = url => new Promise((resolve, reject) => {
            http.get({ host: '127.0.0.1', port: gateServer.address().port, path: url }, res => {
                const chunks = [];
                res.on('data', c => chunks.push(c));
                res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], body: Buffer.concat(chunks) }));
            }).on('error', reject);
        });
        const assertServed = async (url, message) => {
            const r = await served(url);
            assert.equal(r.status, 200, `${message}: ${url} is served`);
            assert.match(String(r.type), /^image\/jpeg/, message);
            assert.ok(r.body.equals(fs.readFileSync(framePath(url))), `${message}: the stored JPEG`);
        };
        const folders = id => fs.existsSync(path.join(temp, String(id))) ? fs.readdirSync(path.join(temp, String(id))) : [];
        let beforeAddHook = null, afterAddHook = null, addFault = null;
        db.addStreamMemory = async (args) => {
            if (beforeAddHook && String(args.stream_id) === String(beforeAddHook.id)) {
                const hook = beforeAddHook;
                beforeAddHook = null;
                await hook.run(args);
            }
            if (addFault && String(args.stream_id) === String(addFault.id)) {
                const fault = addFault;
                addFault = null;
                return await fault.run(args);
            }
            const saved = await actualAddMemory(args);
            if (afterAddHook && String(args.stream_id) === String(afterAddHook.id)) {
                const hook = afterAddHook;
                afterAddHook = null;
                await hook.run(saved);
            }
            return saved;
        };
        async function withBeforeAdd(id, run, fn) {
            beforeAddHook = { id, run };
            try { return await fn(); } finally { beforeAddHook = null; }
        }

        const job = require('../server/ai/stream-memory-job');
        const sceneMoments = require('../server/ai/viewers/scene-moments');
        await db.run("INSERT INTO users (id,username,password_hash) OVERRIDING SYSTEM VALUE VALUES (4410,'scene-writer-fixture','x')");
        await db.run("INSERT INTO channels (user_id, ai_derivation_enabled) VALUES (4410,1)");
        // A capture also needs its stream's current publication (stream-memory-job _publicationGuard, #1659): media has
        // reached ingest (media_seen_at) and the caller's snapshot names the part's start, as a queued task's row does.
        const started = new Map(), slotOf = new Map();
        await db.run("INSERT INTO streams (id,user_id,is_live,started_at,media_seen_at) OVERRIDING SYSTEM VALUE SELECT i,4410,1,?,? FROM generate_series(4411,4440) i", [iso(now - 60000), iso(now - 60000)]);
        for (let id = 4411; id <= 4440; id++) started.set(id, iso(now - 60000));
        const stream = id => ({ id, user_id: 4410, is_live: 1, started_at: started.get(id), ...(slotOf.has(id) ? { managed_stream_id: slotOf.get(id) } : {}) });
        const stop = async id => await db.run('UPDATE streams SET is_live=0, ended_at=? WHERE id=?', [iso(now), id]);
        const memoryCount = async id => Number((await db.get('SELECT COUNT(*) AS n FROM stream_memories WHERE stream_id = ?', [id])).n);
        const memoryNamed = async (id, description) => Number((await db.get('SELECT COUNT(*) AS n FROM stream_memories WHERE stream_id = ? AND description = ?', [id, description])).n);
        const downstream = () => ({ titleFrames, labelCalls, pasteCalls, summaryCalls });
        async function queueTick(snapshot) {
            const original = db.getLiveStreams;
            db.getLiveStreams = async () => [snapshot];
            queued.length = 0;
            try { await job.tick(); } finally { db.getLiveStreams = original; }
            assert.equal(queued.length, 1, 'tick queues exactly one capture');
            return queued.shift();
        }
        const assertNoNewDownstream = (before, message) => {
            assert.deepEqual(downstream(), before, message);
        };

        assert.equal(await job.captureMemoryNow(stream(4411)), true);
        let latest = await db.getLatestLiveStreamMemory(4411, { nowMs: now });
        assert.deepEqual(JSON.parse(latest.tags), ['legacy']);
        assert.deepEqual(JSON.parse(latest.scene_tags), [...full].sort());
        assert.equal(latest.captured_at, iso(now));
        assert.equal(Number(latest.scene_broadcast_id), 4411);
        assert.ok(latest.thumbnail_url?.startsWith('/data/ai-moments/4411/'));
        assert.equal((await sharp(framePath(latest.thumbnail_url)).metadata()).format, 'jpeg');
        assert.match(path.basename(latest.thumbnail_url), /^\d+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jpg$/, 'one name per capture');
        await assertServed(latest.thumbnail_url, 'a periodic capture\'s frame');
        assert.deepEqual(folders(4411), [path.basename(latest.thumbnail_url)], 'commit leaves only its completed JPEG');
        const firstFrame = latest.thumbnail_url;
        const firstBytes = fs.readFileSync(framePath(firstFrame));
        assert.equal(await job.captureMemoryNow(stream(4411)), false, 'same moment cannot publish a duplicate frame');
        assert.deepEqual(folders(4411), [path.basename(firstFrame)], 'duplicate cleanup removes only its private staging');
        assert.deepEqual(fs.readFileSync(framePath(firstFrame)), firstBytes, 'stale cleanup preserves the valid JPEG');

        // A live part whose recording is private: its frame never reaches the vision run, so it makes no scene memory,
        // no frame file and nothing downstream; made public again, the next look goes as usual.
        privateRecordings.add(4418);
        const runsBefore = runs, privateDown = downstream();
        assert.equal(await job.captureMemoryNow(stream(4418)), false, 'a privately recorded live part is not looked at');
        assert.equal(runs, runsBefore, 'no vision run for a private recording');
        assert.equal(await memoryCount(4418), 0, 'and no scene memory');
        assert.deepEqual(folders(4418), [], 'and no frame file');
        assertNoNewDownstream(privateDown, 'a private recording feeds nothing downstream');
        privateRecordings.delete(4418);
        assert.equal(await job.captureMemoryNow(stream(4418)), true, 'public again: the frame goes');
        assert.equal(runs, runsBefore + 1);
        assert.equal((await db.getLatestLiveStreamMemory(4418, { nowMs: now })).source, 'live');

        now += 1500;
        assert.equal(await job.captureMemoryNow(stream(4411), { allowFfmpeg: false }), true);
        latest = await db.getLatestStreamMemory(4411);
        assert.equal(latest.source, 'cached');
        assert.equal(latest.scene_tags, null);
        assert.equal(latest.captured_at, null);

        // Full, valid empty, rejected malformed, and legacy outputs through the actual adapter, not copied normalization.
        for (const [metadata, expected] of [
            [{ scene_tags_status: 'valid', scene_tags: [] }, []],
            [{ scene_tags_status: 'valid', scene_tags: [long + 'B'] }, [long + 'B']],
            [{ scene_tags_status: 'valid', scene_tags: [{ label: 'bad' }] }, null],
            [{ scene_tags_status: 'valid', scene_tags: ['  '] }, null],
            [{ scene_tags_status: 'valid', scene_tags: '[]' }, null],
            [{ scene_tags_status: 'valid', scene_tags: null }, null],
            [{ scene_tags_status: 'missing', scene_tags: [] }, null],
            [{ scene_tags_status: 'truncated', scene_tags: ['clipped'] }, null],
            [{ scene_tags_status: 'malformed', scene_tags: null }, null],
            [{ scene_tags_status: 'future', scene_tags: [] }, null],
            [{ scene_tags: [] }, null],
            [{}, null],
        ]) {
            output = { description: 'Frame observation', tags: ['legacy'], ...metadata };
            const analyzed = await ai.analyzeStreamFrame(photo, null, { includeSceneTags: true });
            assert.deepEqual(analyzed.sceneTags, expected);
            assert.deepEqual(analyzed.tags, ['legacy']);
        }
        assert.equal(Object.hasOwn(await ai.analyzeStreamFrame(photo), 'sceneTags'), false, 'legacy callers keep their return shape');
        output = { description: 'Frame observation', tags: ['legacy'], scene_tags_status: 'valid', scene_tags: [] };

        // Periodic work queued against an active stream cannot start a capture after it stops.
        let before = { captures, runs };
        const stoppedTask = await queueTick(await db.getStreamById(4412));
        await stop(4412);
        assert.equal(await stoppedTask(), false);
        assert.deepEqual({ captures, runs }, before);
        assert.equal(await memoryCount(4412), 0);

        captureGate = { started: deferred(), release: deferred() };
        before = { captures, runs };
        const duringCapture = job.captureMemoryNow(stream(4413));
        await captureGate.started.promise;
        await stop(4413);
        captureGate.release.resolve();
        assert.equal(await duringCapture, false);
        assert.deepEqual({ captures, runs }, { captures: before.captures + 1, runs: before.runs });
        assert.equal(await memoryCount(4413), 0);
        captureGate = null;

        for (const [id, change] of [
            [4414, () => stop(4414)],
            [4415, () => db.run('UPDATE streams SET broadcast_id = 4419 WHERE id = 4415')],
            [4417, () => db.run('UPDATE streams SET started_at = ? WHERE id = 4417', [iso(now - 30000)])],
        ]) {
            const downBefore = downstream();
            inferenceGate = { started: deferred(), release: deferred() };
            const pending = job.captureMemoryNow(stream(id));
            await inferenceGate.started.promise;
            await change();
            inferenceGate.release.resolve();
            assert.equal(await pending, false);
            assert.equal(await memoryCount(id), 0);
            assertNoNewDownstream(downBefore, `stale inference ${id} must not invoke downstream`);
            inferenceGate = null;
        }

        // Consent changes during inference discard the old result, write nothing, and call nothing downstream.
        output = { description: 'Opted out during inference', tags: ['legacy'], scene_tags_status: 'valid', scene_tags: ['old-tag'], worthy: true, title: 'Old paste' };
        let downBefore = downstream();
        inferenceGate = { started: deferred(), release: deferred() };
        let pending = job.captureMemoryNow(stream(4416));
        await inferenceGate.started.promise;
        await db.updateChannel(4410, { ai_derivation_enabled: 0 });
        inferenceGate.release.resolve();
        assert.equal(await pending, false);
        inferenceGate = null;
        assert.equal(await memoryCount(4416), 0, 'opted-out delayed result writes zero rows');
        assertNoNewDownstream(downBefore, 'opted-out delayed result must not invoke downstream');
        await db.updateChannel(4410, { ai_derivation_enabled: 1 });
        assert.equal(await db.getLatestLiveStreamMemory(4416, { nowMs: now }), undefined);

        // Queued provisional captures are rejected when the row becomes a replacement broadcast/start
        // while the task waits in the queue.
        for (const [id, replacement] of [
            [4420, async () => await db.run('UPDATE streams SET broadcast_id = 4419, started_at = ? WHERE id = 4420', [iso(now - 30000)])],
            [4421, async () => await db.run('UPDATE streams SET started_at = ? WHERE id = 4421', [iso(now - 30000)])],
        ]) {
            const snapshot = await db.getStreamById(id);
            assert.equal(snapshot.broadcast_id, null, 'queued provisional row starts without an issued broadcast id');
            const task = await queueTick(snapshot);
            await replacement();
            const queuedBefore = { captures, runs };
            assert.equal(await task(), false);
            assert.deepEqual({ captures, runs }, queuedBefore, 'replacement broadcast/start must not capture');
            assert.equal(await memoryCount(id), 0);
        }

        // Ending the broadcast after the final check but before INSERT yields zero rows and no
        // titles, labels, summaries or live pastes.
        output = { description: 'Ended before insert', tags: ['legacy'], scene_tags_status: 'valid', scene_tags: ['late-tag'], worthy: true, title: 'Late paste' };
        downBefore = downstream();
        before = { captures, runs };
        let endedInsertUrl;
        const endedTask = await withBeforeAdd(4422, async args => {
            endedInsertUrl = args.thumbnail_url;
            const pending = folders(4422);
            assert.equal(pending.length, 1);
            assert.match(pending[0], /^\.frame-/);
            assert.equal(fs.statSync(path.join(temp, '4422', pending[0])).mode & 0o777, 0o700);
            assert.ok(fs.existsSync(path.join(temp, '4422', pending[0], 'frame.jpg')));
            await stop(4422);
        }, () => job.captureMemoryNow(stream(4422)));
        assert.equal(await endedTask, false);
        assert.equal(endedInsertUrl, null, 'the insert never names a frame whose JPEG does not exist yet');
        assert.deepEqual({ captures, runs }, { captures: before.captures + 1, runs: before.runs + 1 });
        assert.equal(await memoryCount(4422), 0, 'end before INSERT leaves zero rows');
        assert.equal(await memoryNamed(4422, 'Ended before insert'), 0);
        assert.ok(!fs.existsSync(path.join(temp, '4422')) || fs.readdirSync(path.join(temp, '4422')).length === 0,
            'a rejected INSERT leaves no publicly served frame');
        assertNoNewDownstream(downBefore, 'end before INSERT must not invoke downstream');

        // A replacement broadcast or replacement start between the final check and INSERT is also
        // refused atomically by the guarded insert (zero rows, no downstream).
        for (const [id, replacement] of [
            [4423, () => db.run('UPDATE streams SET broadcast_id = 4419 WHERE id = 4423')],
            [4424, () => db.run('UPDATE streams SET started_at = ? WHERE id = 4424', [iso(now - 30000)])],
        ]) {
            output = { description: `Replaced before insert ${id}`, tags: ['legacy'], scene_tags_status: 'valid', scene_tags: ['late-tag'], worthy: true, title: 'Late paste' };
            downBefore = downstream();
            const replacedTask = await withBeforeAdd(id, replacement, () => job.captureMemoryNow(stream(id)));
            assert.equal(await replacedTask, false);
            assert.equal(await memoryCount(id), 0, `replacement before INSERT ${id} leaves zero rows`);
            assertNoNewDownstream(downBefore, `replacement before INSERT ${id} must not invoke downstream`);
        }

        // Opt-out then opt-in in the tiny window after the final check but before INSERT changes the
        // consent generation; the guarded insert must discard the old inference result.
        output = { description: 'Consent changed before insert', tags: ['legacy'], scene_tags_status: 'valid', scene_tags: ['late-tag'], worthy: true, title: 'Late paste' };
        downBefore = downstream();
        const consentRace = await withBeforeAdd(4425, async () => {
            await db.updateChannel(4410, { ai_derivation_enabled: 0 });
            await db.updateChannel(4410, { ai_derivation_enabled: 1 });
        }, () => job.captureMemoryNow(stream(4425)));
        assert.equal(await consentRace, false);
        assert.equal(await memoryCount(4425), 0, 'consent generation change before INSERT leaves zero rows');
        assertNoNewDownstream(downBefore, 'consent generation change before INSERT must not invoke downstream');

        // End-to-end opt-out then opt-in during inference with the real scene-moment producer:
        // re-enabling baselines again without emitting the delayed pre-opt-out tags/scene.
        now += 10000;
        output = { description: 'Consent baseline', tags: ['legacy'], scene_tags_status: 'valid', scene_tags: ['baseline-tag'] };
        assert.equal(await job.captureMemoryNow(stream(4426)), true);
        const consentSource = sceneMoments.createSceneMomentSource({ now: () => now });
        assert.equal(await consentSource.poll({ id: 4426, is_live: 1 }), null, 'first poll is the baseline');
        const baselineSnapshot = consentSource.snapshot(4426);
        assert.equal(baselineSnapshot.description, 'Consent baseline');
        assert.deepEqual(baselineSnapshot.tags, ['baseline-tag']);

        now += 10000;
        output = { description: 'Delayed pre-optout scene', tags: ['legacy'], scene_tags_status: 'valid', scene_tags: ['old-tag'], worthy: true, title: 'Delayed paste' };
        downBefore = downstream();
        inferenceGate = { started: deferred(), release: deferred() };
        pending = job.captureMemoryNow(stream(4426));
        await inferenceGate.started.promise;
        const genBefore = Number((await db.getCurrentSceneStream(4426)).ai_derivation_generation);
        await db.updateChannel(4410, { ai_derivation_enabled: 0 });
        const genOff = Number((await db.getCurrentSceneStream(4426)).ai_derivation_generation);
        assert.ok(genOff > genBefore, 'opt-out bumps consent generation');
        assert.equal(await consentSource.poll({ id: 4426, is_live: 1 }), null, 'opted-out poll clears state');
        assert.equal(consentSource.snapshot(4426), null);
        await db.updateChannel(4410, { ai_derivation_enabled: 1 });
        const genOn = Number((await db.getCurrentSceneStream(4426)).ai_derivation_generation);
        assert.ok(genOn > genOff, 'opt-in bumps consent generation again');
        assert.equal(await consentSource.poll({ id: 4426, is_live: 1 }), null, 're-enabled stream starts a fresh baseline');
        assert.equal(consentSource.snapshot(4426).description, 'Consent baseline');
        inferenceGate.release.resolve();
        inferenceGate = null;
        assert.equal(await pending, false, 'delayed opt-out/opt-in inference is discarded');
        assert.equal(await memoryCount(4426), 1, 'no stale row is written after opt-out then opt-in');
        assert.equal(await memoryNamed(4426, 'Delayed pre-optout scene'), 0);
        assertNoNewDownstream(downBefore, 'delayed opt-out/opt-in inference must not invoke downstream');
        assert.equal(await consentSource.poll({ id: 4426, is_live: 1 }), null, 'no scene is emitted by the discarded result');
        assert.deepEqual(consentSource.snapshot(4426), baselineSnapshot, 'baseline is not replaced by old tags');

        now += 10000;
        output = { description: 'Post-optin scene', tags: ['legacy'], scene_tags_status: 'valid', scene_tags: ['new-tag'] };
        assert.equal(await job.captureMemoryNow(stream(4426)), true);
        assert.equal(await memoryCount(4426), 2);
        const postConsent = await consentSource.poll({ id: 4426, is_live: 1 });
        assert.ok(postConsent, 'a post-consent live observation emits normally');
        assert.equal(postConsent.text, 'Post-optin scene');
        assert.deepEqual(postConsent.tags, ['new-tag']);
        assert.equal(postConsent.at, now);
        // A memory valid at its own commit is kept, but later loss of eligibility still
        // prevents the resulting JPEG from becoming public.
        const slot = await db.get("INSERT INTO managed_streams (user_id, slug, stream_key) VALUES (4410, 'frame-handoff-slot', 'inert-frame-handoff') RETURNING id");
        await db.run('UPDATE streams SET managed_stream_id = ? WHERE id = ?', [slot.id, 4434]);
        slotOf.set(4434, slot.id);
        const successor = (await db.createStream({ user_id: 4410, managed_stream_id: slot.id, protocol: 'rtmp', awaitOpenrePublication: true })).lastInsertRowid;
        for (const [id, change] of [
            [4430, () => stop(4430)],
            [4431, () => db.updateChannel(4410, { ai_derivation_enabled: 0 })],
            [4432, async () => { await db.updateChannel(4410, { ai_derivation_enabled: 0 }); await db.updateChannel(4410, { ai_derivation_enabled: 1 }); }],
            [4433, () => db.run('UPDATE streams SET broadcast_id = 4419 WHERE id = 4433')],
            [4434, () => db.noteStreamMedia(successor)],
            [4435, () => db.run('UPDATE streams SET started_at = ? WHERE id = 4435', [iso(now - 30000)])],
        ]) {
            now += 10000;
            await db.updateChannel(4410, { ai_derivation_enabled: 1 });
            afterAddHook = { id, run: async saved => { assert.equal(Number(saved.changes), 1); await change(); } };
            assert.equal(await job.captureMemoryNow(stream(id)), true);
            assert.equal(await memoryCount(id), 1, 'a legitimately earlier memory remains');
            assert.equal((await db.getLatestStreamMemory(id)).thumbnail_url, null);
            assert.deepEqual(folders(id), [], 'loss after commit still prevents any public frame');
            assert.equal(pasteCalls, 0);
        }

        // The handoff names the frame and renames it in one transaction. A lost acknowledgement
        // after it committed keeps the JPEG the row now names.
        now += 10000;
        const frameTx = db.tx;
        afterAddHook = { id: 4436, run: async () => {
            db.tx = async fn => {
                await frameTx(fn);
                throw new Error('fixture: frame handoff acknowledgement unavailable');
            };
        } };
        try {
            assert.equal(await job.captureMemoryNow(stream(4436)), true);
        } finally { db.tx = frameTx; }
        const arrived = await db.getLatestStreamMemory(4436);
        assert.ok(arrived.thumbnail_url);
        assert.equal((await sharp(framePath(arrived.thumbnail_url)).metadata()).format, 'jpeg');
        assert.deepEqual(folders(4436), [path.basename(arrived.thumbnail_url)]);

        // Every frame URL a stored memory returns (Home reads getLatestStreamMemory's thumbnail_url)
        // resolves to a JPEG, and no other public file is left behind.
        const assertFramesResolve = async (id, message) => {
            const named = [];
            for (const row of await db.getStreamMemories(id)) {
                if (row.thumbnail_url == null) continue;
                assert.ok(row.thumbnail_url.startsWith(`/data/ai-moments/${id}/`), `${message}: ${row.thumbnail_url}`);
                assert.ok(fs.existsSync(framePath(row.thumbnail_url)), `${message}: ${row.thumbnail_url} has its JPEG`);
                assert.equal((await sharp(framePath(row.thumbnail_url)).metadata()).format, 'jpeg', message);
                await assertServed(row.thumbnail_url, message);
                named.push(path.basename(row.thumbnail_url));
            }
            assert.deepEqual(folders(id).sort(), named.sort(), `${message}: only named JPEGs are public`);
            return named;
        };

        // The INSERT truly rolls back: nothing is stored, nothing is public, and a retry at the
        // same offset stores the moment with its JPEG.
        now += 10000;
        output = { description: 'Insert rolled back', tags: ['legacy'], scene_tags_status: 'valid', scene_tags: ['rollback-tag'] };
        addFault = { id: 4437, run: async args => await db.tx(async () => {
            assert.equal(Number((await actualAddMemory(args)).changes), 1);
            throw new Error('fixture: insert rolled back');
        }) };
        assert.equal(await job.captureMemoryNow(stream(4437)), false, 'a rolled-back insert reports failure');
        assert.equal(addFault, null, 'the rollback fault ran');
        assert.equal(await memoryCount(4437), 0, 'the rollback stored nothing');
        assert.deepEqual(await assertFramesResolve(4437, 'after a rolled-back insert'), []);
        assert.equal(await job.captureMemoryNow(stream(4437)), true, 'the same-offset retry stores the moment');
        assert.equal(await memoryCount(4437), 1);
        assert.equal((await assertFramesResolve(4437, 'retry after a rolled-back insert')).length, 1, 'the retry publishes its JPEG');

        // The INSERT commits but its acknowledgement is lost. The committed row must not name the
        // discarded staged frame, and the same-offset retry (a duplicate) must not leave one either.
        now += 10000;
        output = { description: 'Insert reply lost', tags: ['legacy'], scene_tags_status: 'valid', scene_tags: ['lost-tag'] };
        downBefore = downstream();
        addFault = { id: 4438, run: async args => {
            assert.equal(Number((await actualAddMemory(args)).changes), 1);
            throw new Error('fixture: insert acknowledgement lost');
        } };
        assert.equal(await job.captureMemoryNow(stream(4438)), false, 'an unacknowledged insert reports failure');
        assert.equal(addFault, null, 'the lost-reply fault ran');
        assert.equal(await memoryNamed(4438, 'Insert reply lost'), 1, 'the insert did commit');
        await assertFramesResolve(4438, 'after an insert whose reply was lost');
        assert.equal(await job.captureMemoryNow(stream(4438)), false, 'the same-offset retry is a duplicate');
        assert.equal(await memoryCount(4438), 1);
        await assertFramesResolve(4438, 'retry after an insert whose reply was lost');
        const lostLatest = await db.getLatestStreamMemory(4438);
        assert.equal(lostLatest.thumbnail_url, null, 'the committed moment keeps its fallback image, not a dead URL');
        assertNoNewDownstream(downBefore, 'an unacknowledged insert and its duplicate retry invoke nothing downstream');

        // The frame handoff truly rolls back after the rename: the row keeps its fallback and the
        // renamed JPEG, which nothing names, is removed again.
        now += 10000;
        output = { description: 'Handoff rolled back', tags: ['legacy'], scene_tags_status: 'valid', scene_tags: [] };
        let handoffRolledBack = false;
        afterAddHook = { id: 4439, run: async () => {
            db.tx = async (fn, opts) => await frameTx(async (...a) => {
                await fn(...a);
                handoffRolledBack = true;
                throw new Error('fixture: frame handoff rolled back');
            }, opts);
        } };
        try {
            assert.equal(await job.captureMemoryNow(stream(4439)), true, 'the committed memory still counts');
        } finally { db.tx = frameTx; }
        assert.ok(handoffRolledBack, 'the handoff fault ran');
        assert.equal((await db.getLatestStreamMemory(4439)).thumbnail_url, null);
        assert.deepEqual(await assertFramesResolve(4439, 'after a rolled-back handoff'), [], 'no orphaned public JPEG');

        // Unknown handoff, late commit: the caller hears the handoff failed while its COMMIT is
        // still in flight. A reader on another connection sees only committed data (the row has no
        // URL yet) and the transaction as in progress; the COMMIT lands right after that read. The
        // JPEG the row then names must still exist.
        now += 10000;
        output = { description: 'Handoff commits late', tags: ['legacy'], scene_tags_status: 'valid', scene_tags: [] };
        const actualGet = db.get;
        let lateCommit = null, settlementReads = 0;
        afterAddHook = { id: 4440, run: async () => {
            db.tx = (fn, opts) => new Promise((_, rejectCaller) => {
                const gate = deferred();
                lateCommit = frameTx(async t => {
                    const out = await fn(t);
                    db.get = async (sql, params = []) => {
                        db.get = actualGet;
                        settlementReads++;
                        await t.query('SAVEPOINT other_reader');
                        let row;
                        try {
                            await t.query('UPDATE stream_memories SET thumbnail_url = NULL WHERE stream_id = 4440');
                            row = await t.prepare(sql).get(...params);
                        } finally { await t.query('ROLLBACK TO SAVEPOINT other_reader'); }
                        gate.resolve();
                        await lateCommit;
                        return row;
                    };
                    rejectCaller(new Error('fixture: frame handoff outcome unknown'));
                    await gate.promise;
                    return out;
                }, opts);
            });
        } };
        try {
            assert.equal(await job.captureMemoryNow(stream(4440)), true, 'the committed memory still counts');
        } finally { db.tx = frameTx; db.get = actualGet; }
        assert.ok(lateCommit, 'the late-commit fault ran');
        assert.equal(settlementReads, 1, 'the outcome was checked once, before the late COMMIT');
        assert.ok((await db.getLatestStreamMemory(4440)).thumbnail_url, 'the late COMMIT named the frame');
        assert.equal((await assertFramesResolve(4440, 'after a late-committing handoff')).length, 1, 'the named JPEG exists');

        // A worthy frame can still commit, but the former feature flag cannot resurrect
        // the unsafe automatic Paste send or retry under either consent state.
        await db.setSetting('ai_live_pastes_enabled', 'true');
        for (const [id, enabled] of [[4427, 1], [4428, 0], [4429, 1]]) {
            now += 10000;
            await db.updateChannel(4410, { ai_derivation_enabled: enabled });
            const description = 'Worthy frame ' + id;
            output = { description, tags: ['legacy'], scene_tags_status: 'valid', scene_tags: [], worthy: true, title: 'Worthy moment' };
            // An opted-out channel is no AI publication (#1659): its frame is not looked at, so nothing is stored.
            assert.equal(await job.captureMemoryNow(stream(id)), enabled === 1);
            assert.equal(await memoryNamed(id, description), enabled);
            assert.equal(pasteCalls, 0, 'no automatic send or retry even with the old setting enabled');
            if (enabled) {
                const memory = await db.getLatestStreamMemory(id);
                assert.equal((await sharp(framePath(memory.thumbnail_url)).metadata()).format, 'jpeg');
            } else {
                assert.deepEqual(folders(id), [], 'an opted-out channel keeps no frame, staged or public');
            }
        }

        // Unlisted slots (migration 0078): no AI looks at them. A caller's snapshot without the switch (a queued task,
        // an AI viewer's worker) is not trusted: the part read before the grab refuses, and a slot made unlisted while
        // the vision call ran stores nothing.
        await db.run("INSERT INTO managed_streams (id, user_id, slug, stream_key) OVERRIDING SYSTEM VALUE VALUES (44410, 4410, 'scene-writer-unlisted', 'scene-writer-unlisted-key')");
        await db.run("INSERT INTO streams (id,user_id,managed_stream_id,is_live,started_at,media_seen_at) OVERRIDING SYSTEM VALUE VALUES (4441,4410,44410,1,?,?)", [iso(now - 60000), iso(now - 60000)]);
        started.set(4441, iso(now - 60000)); slotOf.set(4441, 44410);
        await db.run('UPDATE managed_streams SET unlisted = true WHERE id = 44410');
        now += 10000;
        output = { description: 'Unlisted frame', tags: [], scene_tags_status: 'valid', scene_tags: [] };
        const unlistedBefore = { captures, runs };
        assert.equal(await job.captureMemoryNow(stream(4441)), false, 'an unlisted slot is not looked at');
        assert.deepEqual({ captures, runs }, unlistedBefore, 'no frame grab and no vision call for an unlisted slot');
        assert.equal(await memoryCount(4441), 0);
        await db.run('UPDATE managed_streams SET unlisted = false WHERE id = 44410');
        inferenceGate = { started: deferred(), release: deferred() };
        pending = job.captureMemoryNow(stream(4441));
        await inferenceGate.started.promise;
        await db.run('UPDATE managed_streams SET unlisted = true WHERE id = 44410');
        inferenceGate.release.resolve();
        assert.equal(await pending, false, 'made unlisted during the vision call: the capture is refused');
        inferenceGate = null;
        assert.equal(await memoryCount(4441), 0, 'nothing of it is stored');
        assert.deepEqual(folders(4441), [], 'and no frame of it is kept');
        await db.run('UPDATE managed_streams SET unlisted = false WHERE id = 44410');
        now += 10000;
        assert.equal(await job.captureMemoryNow(stream(4441)), true, 'listed again, the slot is looked at');
        assert.equal(await memoryCount(4441), 1);

        console.log('OK actual scene adapter/writer: tags, cached observation, queued/stopped/rebound, consent generation and atomic replacement/end fences');
    } finally {
        if (gateServer) await new Promise(resolve => gateServer.close(resolve));
        Date.now = actualNow;
        Object.assign(aiService, saved);
        ai.summarizeStreamMemories = actualSummarize;
        db.inferStreamContentLabels = actualInferLabels;
        db.addStreamMemory = actualAddMemory;
        fs.rmSync(temp, { recursive: true, force: true });
    }
})().catch(err => { console.error(err); process.exit(1); });

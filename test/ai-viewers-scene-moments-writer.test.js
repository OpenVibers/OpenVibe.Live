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
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'live-scene-writer-'));
    process.env.AI_MOMENTS_PATH = temp;
    let now = Date.UTC(2026, 11, 20, 12), captures = 0, runs = 0, captureGate, inferenceGate;
    const iso = ms => new Date(ms).toISOString();
    const actualNow = Date.now;
    const saved = { ...aiService };
    const actualSummarize = ai.summarizeStreamMemories;
    const actualInferLabels = db.inferStreamContentLabels;
    const actualAddMemory = db.addStreamMemory;
    Date.now = () => now;
    try {
        // Large enough (>2000 bytes) to pass the live-paste buffer check and reach the paste publication path.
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
        stubModule('../server/ai/moment-registry', {
            lastOfKind: async () => null,
            usedReason: async () => null,
            record: async () => {},
        });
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

        let beforeAddHook = null;
        db.addStreamMemory = async (args) => {
            if (beforeAddHook && String(args.stream_id) === String(beforeAddHook.id)) {
                const hook = beforeAddHook;
                beforeAddHook = null;
                await hook.run(args);
            }
            return await actualAddMemory(args);
        };
        async function withBeforeAdd(id, run, fn) {
            beforeAddHook = { id, run };
            try { return await fn(); } finally { beforeAddHook = null; }
        }

        const job = require('../server/ai/stream-memory-job');
        const sceneMoments = require('../server/ai/viewers/scene-moments');
        await db.run("INSERT INTO users (id,username,password_hash) OVERRIDING SYSTEM VALUE VALUES (4410,'scene-writer-fixture','x')");
        await db.run("INSERT INTO channels (user_id, ai_derivation_enabled) VALUES (4410,1)");
        await db.run("INSERT INTO streams (id,user_id,is_live,started_at) OVERRIDING SYSTEM VALUE SELECT i,4410,1,? FROM generate_series(4411,4440) i", [iso(now - 60000)]);
        const stream = id => ({ id, user_id: 4410, is_live: 1 });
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
            const analyzed = await ai.analyzeStreamFrame(photo, { includeSceneTags: true });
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
        const endedTask = await withBeforeAdd(4422, async () => { await stop(4422); }, () => job.captureMemoryNow(stream(4422)));
        assert.equal(await endedTask, false);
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
        // A valid committed memory still cannot publish its live paste after End, broadcast replacement or
        // opt-out while a paste lookup waits.
        const registry = require('../server/ai/moment-registry');
        const origLast = registry.lastOfKind;
        const origUsed = registry.usedReason;
        try {
            for (const [id, change, label] of [
                [4427, async () => { await stop(4427); }, 'End'],
                [4428, async () => { await db.updateChannel(4410, { ai_derivation_enabled: 0 }); }, 'opt-out'],
                [4429, async () => { await db.run('UPDATE streams SET broadcast_id = 4419 WHERE id = 4429'); }, 'broadcast replacement'],
            ]) {
                now += 10000;
                await db.updateChannel(4410, { ai_derivation_enabled: 1 });
                output = { description: `Paste lookup ${label} fence`, tags: ['legacy'], scene_tags_status: 'valid', scene_tags: ['gate-tag'], worthy: true, title: 'Gated paste' };
                const gate = { started: deferred(), release: deferred(), armed: true };
                registry.lastOfKind = async (kind, opts) => {
                    if (gate.armed && opts && Number(opts.stream_id) === id) {
                        gate.armed = false;
                        gate.started.resolve();
                        await gate.release.promise;
                    }
                    return null;
                };
                registry.usedReason = async () => null;
                const beforePaste = pasteCalls;
                const pendingPaste = job.captureMemoryNow(stream(id));
                await gate.started.promise;
                await change();
                gate.release.resolve();
                assert.equal(await pendingPaste, true, `${label}: the memory row itself committed before the change`);
                assert.equal(pasteCalls, beforePaste, `${label}: a change while a paste lookup waits cancels the paste`);
                assert.equal(await memoryNamed(id, `Paste lookup ${label} fence`), 1, `${label}: the committed memory remains`);
            }
        } finally {
            registry.lastOfKind = origLast;
            registry.usedReason = origUsed;
            await db.updateChannel(4410, { ai_derivation_enabled: 1 });
        }

        console.log('OK actual scene adapter/writer: tags, cached observation, queued/stopped/rebound, consent generation and atomic replacement/end fences');
    } finally {
        Date.now = actualNow;
        Object.assign(aiService, saved);
        ai.summarizeStreamMemories = actualSummarize;
        db.inferStreamContentLabels = actualInferLabels;
        db.addStreamMemory = actualAddMemory;
        fs.rmSync(temp, { recursive: true, force: true });
    }
})().catch(err => { console.error(err); process.exit(1); });

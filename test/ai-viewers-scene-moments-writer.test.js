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
    Date.now = () => now;
    try {
        const photo = await sharp({ create: { width: 80, height: 60, channels: 3, background: '#587' } }).jpeg().toBuffer();
        const thumb = path.join(temp, 'fixture.jpg');
        fs.writeFileSync(thumb, photo);
        const queued = [];
        stubModule('../server/utils/limit', () => ({ run: async fn => { queued.push(fn); } }));
        stubModule('../server/ai/stream-vision', { captureFrame: async () => {
            captures++;
            if (captureGate) { captureGate.started.resolve(); await captureGate.release.promise; }
            return photo;
        } });
        stubModule('../server/media-proxy/live-thumbs', { getStreamThumbnailState: async () => ({ filePath: thumb }) });
        stubModule('../server/streaming/auto-title-sources', { enabled: () => false });
        stubModule('../server/ai/timeline-job', { timelineEnabled: async () => false });
        llm.isEnabled = async () => true;
        ai.streamMemoryEnabled = async () => true;
        ai.captureIntervalSec = async () => 30;
        ai.withinBudget = async () => true;
        ai.transcriptionEnabled = async () => false;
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
        const job = require('../server/ai/stream-memory-job');
        await db.run("INSERT INTO users (id,username,password_hash) OVERRIDING SYSTEM VALUE VALUES (4410,'scene-writer-fixture','x')");
        await db.run("INSERT INTO channels (user_id, ai_derivation_enabled) VALUES (4410,1)");
        await db.run("INSERT INTO streams (id,user_id,is_live,started_at) OVERRIDING SYSTEM VALUE SELECT i,4410,1,? FROM generate_series(4411,4419) i", [iso(now - 60000)]);
        const stream = id => ({ id, user_id: 4410, is_live: 1 });
        const stop = async id => await db.run('UPDATE streams SET is_live=0, ended_at=? WHERE id=?', [iso(now), id]);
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
        output = {description:'Frame observation',tags:['legacy'],scene_tags_status:'valid',scene_tags:[]};

        // Periodic work queued against an active stream cannot start a capture after it stops.
        const getStreams = db.getLiveStreams;
        db.getLiveStreams = async () => [stream(4412)];
        try { await job.tick(); } finally { db.getLiveStreams = getStreams; }
        assert.equal(queued.length, 1);
        await stop(4412);
        let before = { captures, runs };
        assert.equal(await queued[0](), false);
        assert.deepEqual({captures,runs}, before);
        assert.equal(await db.getLatestStreamMemory(4412), undefined);

        captureGate = { started: deferred(), release: deferred() };
        before = { captures, runs };
        const duringCapture = job.captureMemoryNow(stream(4413));
        await captureGate.started.promise;
        await stop(4413);
        captureGate.release.resolve();
        assert.equal(await duringCapture, false);
        assert.deepEqual({captures,runs}, {captures:before.captures+1,runs:before.runs});
        assert.equal(await db.getLatestStreamMemory(4413), undefined);
        captureGate = null;

        for (const [id, change] of [
            [4414, () => stop(4414)],
            [4415, () => db.run('UPDATE streams SET broadcast_id = 4419 WHERE id = 4415')],
        ]) {
            inferenceGate = { started: deferred(), release: deferred() };
            const pending = job.captureMemoryNow(stream(id));
            await inferenceGate.started.promise;
            await change();
            inferenceGate.release.resolve();
            assert.equal(await pending, false);
            assert.equal(await db.getLatestStreamMemory(id), undefined);
            inferenceGate = null;
        }

        // Consent changes cannot turn an old recorded result into fresh scene evidence after re-enable.
        inferenceGate = {started:deferred(),release:deferred()};
        const pending = job.captureMemoryNow(stream(4416));
        await inferenceGate.started.promise;
        await db.run('UPDATE channels SET ai_derivation_enabled=0 WHERE user_id=4410');
        inferenceGate.release.resolve();
        assert.equal(await pending, true);
        inferenceGate = null;
        assert.equal((await db.getLatestStreamMemory(4416)).scene_tags, null);
        await db.run('UPDATE channels SET ai_derivation_enabled=1 WHERE user_id=4410');
        assert.equal(await db.getLatestLiveStreamMemory(4416,{nowMs:now}), undefined);
        console.log('OK actual scene adapter/writer: full vs legacy/empty/malformed tags, cached observation, queued/stopped/rebound/opt-out');
    } finally {
        Date.now = actualNow;
        Object.assign(aiService, saved);
        fs.rmSync(temp,{recursive:true,force:true});
    }
})().catch(err => { console.error(err); process.exit(1); });

'use strict';

// Exercise real publication rows and shared memory/thread persistence in both test stores.
// Frames are ordinary generated color swatches and no network/model process is invoked.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const express = require('express');
process.env.NODE_ENV = 'test';
const spool = fs.mkdtempSync(path.join(os.tmpdir(), 'live-publication-fence-'));
process.env.AI_MOMENTS_PATH = spool;

const db = require('../server/db/database');
const ai = require('../server/ai/ai-analysis');
const vision = require('../server/ai/stream-vision');
const timeline = require('../server/ai/timeline-job');
const job = require('../server/ai/stream-memory-job');
const mode = process.argv[2];
let server;

async function main() {
    await db.initDb();
    const raw = db.getDb();
    const owner = 701;
    const other = 702;
    const addOwner = async (id, name) => {
        await raw.prepare("INSERT INTO users (id,username,display_name,email,password_hash,role) OVERRIDING SYSTEM VALUE VALUES (?,?,?,?,?, 'streamer')")
            .run(id, name, name, `${name}@local.test`, 'x');
        await db.ensureChannel(id);
    };
    await addOwner(owner, 'color');
    await addOwner(other, 'other');
    const start = async (id, publish = true) => {
        const ch = await db.getChannelByUserId(id);
        const sid = Number((await db.createStream({user_id:id,channel_id:ch.id,title:'Squares',protocol:'rtmp'})).lastInsertRowid);
        if (publish) await db.noteStreamMedia(sid);
        return await db.getStreamById(sid);
    };
    if (mode !== 'threads') {
        const app = express();
        // Frames also leave with a hidden recording (media-proxy/hidden-streams.js): this owner has none in Media.
        require('../server/media-client').listVods = async () => ({ vods: [] });
        app.use('/data/ai-moments', require('../server/ai/moment-frames').createRoutes({db, media:{}}));
        server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
        const request = (url, options) => fetch('http://127.0.0.1:' + server.address().port + url, options);
        const stream = await start(owner);
        const pending = await start(other, false);
        const positive = await sharp({create:{width:64,height:64,channels:3,background:'red'}}).png().toBuffer();
        const second = await sharp({create:{width:64,height:64,channels:3,background:'blue'}}).png().toBuffer();
        let frame = positive, analyzed = 0;
        ai.streamMemoryEnabled = async () => true;
        ai.transcriptionEnabled = async () => false;
        ai.analyzeStreamFrame = async () => { analyzed++; return { description:'A colored square', tags:[] }; };
        timeline.timelineEnabled = async () => false;
        vision.captureFrame = async () => frame;
        const originalNow = Date.now, originalAdd = db.addStreamMemory;
        const started = String(stream.started_at);
        let clock = Date.parse(started.includes('T') ? started : started.replace(' ', 'T') + 'Z') + 3000;
        Date.now = () => clock;
        const dir = path.join(spool, String(stream.id));
        const rows = () => db.getStreamMemories(stream.id);
        const publicFiles = () => fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => !f.startsWith('.')) : [];
        try {
            assert.equal(await job.captureMemoryNow(stream), true);
            const prior = (await rows())[0];
            assert.ok(prior.thumbnail_url);
            const disk = path.join(dir, path.basename(prior.thumbnail_url));
            const bytes = fs.readFileSync(disk);
            frame = second;
            await job.captureMemoryNow(stream);
            assert.deepEqual(fs.readFileSync(disk), bytes, 'same-offset retry cannot delete or replace the winning image');
            assert.deepEqual((await rows()).map(r => r.id), [prior.id]);
            assert.deepEqual(publicFiles(), [path.basename(disk)]);

            // Main's #1655: the row is inserted without the frame's URL and names it only in the handoff transaction
            // that moves the finished JPEG into place (stream-memory-job _publishMomentFrame), so a stored URL always
            // names bytes that exist and prepared bytes are never public without a row naming them.
            const frameUrl = url => typeof url === 'string' && url.startsWith('/data/ai-moments/');
            clock += 1000;
            db.addStreamMemory = async (...args) => {
                assert.equal(frameUrl(args[0].thumbnail_url), false, 'the insert never names the staged frame');
                assert.equal(publicFiles().length, 1, 'prepared bytes are not public before the row');
                return await originalAdd(...args);
            };
            assert.equal(await job.captureMemoryNow(stream), true);
            assert.equal((await rows()).length, 2);
            assert.equal(publicFiles().length, 2);
            const named = (await rows()).find(row => row.id !== prior.id);
            assert.ok(frameUrl(named.thumbnail_url), 'the handoff names the frame once its JPEG is in place');
            const served = await request(named.thumbnail_url);
            assert.equal(served.status, 200, 'a reader of the committed pointer can fetch its JPEG');
            assert.equal(served.headers.get('cache-control'), 'private, no-store');
            assert.deepEqual(Buffer.from(await served.arrayBuffer()), fs.readFileSync(path.join(dir, path.basename(named.thumbnail_url))));

            clock += 1000;
            db.addStreamMemory = async () => { throw Error('ordinary fixture storage interruption'); };
            assert.equal(await job.captureMemoryNow(stream), false);
            assert.equal((await rows()).length, 2);
            assert.equal(fs.readdirSync(dir).length, 2, 'a failed write cleans staged bytes');

            clock += 1000;
            db.addStreamMemory = async (...args) => {
                await originalAdd(...args);
                throw Error('fixture lost commit reply');
            };
            assert.equal(await job.captureMemoryNow(stream), false, 'no write success claimed without the receipt');
            assert.equal((await rows()).length, 3);
            const lost = (await rows()).find(row => ![prior.id, named.id].includes(row.id));
            assert.equal(frameUrl(lost.thumbnail_url), false, 'a lost reply leaves a row that names no missing bytes');
            assert.equal(fs.readdirSync(dir).length, 2, 'and its staged bytes are gone');
            db.addStreamMemory = originalAdd;
            frame = positive;
            assert.equal(await job.captureMemoryNow(stream), false, 'the same offset cannot replace the committed row');
            assert.equal(publicFiles().length, 2);

            clock += 1000;
            db.addStreamMemory = async (...args) => {
                const receipt = await originalAdd(...args);
                if (receipt.changes) await raw.prepare('UPDATE channels SET ai_derivation_enabled = 0 WHERE user_id = ?').run(owner);
                return receipt;
            };
            // Valid at its commit, the memory is kept (main's #1655); the opt-out after it names no frame for it.
            assert.equal(await job.captureMemoryNow(stream), true);
            assert.equal((await rows()).length, 4);
            const refused = (await rows()).find(row => ![prior.id, named.id, lost.id].includes(row.id));
            assert.equal(frameUrl(refused.thumbnail_url), false, 'a denied handoff names no frame');
            assert.equal(fs.readdirSync(dir).length, 2, 'and keeps no bytes of it, staged or public');
            assert.equal((await request(named.thumbnail_url, {method:'HEAD'})).status, 404, 'current opt-out also gates existing frames');
            await raw.prepare('UPDATE channels SET ai_derivation_enabled = 1 WHERE user_id = ?').run(owner);
            db.addStreamMemory = originalAdd;
            const priorCalls = analyzed;
            for (const snapshot of [pending, { ...stream, id: 999999 }, { ...stream, user_id: other },
                { ...stream, broadcast_id: 999999 }, { ...stream, started_at: '2025-01-01 00:00:00' }]) {
                assert.equal(await job.captureMemoryNow(snapshot), false);
            }
            await db.endStream(stream.id, 'streamer');
            assert.equal(await job.captureMemoryNow(stream), false);
            assert.equal(analyzed, priorCalls, 'unpublished, absent, mismatched and ended streams do not invoke analysis');
        } finally {
            Date.now = originalNow;
            db.addStreamMemory = originalAdd;
        }
    }
    if (mode !== 'frames') {
        const latest = await start(owner), adjacent = await start(other);
        await raw.prepare("UPDATE streams SET started_at = datetime('now','-180 seconds') WHERE id = ?").run(latest.id);
        const stream = await db.getStreamById(latest.id);
        const scope = { streamId:stream.id, broadcastId:stream.broadcast_id, startedAt:stream.started_at };
        const add = async (s, id, turns = 0, old = false) => {
            const out = await db.createAiViewerThread({channel_user_id:id,stream_id:s.id,kind:'bot_viewer',participants:[],topic:'Color squares'});
            if (turns) await raw.prepare('UPDATE ai_viewer_threads SET turns = ? WHERE id = ?').run(turns,out.id);
            if (old) await raw.prepare("UPDATE ai_viewer_threads SET updated_at = datetime('now','-90 seconds') WHERE id = ?").run(out.id);
            return out;
        };
        const positive = await add(stream, owner);
        const wrong = await add(adjacent, other, 9);
        assert.equal((await db.closeAiViewerThread(wrong.id, owner, scope)).changes, 0);
        assert.equal((await db.closeAiViewerThread(positive.id, owner, { ...scope, startedAt:'2025-01-01 00:00:00' })).changes, 0);
        assert.equal((await db.closeAiViewerThread(positive.id, owner, scope)).changes, 1);
        let idle = await add(stream, owner, 0, true), turns = await add(stream, owner, 9);
        assert.equal(await db.closeStaleAiViewerThreads(owner, 45, 8, scope), 2);
        for (const t of [idle, turns]) assert.equal((await db.getAiViewerThread(t.id)).state, 'closed');
        const explicit = await add(stream, owner);
        idle = await add(stream, owner, 0, true); turns = await add(stream, owner, 9);
        await db.endStream(stream.id, 'streamer');
        assert.equal((await db.closeAiViewerThread(explicit.id, owner, scope)).changes, 0, 'end fences delayed explicit close');
        assert.equal(await db.closeStaleAiViewerThreads(owner, 45, 8, scope), 0, 'end fences delayed idle and turn-limit close');
        for (const t of [explicit, idle, turns, wrong]) assert.equal((await db.getAiViewerThread(t.id)).state, 'open');
    }
    console.log('✓ published frames, durable rollback and collision; current explicit/idle/turn thread fences');
}
main().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => { server?.close(); fs.rmSync(spool, { recursive:true, force:true }); });

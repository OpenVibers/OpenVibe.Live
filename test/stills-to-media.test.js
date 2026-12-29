'use strict';
/**
 * A finished recording part's stills become its recording's hover pictures in
 * Media (server/streaming/stills-to-media.js), against a fake Media + Network:
 *
 *   off      nothing is read or sent unless LIVE_STILLS_TO_MEDIA=1
 *   sheets   the part's sheets go with their layout (cols, rows, tiles with
 *            at_ms from the part's start); the tiles not yet on a sheet go as
 *            a last, shorter sheet; nothing new is written to disk
 *   restart  a new part's first still (which deletes the old part's files)
 *            comes after the old part's sheets were read
 *   send     POST /api/v1/live/vods/<vod>/sprite as Live's own app with its
 *            service token, never waited on by the caller
 *   retry    a refusal that may pass is tried again a few times, then
 *            forgotten; any other refusal is forgotten at once
 *   bounded  a part over the byte bound is not sent
 *   whole    only stills that cover the whole part go: a part nobody watched
 *            (one still), one whose oldest sheets fell off, one whose stills
 *            stop long before its end, a sheet that cannot be read, a tail
 *            that cannot be pressed: none of them is sent (Media makes its own)
 *   settled  a part Media reports ready while it is still active here
 *            (recorder.onVodSettled) hands its stills over too; a failed one not
 *
 *   node test/stills-to-media.test.js
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-stills-media-'));
process.env.DATA_DIR = tmp;
process.env.NODE_ENV = 'test';
delete process.env.LIVE_STILLS_TO_MEDIA;
delete process.env.LIVE_DRILL;

const seen = [];          // { url, auth, fields, files }
const answers = {};       // vod → [status, ...] (last one repeats)
const waiters = [];
const fake = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
        if (req.url === '/oauth/token') {
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ access_token: 'tok', token_type: 'Bearer', expires_in: 3600 }));
        }
        const m = /^\/api\/v1\/live\/vods\/([^/]+)\/sprite$/.exec(req.url);
        if (!m || req.method !== 'POST') { res.writeHead(404); return res.end(); }
        const form = await new Response(Buffer.concat(chunks), { headers: { 'content-type': req.headers['content-type'] } }).formData();
        const files = [];
        for (const f of form.getAll('sheet')) files.push(Buffer.from(await f.arrayBuffer()));
        seen.push({ vod: m[1], auth: req.headers.authorization, fields: [...new Set([...form.keys()])].sort(), layout: JSON.parse(form.get('layout')), files });
        const list = answers[m[1]] || [201];
        const status = list.length > 1 ? list.shift() : list[0];
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(status < 300 ? { ok: true } : { error: 'no' }));
        for (const w of waiters.splice(0)) w();
    });
});

const triesOf = (vod) => seen.filter((s) => s.vod === vod).length;
function until(vod, n) {
    return new Promise((resolve, reject) => {
        const give = setTimeout(() => reject(new Error(`Media saw ${triesOf(vod)} of ${n} tries for ${vod}`)), 5000);
        const check = () => { if (triesOf(vod) >= n) { clearTimeout(give); resolve(); } else waiters.push(check); };
        check();
    });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    await new Promise((r) => fake.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${fake.address().port}`;
    process.env.MEDIA_URL = base;
    process.env.MEDIA_APP_ID = 'live';
    process.env.OV_NETWORK_INTERNAL_URL = base;
    process.env.OV_OAUTH_CLIENT_ID = 'live';
    process.env.OV_OAUTH_CLIENT_SECRET = 'fake-test-value';
    const frames = require('../server/streaming/live-dvr-frames');
    const stills = require('../server/streaming/stills-to-media');
    const sharp = require('sharp');
    try {
        const src = path.join(tmp, 'src.jpg');
        await sharp({ create: { width: 640, height: 360, channels: 3, background: { r: 200, g: 40, b: 40 } } }).jpeg().toFile(src);
        frames.config.sheetCols = 2; frames.config.sheetRows = 2;   // 4 tiles a sheet here
        const T0 = Date.now() - 30 * 60 * 1000;
        const note = (sid, vod, at) => frames.noteThumbnail(sid, src, { vodId: vod, partStartMs: T0, now: T0 + at });
        for (let i = 0; i < 6; i++) await note(51, 'vodA', 1000 + i * 30000);
        const partDir = path.join(frames.dir(), '51', 'vodA');
        const before = fs.readdirSync(partDir).sort();

        // ── off: nothing read, nothing sent ──
        assert.strictEqual(stills.enabled(), false, 'off by default');
        assert.strictEqual(stills.partEnded(51, 'vodA'), null, 'off: nothing queued');
        assert.deepStrictEqual(stills.waiting(), []);

        // ── on: the sheets go to Media; the stream's end does not wait ──
        process.env.LIVE_STILLS_TO_MEDIA = '1';
        stills.config.delaysMs = [20, 20, 20];
        answers.vodA = [503, 201];
        const read = stills.partEnded(51, 'vodA', { endedAt: T0 + 200000 });
        assert.ok(read && typeof read.then === 'function', 'partEnded only queues');
        assert.strictEqual(triesOf('vodA'), 0, 'nothing is sent while the stream ends');
        assert.strictEqual(stills.partEnded(51, 'vodA'), null, 'a part already waiting is not queued twice');
        // The stream restarts at once: the new part's first still deletes the old part's files, after the read.
        await note(51, 'vodB', 5000);
        await read;
        assert.ok(!fs.existsSync(partDir), 'the old part\'s files are gone');
        assert.deepStrictEqual(stills.waiting(), ['vodA'], 'its sheets wait in memory');
        await until('vodA', 2);
        await sleep(20);
        assert.deepStrictEqual(stills.waiting(), [], 'sent, then let go');
        const [first, sent] = seen.filter((s) => s.vod === 'vodA');
        assert.strictEqual(first.files.length, 2, 'the first try carried the sheets too (Media was down)');
        assert.strictEqual(sent.auth, 'Bearer tok', 'as Live\'s own app, with its service token');
        assert.deepStrictEqual(sent.fields, ['layout', 'sheet'], 'the layout and the sheets, nothing else');
        const L = sent.layout;
        assert.deepStrictEqual([L.version, L.tile_w, L.tile_h, L.duration_ms], [1, 160, 90, 200000]);
        assert.deepStrictEqual(L.sheets, [
            { cols: 2, rows: 2, tiles: [1000, 31000, 61000, 91000].map((at, i) => ({ index: i, at_ms: at })) },
            { cols: 2, rows: 1, tiles: [{ index: 0, at_ms: 121000 }, { index: 1, at_ms: 151000 }] },
        ], 'every sheet with its tiles, at_ms from the part\'s start; the last two tiles as a shorter sheet');
        assert.strictEqual(sent.files.length, L.sheets.length, 'one image per sheet, in order');
        const sizes = await Promise.all(sent.files.map((b) => sharp(b).metadata().then((m) => [m.format, m.width, m.height])));
        assert.deepStrictEqual(sizes, [['jpeg', 320, 180], ['jpeg', 320, 90]]);
        assert.ok(before.every((n) => !/^sheet-1\./.test(n)), 'the shorter sheet was never on disk');

        // ── retry: tried a few times, then forgotten ──
        for (let i = 0; i < 4; i++) await note(52, 'vodC', 1000 + i * 30000);
        answers.vodC = [503];
        await stills.partEnded(52, 'vodC', { endedAt: T0 + 120000 });
        await until('vodC', 3);
        await sleep(80);
        assert.strictEqual(triesOf('vodC'), 3, 'three tries, no more');
        assert.deepStrictEqual(stills.waiting(), [], 'then forgotten: Media makes its own');

        // ── a refusal that will not pass is forgotten at once ──
        for (let i = 0; i < 4; i++) await note(53, 'vodD', 1000 + i * 30000);
        answers.vodD = [422];
        await stills.partEnded(53, 'vodD', { endedAt: T0 + 120000 });
        await until('vodD', 1);
        await sleep(80);
        assert.strictEqual(triesOf('vodD'), 1, 'one try');
        assert.deepStrictEqual(stills.waiting(), []);

        // ── whole: only stills that cover the part go ──
        const partOf = (sid, vod) => path.join(frames.dir(), String(sid), vod);
        await note(56, 'vodLone', 10000);                                        // nobody watched: one still
        await stills.partEnded(56, 'vodLone', { endedAt: T0 + 3600000 });
        assert.deepStrictEqual(stills.waiting(), [], 'one still for an hour is not the recording\'s pictures');
        await note(57, 'vodShort', 10000);                                       // the same still, a one-minute part
        await stills.partEnded(57, 'vodShort', { endedAt: T0 + 60000 });
        assert.deepStrictEqual(stills.waiting(), ['vodShort'], 'a still that covers the part goes');
        stills.reset();
        for (let i = 0; i < 4; i++) await note(58, 'vodStop', 1000 + i * 30000); // stills stop at 91 s of 10 min
        await stills.partEnded(58, 'vodStop', { endedAt: T0 + 600000 });
        assert.deepStrictEqual(stills.waiting(), [], 'stills that stop long before the end are not sent');
        frames.config.maxSheetsPerPart = 1;                                      // a long part: the oldest sheets fall off
        for (let i = 0; i < 12; i++) await note(59, 'vodLong', 1000 + i * 30000);
        frames.config.maxSheetsPerPart = 48;
        assert.deepStrictEqual(fs.readdirSync(partOf(59, 'vodLong')).filter((n) => /^sheet-\d+\.jpg$/.test(n)), ['sheet-2.jpg']);
        await stills.partEnded(59, 'vodLong', { endedAt: T0 + 360000 });
        assert.deepStrictEqual(stills.waiting(), [], 'a part whose first sheets fell off is not sent');
        for (let i = 0; i < 6; i++) await note(60, 'vodSheet', 1000 + i * 30000); // a sheet that cannot be read
        fs.rmSync(path.join(partOf(60, 'vodSheet'), 'sheet-0.jpg'));
        fs.mkdirSync(path.join(partOf(60, 'vodSheet'), 'sheet-0.jpg'));
        assert.strictEqual(await frames.partSheets(60, 'vodSheet'), null, 'an unreadable sheet: nothing, not the rest');
        await stills.partEnded(60, 'vodSheet', { endedAt: T0 + 200000 });
        assert.deepStrictEqual(stills.waiting(), [], 'an unreadable sheet: not sent');
        for (let i = 0; i < 6; i++) await note(61, 'vodTail', 1000 + i * 30000);  // a tail tile that cannot be pressed
        fs.writeFileSync(path.join(partOf(61, 'vodTail'), 't-151000.jpg'), 'not a picture');
        assert.strictEqual(await frames.partSheets(61, 'vodTail'), null, 'a tail that fails: nothing, not the sheets alone');
        await stills.partEnded(61, 'vodTail', { endedAt: T0 + 200000 });
        assert.deepStrictEqual(stills.waiting(), [], 'a tail that fails: not sent');

        // ── settled: Media finished the part while it was still active here ──
        const recorder = require('../server/streaming/recorder');
        recorder._closePlainConsumers = () => {};
        const T1 = Date.now() - 125000;   // these parts end now (the event's own time)
        const noteNow = (sid, vod, at) => frames.noteThumbnail(sid, src, { vodId: vod, partStartMs: T1, now: T1 + at });
        for (let i = 0; i < 4; i++) await noteNow(62, 'vodSet', 1000 + i * 30000);
        recorder.activeRecordings.set(62, { vodId: 'vodSet', type: 'rtmp', mediaStartedAt: T1, startedAt: T1 });
        recorder.onVodSettled('vodSet', { ready: true });
        assert.ok(!recorder.activeRecordings.has(62), 'the part ended here');
        assert.deepStrictEqual(stills.waiting(), ['vodSet'], 'a ready part hands its stills over');
        await noteNow(62, 'vodSetNext', 5000);                                     // the next part's first still
        await until('vodSet', 1);
        assert.strictEqual(seen.filter((x) => x.vod === 'vodSet')[0].files.length, 1, 'its sheet, read before the next part deleted it');
        for (let i = 0; i < 4; i++) await noteNow(63, 'vodFail', 1000 + i * 30000);
        recorder.activeRecordings.set(63, { vodId: 'vodFail', type: 'rtmp', mediaStartedAt: T1, startedAt: T1 });
        recorder.onVodSettled('vodFail');
        assert.ok(!recorder.activeRecordings.has(63));
        assert.deepStrictEqual(stills.waiting(), [], 'a failed part sends nothing');

        // ── bounded, and nothing for a part without pictures ──
        stills.config.maxBytes = 10;
        for (let i = 0; i < 4; i++) await note(54, 'vodE', 1000 + i * 30000);
        await stills.partEnded(54, 'vodE', { endedAt: T0 + 120000 });
        assert.deepStrictEqual(stills.waiting(), [], 'over the byte bound: not sent');
        await stills.partEnded(55, 'vodNone');
        assert.deepStrictEqual(stills.waiting(), [], 'no pictures: nothing');
        await sleep(80);
        assert.strictEqual(triesOf('vodE') + triesOf('vodNone'), 0);

        console.log('stills-to-media: ok');
    } finally {
        stills.reset();
        fake.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });

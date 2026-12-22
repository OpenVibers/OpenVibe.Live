'use strict';
/**
 * The Rundown's episode pictures (server/rundown/pictures.js) on a temp DB, with recorded AI answers, no network:
 *   requests      the episode's words and the style make the prompt; model, size, cap and Idempotency-Key go along
 *   storage       the answer is resized to 1200×630 and uploaded through Media; the episode read carries it
 *   one per episode  a second ensure/tick never makes a second picture; the same idempotency key is reused after a
 *                 storage failure, so the provider is asked once
 *   refusals      explicit.js's sex acts refuse before any prompt leaves Live; words about a minor get the stream's own
 *                 frames and no AI art; a provider safety refusal is final, not retried
 *   frames        (12-12, the owner: "a variety of frames that it deems interesting combined together with the ai image
 *                 generation tools") Media's frames job on the recording: frames and art make one 1200x630 picture;
 *                 frames alone make one when the art cannot be had, and the art is asked for again later; a queued
 *                 frames job is waited for, not failed
 *   cap           the month's spend stops the job and waits for the next month
 *   back-off      a network failure waits; the next tick before it is due asks nothing; four failures are final
 *   admin         the settings and the remake are owner-only, validated before they are written
 */
const assert = require('assert');
const http = require('http');
const express = require('express');
process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};
// console.error suppressed only after a failure is printed

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
const permissions = require('../server/auth/permissions');
const pictures = require('../server/rundown/pictures');
assert.ok(permissions.isSensitiveSettingKey('rundown_picture_enabled') && permissions.isSensitiveSettingKey('rundown_picture_monthly_cap_usd'), 'the picture keys are owner-only in the general settings path too');
const media = require('../server/media-client');
const ai = require('../server/ai/ai-service');
const read = require('../server/rundown/read');
const fixtures = require('./fixtures/rundown-pictures');
const principal = require('../server/net/network-principal');

// ── The AI request itself: the model, size, cap and Idempotency-Key, against recorded answers ─
async function aiRequestTest() {
    let seen = null;
    let reply = { status: 200, body: fixtures.IMAGE_RESPONSE };
    const srv = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            seen = { method: req.method, path: req.url, headers: req.headers, body: JSON.parse(body || '{}') };
            res.statusCode = reply.status;
            res.setHeader('content-type', 'application/json');
            res.end(reply.body);
        });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const oldUrl = process.env.OV_AI_INTERNAL_URL;
    process.env.OV_AI_INTERNAL_URL = `http://127.0.0.1:${srv.address().port}`;
    const oldHeaders = principal.serviceHeaders;
    principal.serviceHeaders = async () => ({ Authorization: 'Bearer test' });
    const realImage = ai.image;
    try {
        const got = await ai.image({ prompt: 'a fridge in a courtroom', model: 'openai/gpt-image-1-mini', size: '1536x1024', task: 'live.rundown.cover', n: 1, maxCostUsd: 2.5, idempotencyKey: 'rundown-picture:42:1' });
        assert.strictEqual(got.ok, true);
        assert.strictEqual(got.cost_usd, 0.042);
        assert.strictEqual(got.run_id, 'run_pic_fixture');
        assert.strictEqual(seen.method, 'POST');
        assert.strictEqual(seen.path, '/v1/images/generations');
        assert.strictEqual(seen.headers['idempotency-key'], 'rundown-picture:42:1');
        assert.strictEqual(seen.body.model, 'openai/gpt-image-1-mini');
        assert.strictEqual(seen.body.size, '1536x1024');
        assert.strictEqual(seen.body.task, 'live.rundown.cover', 'the job on OpenVibe.AI, so its Images-page settings apply (12-13)');
        assert.strictEqual(seen.body.n, 1);
        assert.strictEqual(seen.body.max_cost_usd, 2.5);
        assert.strictEqual(seen.body.response_format, 'b64_json');
        reply = { status: 400, body: fixtures.REFUSAL_RESPONSE };
        const refused = await ai.image({ prompt: 'a thing', model: 'openai/gpt-image-1-mini', size: '1536x1024', idempotencyKey: 'rundown-picture:43:1' });
        assert.strictEqual(refused.ok, false);
        assert.strictEqual(refused.status, 400);
        assert.strictEqual(refused.code, 'provider.http');
        assert.ok(/safety system/i.test(refused.detail));
    } finally {
        ai.image = realImage;
        principal.serviceHeaders = oldHeaders;
        if (oldUrl === undefined) delete process.env.OV_AI_INTERNAL_URL; else process.env.OV_AI_INTERNAL_URL = oldUrl;
        srv.close();
    }
}

const settings = async (patch = {}) => {
    const st = await pictures.settings();
    for (const [k, v] of Object.entries(patch)) await db.setSetting(pictures.SETTINGS[k], v == null ? '' : String(v));
    return { ...st, ...patch };
};

(async () => {
await db.initDb();
await db.setSetting('ai_enabled', 'true');
await settings({ enabled: true, model: 'openai/gpt-image-1-mini', size: '1536x1024', style: 'thick ink lines and flat colour', monthly_cap_usd: 5 });

const mk = async (username, display) => {
    await db.createUser({ username, email: `${username}@x`, password_hash: 'x', display_name: display || username, stream_key: username.padEnd(32, '0') });
    const id = (await db.get('SELECT id FROM users WHERE username = ?', [username])).id;
    await db.ensureChannel(id);
    return id;
};
const goose = await mk('goosely', 'goosely');
const stream = async (title, live = false) => {
    const id = Number((await db.createStream({ user_id: goose, title, category: 'Science & Technology', protocol: 'rtmp' })).lastInsertRowid);
    await db.run(`UPDATE streams SET is_live = ?, started_at = datetime('now', '-2 hours'), ended_at = ${live ? 'NULL' : "datetime('now', '-1 hour')"}, duration_seconds = 3600 WHERE id = ?`, [live ? 1 : 0, id]);
    return id;
};
const writeEpisode = async (streamId, word) => {
    await db.run(`INSERT INTO rundown_episodes (stream_id, user_id, title, logline, recap, chapters_json, vod_id, minutes, aired_at)
        VALUES (?, ?, ?, ?, ?, '[]', 99, 60, ov_now())`, [streamId, goose, `${word}: the case against smooth apologies`, `A night of ${word}.`, `He opened with ${word} and then ranked.`]);
    await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, mentions, said_at)
        VALUES (?, ?, NULL, 0, 20, ?, ?, ?, 4, '[]', '{}', ov_now())`, [streamId, goose, `The ${word} bit`, `He read about ${word}.`, `He thinks ${word} should stay offline.`]);
    return await db.get('SELECT * FROM rundown_episodes WHERE stream_id = ?', [streamId]);
};

let imageCalls = [], runCalls = [], uploads = [];
const setImage = (impl) => { ai.image = async (o) => { imageCalls.push(o); return impl(o); }; };
const setRun = (impl = async () => null) => { ai.run = async (workflow, input, opts) => { runCalls.push({ workflow, input, opts }); return impl(workflow, input, opts); }; };
const resetCalls = () => { imageCalls = []; runCalls = []; uploads = []; };
media.uploadFile = async (file, fields) => { uploads.push({ size: file.buffer.length, fields }); return { key: 'rundown-test.jpg', url: '/f/rundown-test.jpg' }; };
media.publicUrl = (u) => (u ? (String(u).startsWith('https://') ? String(u) : `https://openvibe.media${u}`) : null);
setRun();
setImage(async () => ({ ok: true, b64: fixtures.PNG_1X1, model: 'gpt-image-1-mini', cost_usd: 0.04, run_id: 'run_pic_1' }));

// ── Requests, storage, one picture ───────────────────────────
const s1 = await stream('Smooth apologies');
const e1 = await writeEpisode(s1, 'apologies');
await pictures.ensure({ id: s1, user_id: goose }, { id: goose }, e1, [{ title: 'Smooth apologies' }]);
let out = await pictures.tick({ force: true, streamId: s1 });
assert.strictEqual(out.status, 'done', 'the picture is made');
assert.strictEqual(imageCalls.length, 1, 'one request');
assert.strictEqual(imageCalls[0].model, 'openai/gpt-image-1-mini');
// 12-13: Live's default size is left to the job's size on Exchange's Images page; the job is named.
assert.strictEqual(imageCalls[0].size, undefined, 'the default size is the task\'s to set');
assert.strictEqual(imageCalls[0].task, 'live.rundown.cover');
assert.strictEqual(imageCalls[0].maxCostUsd, 5, 'the month cap is left as the ceiling');
assert.ok(/apologies/i.test(imageCalls[0].prompt), 'the episode title is in the prompt');
assert.ok(/thick ink lines/i.test(imageCalls[0].prompt), 'the style line is in the prompt');
assert.ok(/no real person/i.test(imageCalls[0].prompt) && /no minors/i.test(imageCalls[0].prompt), 'the hard rules are in the prompt');
assert.ok(/^rundown-picture:v2:\d+:1$/.test(imageCalls[0].idempotencyKey), 'an idempotency key is sent, never one of the 12-10 keys AI keeps failed runs under');
assert.strictEqual(uploads.length, 1, 'the picture goes through Media');
assert.ok(uploads[0].size > 500, 'the 1×1 answer is resized to a real JPEG');
const row = await db.get('SELECT * FROM rundown_pictures WHERE stream_id = ?', [s1]);
assert.strictEqual(row.status, 'done');
assert.strictEqual(row.media_url, 'https://openvibe.media/f/rundown-test.jpg');
assert.strictEqual(Number(row.cost_usd), 0.04);
const feed = await read.streamsFeed({});
assert.strictEqual(feed.streams[0].episode.picture_url, 'https://openvibe.media/f/rundown-test.jpg', 'the episode read carries the picture');
const episode = await read.episode(s1);
assert.strictEqual(episode.episode.picture_url, 'https://openvibe.media/f/rundown-test.jpg');

resetCalls();
await pictures.ensure({ id: s1, user_id: goose }, { id: goose }, e1, [{ title: 'Smooth apologies' }]);
out = await pictures.tick({ force: true, streamId: s1 });
assert.strictEqual(imageCalls.length, 0, 'a done episode is never asked for again');
assert.strictEqual(out.processed, 0);

// ── A storage failure reuses the idempotency key ─────────────
const s2 = await stream('Fridge security');
const e2 = await writeEpisode(s2, 'fridges');
await pictures.ensure({ id: s2, user_id: goose }, { id: goose }, e2, [{ title: 'Fridge security' }]);
const realUpload = media.uploadFile;
media.uploadFile = async () => { throw new Error('Media is down'); };
out = await pictures.tick({ force: true, streamId: s2 });
assert.strictEqual(out.status, 'retry');
const firstKey = imageCalls[0].idempotencyKey;
media.uploadFile = realUpload;
out = await pictures.tick({ force: true, streamId: s2 });
assert.strictEqual(out.status, 'done');
assert.strictEqual(imageCalls[1].idempotencyKey, firstKey, 'the retry is the same AI run, never a second charge');

// ── Refusals: explicit words and a minor, before any request ─
resetCalls();
const s3 = await stream('Porn and the fridge');
const e3 = await writeEpisode(s3, 'porn');
await pictures.ensure({ id: s3, user_id: goose }, { id: goose }, e3, []);
out = await pictures.tick({ force: true, streamId: s3 });
assert.strictEqual(out.processed, 0, 'a refused row is not due');
assert.strictEqual(imageCalls.length, 0, 'explicit words never leave Live');
assert.strictEqual((await db.get('SELECT status FROM rundown_pictures WHERE stream_id = ?', [s3])).status, 'refused');

// Words about a minor: the stream's own frames, never AI art (12-12: a baby's cameo is not a reason for no picture).
const art = require('../server/rundown/art');
const sharp = require('sharp');
const noise = (seed) => sharp({ create: { width: 320, height: 180, channels: 3, noise: { type: 'gaussian', mean: 90 + seed * 20, sigma: 60 } } }).jpeg().toBuffer();
const someFrames = await Promise.all([0, 1, 2, 3].map(noise));
const realFramesOf = art.framesOf;
let framesAsked = 0;
const setFrames = (answer) => { art.framesOf = async () => { framesAsked++; return typeof answer === 'function' ? answer() : answer; }; };
setFrames({ state: 'ready', frames: someFrames, times: [60, 300, 900, 1500] });
const s3b = await stream('The kid at the shop');
const e3b = await writeEpisode(s3b, 'kid');
await pictures.ensure({ id: s3b, user_id: goose }, { id: goose }, e3b, []);
assert.strictEqual((await db.get('SELECT status FROM rundown_pictures WHERE stream_id = ?', [s3b])).status, 'pending', 'words about a minor are not refused');
out = await pictures.tick({ force: true, streamId: s3b });
assert.strictEqual(out.status, 'done', 'the frames make the picture');
assert.strictEqual(out.art, false);
assert.strictEqual(imageCalls.length, 0, 'nothing is drawn of a minor');
const kidRow = await db.get('SELECT * FROM rundown_pictures WHERE stream_id = ?', [s3b]);
assert.ok(/frames$/.test(kidRow.model), kidRow.model);
assert.ok(!/^art: /.test(kidRow.error || ''), 'and it is never asked for art later: ' + kidRow.error);
art.framesOf = realFramesOf;

// A provider's safety refusal is final too.
const s4 = await stream('A provider refusal');
const e4 = await writeEpisode(s4, 'refusal');
await pictures.ensure({ id: s4, user_id: goose }, { id: goose }, e4, []);
setImage(async () => ({ ok: false, status: 400, code: 'provider.http', detail: 'Your request was rejected by the safety system.' }));
resetCalls();
out = await pictures.tick({ force: true, streamId: s4 });
assert.strictEqual(out.status, 'refused');
assert.strictEqual(imageCalls.length, 1);
assert.strictEqual((await db.get('SELECT status FROM rundown_pictures WHERE stream_id = ?', [s4])).status, 'refused');

// ── A daily allowance waits for the next UTC day, the try not counted (12-13: Workers AI's free neurons ran out early
// in the day and 60 pictures a day spent their six tries against it and ended "failed") ──
const s4d = await stream('Out of neurons');
const e4d = await writeEpisode(s4d, 'neurons');
await pictures.ensure({ id: s4d, user_id: goose }, { id: goose }, e4d, []);
setImage(async () => ({ ok: false, status: 503, code: 'provider.unavailable', detail: 'no provider on this route could answer {"tried":[{"provider":"cloudflare","error":"AiError: AiError: you have used up your daily free allocation of 10,000 neurons, please upgrade to Cloudflare\'s Workers Paid plan"}]}' }));
resetCalls();
out = await pictures.tick({ force: true, streamId: s4d });
assert.strictEqual(out.status, 'tomorrow', 'a used-up daily allowance is waited out');
assert.strictEqual(imageCalls.length, 1);
const d4 = await db.get('SELECT status, attempts, next_attempt_at, error FROM rundown_pictures WHERE stream_id = ?', [s4d]);
assert.strictEqual(d4.status, 'pending', 'still to be made');
assert.strictEqual(Number(d4.attempts || 0), 0, 'the try is not counted');
const at = d4.next_attempt_at instanceof Date ? d4.next_attempt_at.toISOString() : String(d4.next_attempt_at).replace(' ', 'T');
const tomorrowUtc = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate() + 1)).toISOString().slice(0, 10);
assert.ok(at.startsWith(`${tomorrowUtc}T00:10`), `back ten minutes into the next UTC day: ${at}`);
assert.ok(/daily allowance/.test(d4.error || ''), d4.error);

// ── The monthly cap stops the job until next month ────────────
const s5 = await stream('Over the cap');
const e5 = await writeEpisode(s5, 'cap');
await settings({ monthly_cap_usd: 0.04 });
await pictures.ensure({ id: s5, user_id: goose }, { id: goose }, e5, []);
setImage(async () => ({ ok: true, b64: fixtures.PNG_1X1, cost_usd: 0.01 }));
resetCalls();
out = await pictures.tick({ force: true, streamId: s5 });
assert.strictEqual(out.status, 'cap');
assert.strictEqual(imageCalls.length, 0, 'no request over the cap');
const capRow = await db.get('SELECT * FROM rundown_pictures WHERE stream_id = ?', [s5]);
assert.strictEqual(capRow.status, 'pending');
assert.ok(capRow.next_attempt_at > new Date().toISOString().slice(0, 19), 'it waits for the next month');
await settings({ monthly_cap_usd: 5 });

// ── Back-off: a network failure waits, and four are final ─────
const s6 = await stream('A network failure');
const e6 = await writeEpisode(s6, 'failure');
await pictures.ensure({ id: s6, user_id: goose }, { id: goose }, e6, []);
setImage(async () => ({ ok: false, status: 0, code: 'ai.unreachable', detail: 'connect ECONNREFUSED' }));
resetCalls();
out = await pictures.tick({ force: true, streamId: s6 });
assert.strictEqual(out.status, 'retry');
const retryRow = await db.get('SELECT * FROM rundown_pictures WHERE stream_id = ?', [s6]);
assert.strictEqual(retryRow.attempts, 1);
const retryAt = Date.parse(`${String(retryRow.next_attempt_at).replace(' ', 'T')}Z`);
assert.ok(retryAt >= Date.now() + 5 * 60_000, 'a failed attempt waits');
out = await pictures.tick();
assert.strictEqual(out.processed, 0, 'the due time is respected: nothing is retried at once');
for (let i = 0; i < 3; i++) await pictures.tick({ force: true, streamId: s6 });
assert.strictEqual((await db.get('SELECT status FROM rundown_pictures WHERE stream_id = ?', [s6])).status, 'failed', 'four failures are final');

// ── The fallback: the named model has no route, the workflow answers ─
const s7 = await stream('Fallback picture');
const e7 = await writeEpisode(s7, 'fallback');
await pictures.ensure({ id: s7, user_id: goose }, { id: goose }, e7, []);
setImage(async () => ({ ok: false, status: 503, code: 'route.unavailable', detail: 'no image route for that model' }));
setRun(async () => ({ id: 'run_fb', status: 'succeeded', output: { images: [{ b64: fixtures.PNG_1X1, url: null }], count: 1 }, usage: { cost_usd: 0.02 }, provenance: { model: 'shared-image' } }));
resetCalls();
out = await pictures.tick({ force: true, streamId: s7 });
assert.strictEqual(out.status, 'done');
assert.strictEqual(runCalls.length, 1, 'the ordinary ai.image workflow is asked once');
assert.strictEqual(runCalls[0].workflow, 'ai.image');
setRun();

// ── auto (12-13): the network's own image route, straight away, never a named ask first ─
{
    await settings({ enabled: true, model: 'auto', size: '1536x1024', style: 'thick ink lines and flat colour', monthly_cap_usd: 5 });
    const s8 = await stream('Auto picture');
    const e8 = await writeEpisode(s8, 'auto');
    await pictures.ensure({ id: s8, user_id: goose }, { id: goose }, e8, []);
    setImage(async () => { throw new Error('a named model must not be asked when the setting is auto'); });
    setRun(async () => ({ id: 'run_auto', status: 'succeeded', output: { images: [{ b64: fixtures.PNG_1X1, url: null }], count: 1 }, usage: { cost_usd: 0 }, provenance: { model: '@cf/black-forest-labs/flux-1-schnell' } }));
    resetCalls();
    out = await pictures.tick({ force: true, streamId: s8 });
    assert.strictEqual(out.status, 'done');
    assert.strictEqual(imageCalls.length, 0, 'no named ask');
    assert.deepStrictEqual(runCalls.map((c) => c.workflow), ['ai.image'], 'the network route once');
    setRun();
    assert.ok(pictures.MODEL_RE.test('@cf/black-forest-labs/flux-1-schnell'), 'a Workers AI id is a model');
    await settings({ enabled: true, model: 'openai/gpt-image-1-mini', size: '1536x1024', style: 'thick ink lines and flat colour', monthly_cap_usd: 5 });
}

// ── AI-ROUTE-02: the network route's own outcome is the receipt, never "the network route" or the pinned model ─
{
    setFrames({ state: 'none', why: 'no recording' });
    const auto = async (word, runAnswer) => {
        await settings({ model: 'auto' });
        const id = await stream(`Route ${word}`);
        await pictures.ensure({ id, user_id: goose }, { id: goose }, await writeEpisode(id, word), []);
        setRun(async () => runAnswer);
        const o = await pictures.tick({ force: true, streamId: id });
        return { o, row: await db.get('SELECT * FROM rundown_pictures WHERE stream_id = ?', [id]) };
    };
    // A provider refusal on the route is final and says so (it was retried four times as "the network route").
    let t = await auto('refusal', { id: 'run_ref', status: 'failed', error: { code: 'provider.http', detail: 'Your request was rejected by the safety system.' } });
    assert.strictEqual(t.o.status, 'refused', 'a refusal on the route is final');
    assert.ok(/safety system/.test(t.row.error) && !/the network route/.test(t.row.error), 'the refusal itself is the receipt: ' + t.row.error);
    // The route's daily allowance waits for tomorrow and spends no try.
    t = await auto('allowance', { id: 'run_day', status: 'failed', error: { code: 'provider.http', detail: 'you have used up your daily free allocation of 10,000 neurons' } });
    assert.deepStrictEqual([t.o.status, Number(t.row.attempts)], ['tomorrow', 0], 'a daily allowance is waited out');
    // The stub provider and a blank answer are not pictures, and say which they were.
    t = await auto('stub', { id: 'run_stub', status: 'succeeded', synthetic: true, output: { images: [{ b64: fixtures.PNG_1X1 }] } });
    assert.deepStrictEqual([t.o.status, /stub/.test(t.row.error)], ['retry', true], 'a test-only answer is no picture: ' + t.row.error);
    t = await auto('blank', { id: 'run_blank', status: 'succeeded', output: { images: [] } });
    assert.deepStrictEqual([t.o.status, /no image/.test(t.row.error)], ['retry', true], 'a blank answer is no picture: ' + t.row.error);
    t = await auto('silence', null);
    assert.ok(/did not answer/.test(t.row.error), 'no answer at all says so: ' + t.row.error);
    // A pinned model that is gone, and a route that does not name its model: the row never claims the pinned one.
    await settings({ model: 'openai/gpt-image-1-mini' });
    const id = await stream('Route pinned');
    await pictures.ensure({ id, user_id: goose }, { id: goose }, await writeEpisode(id, 'pinned'), []);
    setImage(async () => ({ ok: false, status: 404, code: 'ai.model_not_found', detail: 'model not found' }));
    setRun(async () => ({ id: 'run_np', status: 'succeeded', output: { images: [{ b64: fixtures.PNG_1X1 }] }, usage: { cost_usd: 0 } }));
    t = { o: await pictures.tick({ force: true, streamId: id }), row: await db.get('SELECT * FROM rundown_pictures WHERE stream_id = ?', [id]) };
    assert.strictEqual(t.o.status, 'done');
    assert.ok(!/gpt-image-1-mini/.test(t.row.model), 'the pinned model did not make it: ' + t.row.model);
    assert.ok(/^auto/.test(t.row.model), 'the network route did: ' + t.row.model);
    setRun();
    art.framesOf = realFramesOf;
}

// ── Frames and art together, frames alone, and the art later ─
{
    const meta = async (buf) => { const m = await sharp(buf).metadata(); return [m.width, m.height, m.format]; };
    let lastUpload = null;
    const realUpload = media.uploadFile;
    media.uploadFile = async (file, fields) => { lastUpload = file.buffer; uploads.push({ size: file.buffer.length, fields }); return { key: 'rundown-frames.jpg', url: '/f/rundown-frames.jpg' }; };
    setFrames({ state: 'ready', frames: someFrames, times: [60, 300, 900, 1500] });
    setImage(async () => ({ ok: true, b64: (await sharp({ create: { width: 64, height: 40, channels: 3, background: '#e76f51' } }).png().toBuffer()).toString('base64'), model: 'art-model', cost_usd: 0.03 }));
    const s8 = await stream('Frames and art');
    const e8 = await writeEpisode(s8, 'printers');
    await pictures.ensure({ id: s8, user_id: goose }, { id: goose }, e8, []);
    resetCalls();
    out = await pictures.tick({ force: true, streamId: s8 });
    assert.strictEqual(out.status, 'done');
    assert.strictEqual(out.art, true);
    assert.ok(out.frames >= 2 && out.frames <= 3, 'two or three prints: ' + out.frames);
    assert.deepStrictEqual(await meta(lastUpload), [1200, 630, 'jpeg'], 'one 1200×630 JPEG');
    const r8 = await db.get('SELECT * FROM rundown_pictures WHERE stream_id = ?', [s8]);
    assert.ok(/^art-model \+ \d frames$/.test(r8.model), r8.model);
    assert.strictEqual(r8.error, null);

    // The art cannot be had (no image route yet): the frames make the picture now, the art is asked for later.
    setImage(async () => ({ ok: false, status: 404, code: 'route.unavailable', detail: 'no route default.image' }));
    setRun(async () => null);
    const s9 = await stream('Frames now, art later');
    const e9 = await writeEpisode(s9, 'later');
    await pictures.ensure({ id: s9, user_id: goose }, { id: goose }, e9, []);
    out = await pictures.tick({ force: true, streamId: s9 });
    assert.strictEqual(out.status, 'done', 'frames alone make a picture');
    assert.strictEqual(out.art, false);
    let r9 = await db.get('SELECT * FROM rundown_pictures WHERE stream_id = ?', [s9]);
    assert.ok(/^art: /.test(r9.error), 'it says the art is still to come: ' + r9.error);
    assert.ok(Date.parse(`${String(r9.next_attempt_at).replace(' ', 'T')}Z`) > Date.now() + 3600e3, 'not asked again at once');
    assert.strictEqual((await read.episode(s9)).episode.picture_url, 'https://openvibe.media/f/rundown-frames.jpg', 'and it is shown');
    out = await pictures.tick();
    assert.strictEqual(out.processed, 0, 'the art waits for its time');
    // The route arrives: the next turn makes the art and replaces the picture; the frames picture stayed shown meanwhile.
    setImage(async () => ({ ok: true, b64: fixtures.PNG_1X1, model: 'flux', cost_usd: 0 }));
    out = await pictures.tick({ streamId: s9 });
    assert.strictEqual(out.upgrade, true);
    assert.strictEqual(out.status, 'done');
    assert.strictEqual(out.art, true);
    r9 = await db.get('SELECT * FROM rundown_pictures WHERE stream_id = ?', [s9]);
    assert.strictEqual(r9.error, null);
    assert.ok(/^flux \+ \d frames$/.test(r9.model), r9.model);
    assert.strictEqual(r9.status, 'done');

    // Media's frames job is still queued: the row waits a few minutes, it is not a failure.
    setFrames({ state: 'waiting', why: 'the frames job is queued' });
    const s10 = await stream('Frames queued');
    const e10 = await writeEpisode(s10, 'queued');
    await pictures.ensure({ id: s10, user_id: goose }, { id: goose }, e10, []);
    out = await pictures.tick({ force: true, streamId: s10 });
    assert.strictEqual(out.status, 'frames');
    const r10 = await db.get('SELECT * FROM rundown_pictures WHERE stream_id = ?', [s10]);
    assert.deepStrictEqual([r10.status, Number(r10.attempts)], ['pending', 0], 'waiting is not an attempt');
    // Its frames asked for, it is finished before a fresh episode is started, even one due earlier.
    const s10b = await stream('Fresh and due earlier');
    const e10b = await writeEpisode(s10b, 'fresh');
    await pictures.ensure({ id: s10b, user_id: goose }, { id: goose }, e10b, []);
    await db.run("UPDATE rundown_pictures SET next_attempt_at = '2000-01-01 00:00:00' WHERE stream_id = ?", [s10b]);
    await db.run("UPDATE rundown_pictures SET next_attempt_at = '2000-01-02 00:00:00' WHERE stream_id = ?", [s10]);
    await db.run("UPDATE rundown_pictures SET status = 'done' WHERE status = 'pending' AND stream_id NOT IN (?, ?)", [s10, s10b]);
    let picked = null; setFrames(() => { picked = 'asked'; return { state: 'waiting', why: 'the frames job is running' }; });
    out = await pictures.tick();
    assert.strictEqual(out.stream_id, s10, 'the waiting one first');
    art.framesOf = realFramesOf;
    media.uploadFile = realUpload;
    setRun();
}

// ── The art itself: moments, the most interesting frames, the picture ─
{
    const flat = await sharp({ create: { width: 320, height: 180, channels: 3, background: '#000' } }).jpeg().toBuffer();
    const picked = await art.pick([flat, someFrames[0], someFrames[0], someFrames[1], someFrames[2]], 3);
    assert.ok(!picked.includes(flat), 'a black frame is never picked');
    assert.strictEqual(picked.filter((b) => b === someFrames[0]).length, 1, 'a near-copy is picked once');
    const one = await art.compose({ frames: [someFrames[0]] });
    const m1 = await sharp(one).metadata();
    assert.deepStrictEqual([m1.width, m1.height], [1200, 630], 'one frame fills the card');
    assert.strictEqual(await art.compose({}), null, 'nothing to draw is null');
    // Square art alone (FLUX answers square) is kept whole over a blurred copy, never cut to the card.
    const square = await sharp({ create: { width: 400, height: 400, channels: 3, background: '#e76f51' } }).png().toBuffer();
    const sq = await sharp(await art.compose({ art: square })).raw().toBuffer({ resolveWithObject: true });
    assert.deepStrictEqual([sq.info.width, sq.info.height], [1200, 630]);
    const px = (x, y) => sq.data[(y * sq.info.width + x) * sq.info.channels];
    assert.ok(Math.abs(px(600, 315) - 0xe7) <= 3, 'the art itself in the middle');
    assert.ok(px(10, 315) < 0xe7 * 0.8, 'a darker blurred ground at the sides');
    const s11 = await stream('Moments');
    await writeEpisode(s11, 'moments');
    await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, mentions, said_at)
        VALUES (?, ?, NULL, 600, 700, 'b', 'b', 'b', 5, '[]', '{}', ov_now()), (?, ?, NULL, 650, 680, 'c', 'c', 'c', 5, '[]', '{}', ov_now())`, [s11, goose, s11, goose]);
    const times = await art.momentTimes(s11, { vod_id: null, minutes: 60 });
    assert.strictEqual(times[0], 620, 'the best take first, a little way in');
    assert.ok(!times.includes(670), 'a take two minutes from one kept is the same shot');
    assert.ok(times.length >= 4 && times.length <= art.MAX_TIMES, 'the spread fills the rest: ' + times.join(','));
    assert.ok(times.every((a, i) => times.every((b, j) => i === j || Math.abs(a - b) >= art.GAP_SEC)), 'two minutes apart');
}

// ── The admin settings and the remake are owner-only ─────────
const signIn = async (req) => {
    const id = Number(req.headers['x-test-user'] || 0);
    const u = id ? await db.getUserById(id) : null;
    if (u) req.user = { ...u, subject_id: `usr_TEST${String(id).padStart(22, '0')}` };
    return u;
};
auth.requireAuth = async (req, res, next) => ((await signIn(req)) ? next() : res.status(401).json({ error: 'Authentication required' }));
const siteConfig = require('../server/admin/site-config');
siteConfig.change = async ({ set }) => { for (const [k, v] of Object.entries(set)) await db.setSetting(k, v); return { revision: 1 }; };
const picturesTick = pictures.tick;
pictures.tick = async () => ({ skipped: 'test' });
const adminRouter = require('../server/rundown/admin').router;
const app = express();
app.use(express.json());
app.use('/api/admin/rundown', adminRouter);
const server = http.createServer(app).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}/api/admin/rundown`;
const call = async (method, path, body, user = 1) => {
    const r = await fetch(base + path, { method, headers: { 'x-test-user': String(user), 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
};
const owner = await mk('owner', 'owner');
const helper = await mk('helper', 'helper');
await db.run("UPDATE users SET role = 'admin', is_owner = 1 WHERE id = ?", [owner]);
await db.run("UPDATE users SET role = 'admin', is_owner = 0 WHERE id = ?", [helper]);
let r = await call('GET', '', undefined, helper);
assert.strictEqual(r.status, 403, 'a non-owner admin cannot read the picture settings');
r = await call('PUT', '/settings', { settings: { enabled: false } }, helper);
assert.strictEqual(r.status, 403, 'a non-owner admin cannot write them');
r = await call('GET', '', undefined, owner);
assert.strictEqual(r.status, 200);
assert.ok(r.body.settings && typeof r.body.settings.enabled === 'boolean');
assert.ok(r.body.spend && typeof r.body.spend.usd === 'number');
assert.ok(Array.isArray(r.body.pictures));
r = await call('PUT', '/settings', { settings: { size: 'huge' } }, owner);
assert.strictEqual(r.status, 400, 'an invalid size is refused');
r = await call('PUT', '/settings', { settings: { enabled: false, model: 'openai/gpt-image-1', size: '1024x1024', style: 'paper cut-outs', monthly_cap_usd: 2.5 } }, owner);
assert.strictEqual(r.status, 200);
assert.deepStrictEqual([r.body.settings.enabled, r.body.settings.model, r.body.settings.size, r.body.settings.style, r.body.settings.monthly_cap_usd], [false, 'openai/gpt-image-1', '1024x1024', 'paper cut-outs', 2.5]);
r = await call('POST', `/episodes/${s2}/remake`, {}, owner);
assert.strictEqual(r.status, 202);
assert.strictEqual(r.body.picture.status, 'pending');
assert.strictEqual(r.body.picture.attempts, 0);
r = await call('POST', '/episodes/999999/remake', {}, owner);
assert.strictEqual(r.status, 404);
pictures.tick = picturesTick;
server.close();

console.log('rundown pictures: requests, storage, one per episode, refusals, cap, back-off and owner-only ok');
process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });

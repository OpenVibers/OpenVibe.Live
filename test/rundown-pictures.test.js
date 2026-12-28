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
assert.ok(/^rundown-picture:v3:\d+:[0-9a-f]{12}$/.test(imageCalls[0].idempotencyKey), 'an idempotency key is sent, a new one per piece of work (AI keeps failed runs under a key for good): ' + imageCalls[0].idempotencyKey);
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
    t = await auto('stub', { id: 'run_stub', status: 'succeeded', synthetic: true, output: { images: [{ b64: fixtures.PNG_1X1 }] }, usage: { cost_usd: 0 } });
    assert.deepStrictEqual([t.o.status, /stub/.test(t.row.error)], ['retry', true], 'a test-only answer is no picture: ' + t.row.error);
    t = await auto('blank', { id: 'run_blank', status: 'succeeded', output: { images: [] }, usage: { cost_usd: 0 } });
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

// ── AI-ROUTE-02 review (1): a refusal by its code is final whatever it says and wherever it comes from; a spent
//    allowance is waited out by its status, never counted as a try ─
{
    setFrames({ state: 'none', why: 'no recording' });
    const one = async (word, model) => {
        await settings({ model });
        const id = await stream(`Typed ${word}`);
        await pictures.ensure({ id, user_id: goose }, { id: goose }, await writeEpisode(id, word), []);
        resetCalls();
        const o = await pictures.tick({ force: true, streamId: id });
        return { id, o, row: await db.get('SELECT * FROM rundown_pictures WHERE stream_id = ?', [id]) };
    };
    // OpenVibe.AI's floor refuses the named ask with its code and a rule, no safety words: final, no second route.
    setImage(async () => ({ ok: false, status: 503, code: 'policy.floor_refused', detail: '{"rule":"non_consensual"}' }));
    let t = await one('floor', 'openai/gpt-image-1-mini');
    assert.deepStrictEqual([t.o.status, runCalls.length], ['refused', 0], 'a typed refusal is final and never asked of another route');
    assert.ok(/policy\.floor_refused 503/.test(t.row.error), 'the code and status are kept: ' + t.row.error);
    // AI's image route answers a provider's safety refusal as 503 provider.http: not a missing route to fall back from.
    setImage(async () => ({ ok: false, status: 503, code: 'provider.http', detail: 'Your request was rejected by the safety system.' }));
    t = await one('safety503', 'openai/gpt-image-1-mini');
    assert.deepStrictEqual([t.o.status, runCalls.length], ['refused', 0], 'a refusal at 503 is not dodged through the network route');
    // The network route's run refused by the floor, no safety words.
    setRun(async () => ({ id: 'run_floor', status: 'failed', error: { code: 'policy.floor_refused', detail: '{"rule":"minors"}' } }));
    t = await one('routefloor', 'auto');
    assert.strictEqual(t.o.status, 'refused', 'a typed refusal on the route is final');
    // The route could not be asked: a 429 with Retry-After is waited out, the try not counted.
    setRun(async () => ({ id: null, status: 'unanswered', phase: 'create', in_flight: false, error: { status: 429, code: 'rate.limited', detail: 'too many images', retry_after_seconds: 1800 } }));
    t = await one('ratelimit', 'auto');
    assert.deepStrictEqual([t.o.status, Number(t.row.attempts), t.row.status], ['wait', 0, 'pending'], 'a 429 is a wait, not a try: ' + t.row.error);
    assert.ok(Date.parse(`${String(t.row.next_attempt_at).replace(' ', 'T')}Z`) >= Date.now() + 29 * 60e3, 'Retry-After is kept');
    assert.ok(/rate\.limited 429/.test(t.row.error), t.row.error);
    // The classification is by code and status first.
    const kindOf = pictures._test.kindOf;
    assert.strictEqual(kindOf({ status: 0, code: 'policy.floor_refused', detail: '' }), 'refused');
    assert.strictEqual(kindOf({ status: 0, code: 'ai.timeout', detail: 'was rejected', in_flight: true }), 'in_flight', 'work still running is never judged by its words');
    assert.strictEqual(kindOf({ status: 0, code: 'ai.unreachable', detail: 'connection blocked' }), 'retry', 'no answer is not a refusal');
    setRun();
    setImage(async () => ({ ok: true, b64: fixtures.PNG_1X1, model: 'gpt-image-1-mini', cost_usd: 0 }));
}

// ── AI-ROUTE-02 review (2): work still running keeps its key and spends no try; a key whose work ended is never asked
//    again; a result that comes back after a remake or a rewrite never lands on the newer row ─
{
    setFrames({ state: 'none', why: 'no recording' });
    await settings({ model: 'auto' });
    // The route's run is still running after its wait: five turns ask the same run again, none is a try.
    const id = await stream('Still running');
    await pictures.ensure({ id, user_id: goose }, { id: goose }, await writeEpisode(id, 'running'), []);
    setRun(async () => ({ id: 'run_slow', status: 'running' }));
    resetCalls();
    for (let i = 0; i < 5; i++) {
        const o = await pictures.tick({ force: true, streamId: id });
        assert.strictEqual(o.status, 'in_flight', 'still running is a wait');
    }
    let row = await db.get('SELECT * FROM rundown_pictures WHERE stream_id = ?', [id]);
    assert.deepStrictEqual([row.status, Number(row.attempts)], ['pending', 0], 'work still running never uses up the tries');
    assert.strictEqual(new Set(runCalls.map((c) => c.opts.idempotencyKey)).size, 1, 'the same work, under the same key, every time');
    assert.ok(runCalls.every((c) => c.opts.explain === true), 'the route is asked for its own reason');
    // A poll that failed after the run was made is the same work too.
    setRun(async () => ({ id: 'run_slow', status: 'unanswered', phase: 'poll', in_flight: true, error: { status: 0, code: 'ai.unreachable', detail: 'socket hang up' } }));
    assert.strictEqual((await pictures.tick({ force: true, streamId: id })).status, 'in_flight');
    // An owner's remake waits for it: the running work is the row's until it ends.
    await assert.rejects(pictures.remake(id), (e) => e.status === 409, 'no remake over work still running');
    // Running for over an hour: a counted try, but its end is still not known, so the key stays and the next try asks
    // the same work again (review C1: a new key now could buy a second picture while the first may still be paid).
    const slowKey = row.idem_key;
    await db.run("UPDATE rundown_pictures SET inflight_since = '2000-01-01 00:00:00' WHERE stream_id = ?", [id]);
    setRun(async () => ({ id: 'run_slow', status: 'running' }));
    assert.strictEqual((await pictures.tick({ force: true, streamId: id })).status, 'retry');
    row = await db.get('SELECT * FROM rundown_pictures WHERE stream_id = ?', [id]);
    assert.deepStrictEqual([Number(row.attempts), row.idem_key, row.inflight_since], [1, slowKey, '2000-01-01 00:00:00'], 'counted, and its key kept while its end is unknown');
    // The run ends at last, failed, and AI reports what it cost: that is what is counted, and its key is let go.
    const beforeEnd = (await pictures.spend()).usd;
    setRun(async () => ({ id: 'run_slow', status: 'failed', error: { code: 'provider.http', detail: 'the provider broke' }, usage: { cost_usd: 0.03 } }));
    resetCalls();
    assert.strictEqual((await pictures.tick({ force: true, streamId: id })).status, 'retry');
    assert.strictEqual(runCalls[0].opts.idempotencyKey, slowKey, 'the same work was asked, never new work');
    row = await db.get('SELECT * FROM rundown_pictures WHERE stream_id = ?', [id]);
    assert.deepStrictEqual([Number(row.attempts), row.idem_key], [2, null], 'ended: counted, its key let go');
    const slowCharge = await db.get('SELECT * FROM rundown_picture_charges WHERE idem_key = ?', [slowKey.replace(/-default$/, '')]);
    assert.deepStrictEqual([slowCharge.basis, Number(slowCharge.cost_usd)], ['measured', 0.03], 'what a failed run reported it cost is counted');
    assert.ok(Math.abs((await pictures.spend()).usd - (beforeEnd - Number(slowCharge.ceiling_usd) + 0.03)) < 1e-9, 'its booking at the ceiling became what AI measured');

    // A confirmed failure is never replayed: each try after it, and the art upgrade after frames alone, is new work.
    await settings({ model: 'openai/gpt-image-1-mini' });
    const id2 = await stream('Failed then new');
    await pictures.ensure({ id: id2, user_id: goose }, { id: goose }, await writeEpisode(id2, 'replay'), []);
    setImage(async () => ({ ok: false, status: 500, code: 'internal', detail: 'the provider broke' }));
    setRun(async () => null);
    resetCalls();
    await pictures.tick({ force: true, streamId: id2 });
    await pictures.tick({ force: true, streamId: id2 });
    setFrames({ state: 'ready', frames: someFrames, times: [60, 300, 900, 1500] });
    assert.strictEqual((await pictures.tick({ force: true, streamId: id2 })).status, 'done', 'frames alone make the picture');
    setImage(async () => ({ ok: true, b64: fixtures.PNG_1X1, model: 'flux', cost_usd: 0 }));
    const up = await pictures.tick({ force: true, streamId: id2 });
    assert.deepStrictEqual([up.upgrade, up.art], [true, true]);
    const keys = imageCalls.map((c) => c.idempotencyKey);
    assert.strictEqual(keys.length, 4);
    assert.strictEqual(new Set(keys).size, 4, 'no ended key is asked again: ' + keys.join(', '));
    setFrames({ state: 'none', why: 'no recording' });

    // The desk rewrites the episode while its picture is being made: the old result never lands on the new row.
    const id3 = await stream('Rewritten mid-picture');
    const ep3 = await writeEpisode(id3, 'rewrite');
    await pictures.ensure({ id: id3, user_id: goose }, { id: goose }, ep3, []);
    const before = (await pictures.spend()).usd;
    setImage(async () => {
        await db.run('DELETE FROM rundown_pictures WHERE stream_id = ?', [id3]);
        await pictures.ensure({ id: id3, user_id: goose }, { id: goose }, ep3, []);
        return { ok: true, b64: fixtures.PNG_1X1, model: 'gpt-image-1-mini', cost_usd: 0.25, run_id: 'run_stale' };
    });
    let o = await pictures.tick({ force: true, streamId: id3 });
    assert.strictEqual(o.status, 'fenced', 'the stale result is fenced');
    row = await db.get('SELECT * FROM rundown_pictures WHERE stream_id = ?', [id3]);
    assert.deepStrictEqual([row.status, row.media_url], ['pending', null], 'the new row is untouched');
    assert.ok(Math.abs((await pictures.spend()).usd - before - 0.25) < 1e-9, 'what the stale work cost is still counted');
    // An owner's remake while the named ask is out: refused, and the picture that was asked for lands.
    let remakeErr = null;
    setImage(async () => {
        remakeErr = await pictures.remake(id3).then(() => null, (e) => e);
        return { ok: true, b64: fixtures.PNG_1X1, model: 'gpt-image-1-mini', cost_usd: 0 };
    });
    o = await pictures.tick({ force: true, streamId: id3 });
    assert.strictEqual(remakeErr && remakeErr.status, 409, 'a remake waits for the work under way');
    assert.strictEqual(o.status, 'done');
    setImage(async () => ({ ok: true, b64: fixtures.PNG_1X1, model: 'gpt-image-1-mini', cost_usd: 0.04, run_id: 'run_pic_1' }));
    setRun();
    art.framesOf = realFramesOf;
}

// ── AI-ROUTE-02 review (3): the network route gets what is left of the cap; paid work is counted once, stored or not;
//    a cap wait is not one of an upgrade's tries ─
{
    setFrames({ state: 'none', why: 'no recording' });
    await settings({ model: 'auto', monthly_cap_usd: 5 });
    const id = await stream('Auto under the cap');
    await pictures.ensure({ id, user_id: goose }, { id: goose }, await writeEpisode(id, 'capleft'), []);
    const spent = (await pictures.spend()).usd;
    setRun(async () => ({ id: 'run_cap', status: 'succeeded', output: { images: [{ b64: fixtures.PNG_1X1 }] }, usage: { cost_usd: 0.01 } }));
    resetCalls();
    assert.strictEqual((await pictures.tick({ force: true, streamId: id })).status, 'done');
    assert.ok(Math.abs(runCalls[0].input.max_cost_usd - (5 - spent)) < 1e-9, 'the route is asked within what is left: ' + runCalls[0].input.max_cost_usd);

    // Paid, then Media fails every time: still not stored, and it was paid for once.
    await settings({ model: 'openai/gpt-image-1-mini' });
    const id2 = await stream('Paid, never stored');
    await pictures.ensure({ id: id2, user_id: goose }, { id: goose }, await writeEpisode(id2, 'paidlost'), []);
    const before = (await pictures.spend()).usd;
    setImage(async () => ({ ok: true, b64: fixtures.PNG_1X1, model: 'gpt-image-1-mini', cost_usd: 0.5, run_id: 'run_paid' }));
    const realUpload = media.uploadFile;
    media.uploadFile = async () => { throw new Error('Media is down'); };
    resetCalls();
    for (let i = 0; i < 4; i++) await pictures.tick({ force: true, streamId: id2 });
    media.uploadFile = realUpload;
    const r2 = await db.get('SELECT * FROM rundown_pictures WHERE stream_id = ?', [id2]);
    assert.deepStrictEqual([r2.status, Number(r2.attempts), r2.media_url], ['pending', 4, null], 'not stored');
    assert.strictEqual(new Set(imageCalls.map((c) => c.idempotencyKey)).size, 1, 'the paid work is asked again, never bought again');
    assert.ok(Math.abs((await pictures.spend()).usd - before - 0.5) < 1e-9, 'counted against the cap once: ' + ((await pictures.spend()).usd - before));
    assert.strictEqual(Number(r2.cost_usd), 0.5);

    // A frames picture whose art is due while the cap is reached: the wait is not a try, whatever how many turns.
    setFrames({ state: 'ready', frames: someFrames, times: [60, 300, 900, 1500] });
    setImage(async () => ({ ok: false, status: 404, code: 'route.unavailable', detail: 'no route default.image' }));
    setRun(async () => null);
    const id3 = await stream('Frames at the cap');
    await pictures.ensure({ id: id3, user_id: goose }, { id: goose }, await writeEpisode(id3, 'capframes'), []);
    assert.strictEqual((await pictures.tick({ force: true, streamId: id3 })).status, 'done');
    await settings({ monthly_cap_usd: (await pictures.spend()).usd });
    resetCalls();
    for (let i = 0; i < pictures._test.MAX_ART_ATTEMPTS + 1; i++) {
        const o = await pictures.tick({ force: true, streamId: id3 });
        assert.deepStrictEqual([o.upgrade, o.status], [true, 'cap'], 'a cap wait');
    }
    const r3 = await db.get('SELECT * FROM rundown_pictures WHERE stream_id = ?', [id3]);
    assert.strictEqual(imageCalls.length, 0, 'nothing is asked at the cap');
    assert.deepStrictEqual([r3.status, Number(r3.attempts)], ['done', 0], 'no try spent waiting for the cap');
    assert.ok(/^art: /.test(r3.error), 'still waiting for its art: ' + r3.error);
    assert.ok(String(r3.next_attempt_at).slice(0, 10) === `${new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1)).toISOString().slice(0, 10)}`, 'back next month: ' + r3.next_attempt_at);
    await settings({ model: 'openai/gpt-image-1-mini', monthly_cap_usd: 5 });
    setImage(async () => ({ ok: true, b64: fixtures.PNG_1X1, model: 'gpt-image-1-mini', cost_usd: 0.04, run_id: 'run_pic_1' }));
    setRun();
    art.framesOf = realFramesOf;
}

// ── AI-ROUTE-02 review C1–C3 (money): Live's own ledger is the cap's only authority (AI binds max_cost_usd only to a
//    Balance hold, and a Live service run has no payer); an ask whose end is unknown keeps its key and stays booked;
//    what is counted is what AI measured, and a picture with no reported cost is never free ─
{
    setFrames({ state: 'none', why: 'no recording' });
    await settings({ model: 'auto' });
    const fresh = async (word) => { const id = await stream(`Money ${word}`); await pictures.ensure({ id, user_id: goose }, { id: goose }, await writeEpisode(id, word), []); return id; };
    const rowOf = (id) => db.get('SELECT * FROM rundown_pictures WHERE stream_id = ?', [id]);
    const chargesOf = (id) => db.all('SELECT * FROM rundown_picture_charges WHERE stream_id = ? ORDER BY charged_at, idem_key', [id]);
    const near = (p, q) => Math.abs(Number(p) - Number(q)) < 1e-9;
    const LEFT = 0.1;
    let spent = (await pictures.spend()).usd;
    await settings({ monthly_cap_usd: spent + LEFT });

    // C3: an ask is booked 'open' at what is left of the cap before it goes out, and counts at that until it ends.
    const a = await fresh('opena');
    const b = await fresh('openb');
    setRun(async () => ({ id: 'run_open', status: 'running' }));
    resetCalls();
    assert.strictEqual((await pictures.tick({ force: true, streamId: a })).status, 'in_flight');
    const aKey = (await rowOf(a)).idem_key;
    let [ca] = await chargesOf(a);
    assert.deepStrictEqual([ca.basis, near(ca.ceiling_usd, LEFT), near(ca.cost_usd, LEFT)], ['open', true, true], 'booked open at what was left: ' + JSON.stringify(ca));
    assert.ok(near(runCalls[0].input.max_cost_usd, LEFT), 'and sent with that ceiling');
    assert.ok(near((await pictures.spend()).usd, spent + LEFT), 'an open ask counts at its ceiling');
    // While it is open, no other picture is asked: the remainder is its (a wait, not a try).
    setRun(async () => { throw new Error('no second ask while one is open'); });
    resetCalls();
    let o = await pictures.tick({ force: true, streamId: b });
    assert.strictEqual(o.status, 'budget', 'b waits for a: ' + JSON.stringify(o));
    assert.strictEqual(runCalls.length, 0, 'b was not asked');
    let rb = await rowOf(b);
    assert.deepStrictEqual([rb.status, Number(rb.attempts), rb.idem_key], ['pending', 0, null], 'a budget wait is not a try');
    // Its own replay is never held back, even with the cap lowered under what is counted: the same key, the same ceiling.
    await settings({ monthly_cap_usd: 0.000001 });
    setRun(async () => ({ id: 'run_open', status: 'running' }));
    resetCalls();
    assert.strictEqual((await pictures.tick({ force: true, streamId: a })).status, 'in_flight', 'its own work is asked again at the cap');
    assert.deepStrictEqual([runCalls[0].opts.idempotencyKey, near(runCalls[0].input.max_cost_usd, LEFT)], [aKey, true], 'same key, same ceiling');
    // C1: an exception once the ask may have gone out is not an answer: still in flight, its key kept, no try spent.
    setRun(async () => { throw new Error('socket hang up'); });
    assert.strictEqual((await pictures.tick({ force: true, streamId: a })).status, 'in_flight');
    let ra = await rowOf(a);
    assert.deepStrictEqual([Number(ra.attempts), ra.idem_key], [0, aKey], 'kept, not counted');
    assert.strictEqual((await chargesOf(a))[0].basis, 'open', 'still booked open');
    // C2: it ends with a picture and AI reported no cost: never booked as free, it stays at its ceiling.
    await settings({ monthly_cap_usd: spent + LEFT });
    setRun(async () => ({ id: 'run_open', status: 'succeeded', output: { images: [{ b64: fixtures.PNG_1X1 }] }, provenance: { model: 'flux' } }));
    assert.strictEqual((await pictures.tick({ force: true, streamId: a })).status, 'done');
    [ca] = await chargesOf(a);
    assert.deepStrictEqual([ca.basis, near(ca.cost_usd, LEFT), ca.run_id], ['unmeasured', true, 'run_open'], 'no reported cost: counted at its ceiling: ' + JSON.stringify(ca));
    const shown = await pictures.status();
    assert.ok(shown.spend.unmeasured_usd >= LEFT - 1e-9 && near(shown.spend.open_usd, 0), 'the admin view says which: ' + JSON.stringify(shown.spend));
    // A late answer that does report its cost replaces the estimate, once.
    assert.strictEqual(await pictures._test.settle(a, { key: aKey, cost_usd: 0.02, run_id: 'run_open' }), true);
    assert.strictEqual(await pictures._test.settle(a, { key: aKey, cost_usd: 0.02, run_id: 'run_open' }), false, 'never counted twice');
    assert.ok(near((await pictures.spend()).usd, spent + 0.02), 'what AI measured, once');
    // The month has room again: b is asked, within what is left.
    setRun(async () => ({ id: 'run_b', status: 'succeeded', output: { images: [{ b64: fixtures.PNG_1X1 }] }, usage: { cost_usd: 0.01 } }));
    resetCalls();
    assert.strictEqual((await pictures.tick({ force: true, streamId: b })).status, 'done');
    assert.ok(near(runCalls[0].input.max_cost_usd, LEFT - 0.02), 'what is left after a: ' + runCalls[0].input.max_cost_usd);
    assert.deepStrictEqual((await chargesOf(b)).map((c) => [c.basis, Number(c.cost_usd)]), [['measured', 0.01]]);

    // C3: two workers booking at once never both spend the remainder (one lock, one open ask).
    spent = (await pictures.spend()).usd;
    const c = await fresh('lockc');
    const d = await fresh('lockd');
    const w = async (sql, params) => Number(((await db.run(sql, params)) || {}).changes) > 0;
    const both = await Promise.all([c, d].map(async (id) => pictures._test.book(await rowOf(id), w, { cap: spent + LEFT, promptHash: 'h', model: 'auto', size: '1536x1024' })));
    assert.strictEqual(both.filter((x) => x.key).length, 1, 'one is booked: ' + JSON.stringify(both));
    assert.strictEqual(both.filter((x) => x.wait && x.wait.kind === 'budget').length, 1, 'the other waits');
    // C1: the booked one's row is deleted (a desk rewrite) while it is out: nobody will ask it again, so it is closed at
    // its ceiling, still counted, and no longer holds the remainder.
    const booked = [c, d][both.findIndex((x) => x.key)];
    await db.run('DELETE FROM rundown_pictures WHERE stream_id = ?', [booked]);
    const after = await pictures.status();
    assert.deepStrictEqual((await chargesOf(booked)).map((x) => [x.basis, near(x.cost_usd, LEFT)]), [['unmeasured', true]], 'given up on: counted at its ceiling');
    assert.ok(near(after.spend.usd, spent + LEFT), 'and still counted');
    await settings({ monthly_cap_usd: 5 });
    const other = [c, d].find((id) => id !== booked);
    setRun(async () => ({ id: 'run_other', status: 'succeeded', output: { images: [{ b64: fixtures.PNG_1X1 }] }, usage: { cost_usd: 0 } }));
    assert.strictEqual((await pictures.tick({ force: true, streamId: other })).status, 'done', 'the other is asked now');

    // AI's windowed quota (429 quota.exceeded, Retry-After) is waited out by it, not until next month; its made-pictures
    // per day (image.daily_cap) waits for the next UTC day; neither is a try.
    const kindOf = pictures._test.kindOf;
    assert.strictEqual(kindOf({ status: 429, code: 'quota.exceeded', detail: 'quota exceeded for service live: 10 per hour' }), 'quota');
    assert.strictEqual(kindOf({ status: 429, code: 'image.daily_cap', detail: 'made pictures per person per UTC day' }), 'daily');
    const q = await fresh('quota');
    setRun(async () => ({ id: null, status: 'unanswered', phase: 'create', in_flight: false, error: { status: 429, code: 'quota.exceeded', detail: 'quota exceeded', retry_after_seconds: 3600 } }));
    o = await pictures.tick({ force: true, streamId: q });
    const rq = await rowOf(q);
    assert.deepStrictEqual([o.status, Number(rq.attempts)], ['wait', 0], 'a quota wait: ' + rq.error);
    assert.ok(Date.parse(`${String(rq.next_attempt_at).replace(' ', 'T')}Z`) < Date.now() + 2 * 3600e3, 'back after its Retry-After, not next month');
    assert.deepStrictEqual((await chargesOf(q)).map((x) => [x.basis, Number(x.cost_usd)]), [['measured', 0]], 'a refused ask costs nothing and holds nothing');
    setRun();
    setImage(async () => ({ ok: true, b64: fixtures.PNG_1X1, model: 'gpt-image-1-mini', cost_usd: 0.04, run_id: 'run_pic_1' }));
    await settings({ model: 'openai/gpt-image-1-mini', monthly_cap_usd: 5 });
    art.framesOf = realFramesOf;
}

// ── AI-ROUTE-02 review of 7d88ad7f: the previous release beside this one, and words taken back while they wait ─
{
    setFrames({ state: 'none', why: 'no recording' });
    await settings({ model: 'auto', monthly_cap_usd: 5 });
    const fresh = async (word) => { const id = await stream(`Late ${word}`); await pictures.ensure({ id, user_id: goose }, { id: goose }, await writeEpisode(id, word), []); return id; };
    const near = (p, q) => Math.abs(Number(p) - Number(q)) < 1e-9;
    // N-1 (docs/deploy.md: a previous-release process may still work on the migrated database): this release asked once
    // and the run failed (a charge of 0 for the stream), then the previous release made the picture and added its cost
    // to the row, as it always did, with no charge. That cost is the month's too.
    const n1 = await fresh('nminusone');
    setRun(async () => ({ id: 'run_n1', status: 'failed', error: { code: 'provider.http', detail: 'the provider broke' } }));
    assert.strictEqual((await pictures.tick({ force: true, streamId: n1 })).status, 'retry');
    assert.strictEqual((await db.all('SELECT 1 FROM rundown_picture_charges WHERE stream_id = ?', [n1])).length, 1, 'this release booked it');
    const beforeOld = (await pictures.spend()).usd;
    await db.run("UPDATE rundown_pictures SET status = 'done', cost_usd = COALESCE(cost_usd, 0) + 0.04, media_url = 'https://openvibe.media/f/old.jpg', done_at = ov_now() WHERE stream_id = ?", [n1]);
    assert.ok(near((await pictures.spend()).usd, beforeOld + 0.04), 'the previous release\'s picture counts against the cap: ' + JSON.stringify(await pictures.spend()));
    // and a picture this release paid and counted is not counted twice by that fallback.
    const n2 = await fresh('ledgered');
    setRun(async () => ({ id: 'run_n2', status: 'succeeded', output: { images: [{ b64: fixtures.PNG_1X1 }] }, usage: { cost_usd: 0.1 } }));
    const beforeNew = (await pictures.spend()).usd;
    assert.strictEqual((await pictures.tick({ force: true, streamId: n2 })).status, 'done');
    setRun(async () => ({ id: 'run_n2b', status: 'succeeded', output: { images: [{ b64: fixtures.PNG_1X1 }] }, usage: { cost_usd: 0.2 } }));
    await pictures.remake(n2);
    assert.strictEqual((await pictures.tick({ force: true, streamId: n2 })).status, 'done');
    assert.ok(near((await pictures.spend()).usd, beforeNew + 0.3), 'counted once: ' + JSON.stringify(await pictures.spend()));

    // The streamer keeps themselves out of the Rundown while Media cuts the frames: the words are not sent.
    const out1 = await fresh('optout');
    setFrames(async () => {
        await read.setOptOut(goose, true);
        return { state: 'none', why: 'no recording' };
    });
    setRun(async () => { throw new Error('words taken back must not be sent'); });
    resetCalls();
    let o = await pictures.tick({ force: true, streamId: out1 });
    assert.strictEqual(runCalls.length, 0, 'nothing asked after the opt-out: ' + JSON.stringify(o));
    assert.strictEqual((await db.all('SELECT 1 FROM rundown_picture_charges WHERE stream_id = ?', [out1])).length, 0, 'and nothing booked');
    await read.setOptOut(goose, false);
    setFrames({ state: 'none', why: 'no recording' });
    // Staff take the episode down while the pinned model is asked: the fallback route never gets its words.
    await settings({ model: 'openai/gpt-image-1-mini' });
    const down = await fresh('takedown');
    setImage(async () => {
        await read.hide('episode', down);
        return { ok: false, status: 404, code: 'ai.model_not_found', detail: 'no such model' };
    });
    setRun(async () => { throw new Error('a hidden episode must not be sent to the route'); });
    resetCalls();
    o = await pictures.tick({ force: true, streamId: down });
    assert.deepStrictEqual([imageCalls.length, runCalls.length], [1, 0], 'the route is not asked for a hidden episode: ' + JSON.stringify(o));
    await db.run("UPDATE rundown_episodes SET status = 'live' WHERE stream_id = ?", [down]);
    setRun();
    setImage(async () => ({ ok: true, b64: fixtures.PNG_1X1, model: 'gpt-image-1-mini', cost_usd: 0.04, run_id: 'run_pic_1' }));
    art.framesOf = realFramesOf;
}

// ── AI-ROUTE-02 review of b4a85300: a take or topic taken down after the desk queued the picture, and a remake that
//    races an ask being booked ─
{
    setFrames({ state: 'none', why: 'no recording' });
    await settings({ model: 'auto', monthly_cap_usd: 5 });
    const rowOf = async (id) => await db.get('SELECT * FROM rundown_pictures WHERE stream_id = ?', [id]);
    const succeed = async () => ({ id: 'run_words', status: 'succeeded', output: { images: [{ b64: fixtures.PNG_1X1 }] }, usage: { cost_usd: 0.01 } });
    // The desk queued the picture with a take and a topic in its words; staff then take both down (read.hide).
    const h = await stream('Taken-down words');
    const eh = await writeEpisode(h, 'zebras');
    const topic = await db.get("INSERT INTO rundown_topics (slug, title, first_seen_at, last_seen_at) VALUES ('probe-hushed-topic', 'Hushedtopic', ov_now(), ov_now()) RETURNING id");
    await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, mentions, said_at)
        VALUES (?, ?, ?, 100, 200, 'The address bit', 'He read out Hushedaddress.', 'Hushedaddress is where she lives', 5, '[]', '{}', ov_now())`, [h, goose, topic.id]);
    const seg = await db.get("SELECT id FROM rundown_segments WHERE stream_id = ? AND take LIKE 'Hushedaddress%'", [h]);
    await pictures.ensure({ id: h, user_id: goose }, { id: goose }, eh, [{ title: 'Hushedtopic' }]);
    assert.ok(/Hushedaddress/.test((await rowOf(h)).source_text), 'the queued words held the take');
    await read.hide('segment', seg.id);
    await read.hide('topic', 'probe-hushed-topic');
    setRun(succeed);
    resetCalls();
    let o = await pictures.tick({ force: true, streamId: h });
    assert.strictEqual(o.status, 'done', JSON.stringify(o));
    assert.strictEqual(runCalls.length, 1);
    assert.ok(/zebras/.test(runCalls[0].input.prompt), 'the live words are sent');
    assert.ok(!/Hushedaddress/.test(runCalls[0].input.prompt), 'a take staff took down is not sent: ' + runCalls[0].input.prompt);
    assert.ok(!/Hushedtopic/.test(runCalls[0].input.prompt), 'a topic staff took down is not sent');
    assert.ok(!/Hushedaddress/.test((await rowOf(h)).source_text), 'the row keeps the words that were sent');

    // A take taken down while Media cuts the frames (after the turn read the words): nothing is sent this turn, it is not
    // a try, and the next turn sends the words without it.
    const w = await stream('Words taken down meanwhile');
    await pictures.ensure({ id: w, user_id: goose }, { id: goose }, await writeEpisode(w, 'walruses'), []);
    await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, mentions, said_at)
        VALUES (?, ?, NULL, 100, 200, 'The phone bit', 'He read out Hushedphone.', 'Hushedphone is her number', 5, '[]', '{}', ov_now())`, [w, goose]);
    const seg2 = await db.get("SELECT id FROM rundown_segments WHERE stream_id = ? AND take LIKE 'Hushedphone%'", [w]);
    setFrames(async () => { await read.hide('segment', seg2.id); return { state: 'none', why: 'no recording' }; });
    resetCalls();
    o = await pictures.tick({ force: true, streamId: w });
    assert.ok(!runCalls.some((c) => /Hushedphone/.test(c.input.prompt)), 'a take taken down meanwhile is not sent: ' + JSON.stringify(o));
    assert.strictEqual(runCalls.length, 0, 'nothing is sent on words that changed under the turn');
    assert.strictEqual((await db.all('SELECT 1 FROM rundown_picture_charges WHERE stream_id = ?', [w])).length, 0, 'and nothing booked');
    let rw = await rowOf(w);
    assert.deepStrictEqual([rw.status, Number(rw.attempts)], ['pending', 0], 'not a try');
    setFrames({ state: 'none', why: 'no recording' });
    o = await pictures.tick({ force: true, streamId: w });
    assert.strictEqual(o.status, 'done', JSON.stringify(o));
    assert.ok(/walruses/.test(runCalls[0].input.prompt) && !/Hushedphone/.test(runCalls[0].input.prompt), 'the next turn sends the live words');

    // A remake and an ask being booked at once: the ask is booked between the remake's look at the row and its write.
    // The remake must answer 409 and leave the booked work's key; it must not wipe it (the work would be paid, its
    // picture thrown away, and a second paid ask made).
    const rr = await stream('Remake races a booking');
    await pictures.ensure({ id: rr, user_id: goose }, { id: goose }, await writeEpisode(rr, 'racing'), []);
    const realRun = db.run;
    let booked = null;
    db.run = async function (sql, params) {
        if (!booked && /INSERT INTO rundown_pictures/.test(sql) && /ON CONFLICT \(stream_id\) DO UPDATE/.test(sql)) {
            db.run = realRun;
            await realRun.call(db, "UPDATE rundown_pictures SET status = 'working', claim_token = 'tok-race' WHERE stream_id = ?", [rr]);
            const claimed = await db.get('SELECT * FROM rundown_pictures WHERE stream_id = ?', [rr]);
            const write = async (s2, p2) => Number(((await realRun.call(db, `${s2} AND claim_token IS NOT DISTINCT FROM ?`, [...p2, 'tok-race'])) || {}).changes) > 0;
            booked = await pictures._test.book(claimed, write, { cap: 5, promptHash: 'x', model: 'auto', size: '1536x1024' });
        }
        return realRun.apply(this, arguments);
    };
    let status = null;
    try { await pictures.remake(rr); } catch (e) { status = e.status; } finally { db.run = realRun; }
    assert.ok(booked && booked.key, 'the race was run: ' + JSON.stringify(booked));
    assert.strictEqual(status, 409, 'a remake that meets an ask booked meanwhile answers 409');
    const rrRow = await rowOf(rr);
    assert.deepStrictEqual([rrRow.idem_key, rrRow.claim_token], [booked.key, 'tok-race'], 'the booked work keeps its key and claim');
    assert.deepStrictEqual((await db.all('SELECT basis FROM rundown_picture_charges WHERE stream_id = ?', [rr])).map((x) => x.basis), ['open'], 'and its booking stays open');
    // Settled here, so the rest of the file starts with no ask open.
    await pictures._test.settle(rr, { key: booked.key, cost_usd: 0 });
    await db.run("UPDATE rundown_pictures SET status = 'failed', idem_key = NULL, inflight_since = NULL WHERE stream_id = ?", [rr]);
    await settings({ model: 'openai/gpt-image-1-mini' });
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

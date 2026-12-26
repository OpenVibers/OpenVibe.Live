'use strict';
/**
 * Audio description (X1, consent plan 2026-10-31, "AI and data"): Live's scene notes become a WebVTT
 * `kind="descriptions"` track, timed into the silences between speech. Public and link VODs/clips are
 * described for anyone; a private one only answers its owner (server/ai/descriptions.js + the routes in
 * media-proxy/vods.js and clips.js). The AI's text may describe people; it never describes sex acts, and a
 * video with an explicit scene note gets no track at all (server/ai/explicit.js).
 *
 *   node test/audio-description.test.js
 */
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};

const VODS = {
    100: { id: 100, app_id: 'live', user_id: 3, stream_id: 500, title: 'Public VOD', visibility: 'public', is_public: 1, status: 'ready', duration_seconds: 60 },
    101: { id: 101, app_id: 'live', user_id: 3, stream_id: 500, title: 'Private VOD', visibility: 'private', is_public: 0, status: 'ready', duration_seconds: 60 },
    102: { id: 102, app_id: 'live', user_id: 3, stream_id: 501, title: 'Explicit VOD', visibility: 'public', is_public: 1, status: 'ready', duration_seconds: 30 },
    103: { id: 103, app_id: 'games', user_id: 3, stream_id: 500, title: 'Another app', visibility: 'public', is_public: 1, status: 'ready', duration_seconds: 60 },
    // Sound-caption fitting (review of 05582e96): two complementary views, a silent one, one with no duration field but
    // a closed history part, and one whose spoken line has no end.
    104: { id: 104, app_id: 'live', user_id: 3, stream_id: 502, title: 'Two views', visibility: 'public', is_public: 1, status: 'ready', duration_seconds: 60 },
    105: { id: 105, app_id: 'live', user_id: 3, stream_id: 504, title: 'Nobody speaks', visibility: 'public', is_public: 1, status: 'ready', duration_seconds: 60 },
    106: { id: 106, app_id: 'live', user_id: 3, stream_id: 505, title: 'History only', visibility: 'public', is_public: 1, status: 'ready' },
    107: { id: 107, app_id: 'live', user_id: 3, stream_id: 506, title: 'No end', visibility: 'public', is_public: 1, status: 'ready', duration_seconds: 60 },
    // A recording joined from two parts (stream 0-50 s, then 70-110 s after a reconnect), a VOD still recording, and a
    // finished VOD whose stream still has audio waiting for the transcriber.
    108: { id: 108, app_id: 'live', user_id: 3, stream_id: 507, title: 'Joined', visibility: 'public', is_public: 1, status: 'ready', duration_seconds: 90,
        recording: { id: 'rec-108', vod_id: 108, hls_url: 'joined.m3u8', parts: [
            { vod_id: 108, start_ms: 0, duration_ms: 50000, stream_offset_ms: 0 },
            { vod_id: 109, start_ms: 50000, duration_ms: 40000, stream_offset_ms: 70000 }] } },
    110: { id: 110, app_id: 'live', user_id: 3, stream_id: 508, title: 'Still recording', visibility: 'public', is_public: 1, status: 'recording', is_recording: 1, duration_seconds: 30 },
    111: { id: 111, app_id: 'live', user_id: 3, stream_id: 509, title: 'Tail pending', visibility: 'public', is_public: 1, status: 'ready', duration_seconds: 30 },
    // A recording joined at a 2 s reconnect (stream 0-50 s, then 52-92 s): a laugh at part 1's end and one at part 2's
    // opening, within a burst's 4 s of each other.
    113: { id: 113, app_id: 'live', user_id: 3, stream_id: 511, title: 'Laugh at the join', visibility: 'public', is_public: 1, status: 'ready', duration_seconds: 90,
        recording: { id: 'rec-113', vod_id: 113, hls_url: 'joined.m3u8', parts: [
            { vod_id: 113, start_ms: 0, duration_ms: 50000, stream_offset_ms: 0 },
            { vod_id: 114, start_ms: 50000, duration_ms: 40000, stream_offset_ms: 52000 }] } },
    // A spoken line that ends where it starts (a one-token sentence the transcriber gave no duration).
    112: { id: 112, app_id: 'live', user_id: 3, stream_id: 510, title: 'One instant', visibility: 'public', is_public: 1, status: 'ready', duration_seconds: 30 },
    // Descriptions on videos recorded in parts: VOD 116 is the second part of its stream (stream 600-660 s), VOD 118 a
    // recording joined from two parts (stream 0-50 s, then 70-110 s after a reconnect).
    116: { id: 116, app_id: 'live', user_id: 3, stream_id: 514, title: 'Part two', visibility: 'public', is_public: 1, status: 'ready', duration_seconds: 60 },
    118: { id: 118, app_id: 'live', user_id: 3, stream_id: 515, title: 'Joined, described', visibility: 'public', is_public: 1, status: 'ready', duration_seconds: 90,
        recording: { id: 'rec-118', vod_id: 118, hls_url: 'joined-118.m3u8', parts: [
            { vod_id: 118, start_ms: 0, duration_ms: 50000, stream_offset_ms: 0 },
            { vod_id: 119, start_ms: 50000, duration_ms: 40000, stream_offset_ms: 70000 }] } },
};
const CLIPS = {
    200: { id: 200, app_id: 'live', user_id: 3, stream_id: 500, vod_id: 100, title: 'Public clip', visibility: 'public', is_public: 1, status: 'ready', start_time: 3, end_time: 15, duration_seconds: 12 },
    201: { id: 201, app_id: 'live', user_id: 3, stream_id: 500, vod_id: 100, title: 'Private clip', visibility: 'private', is_public: 0, status: 'ready', start_time: 3, end_time: 15, duration_seconds: 12 },
    // A clip over a spoken line with no end (stream 506), and a clip late in a stream whose timeline holds 20000 sound
    // rows before it (stream 516).
    202: { id: 202, app_id: 'live', user_id: 3, stream_id: 506, title: 'No end, clipped', visibility: 'public', is_public: 1, status: 'ready', start_time: 0, end_time: 20, duration_seconds: 20 },
    203: { id: 203, app_id: 'live', user_id: 3, stream_id: 516, title: 'Late in a long stream', visibility: 'public', is_public: 1, status: 'ready', start_time: 1000, end_time: 1012, duration_seconds: 12 },
    204: { id: 204, app_id: 'live', user_id: 3, stream_id: 517, title: 'After 20000 lines', visibility: 'public', is_public: 1, status: 'ready', start_time: 1000, end_time: 1012, duration_seconds: 12 },
    // A clip over the line that ends where it starts (stream 510).
    205: { id: 205, app_id: 'live', user_id: 3, stream_id: 510, title: 'One instant, clipped', visibility: 'public', is_public: 1, status: 'ready', start_time: 0, end_time: 20, duration_seconds: 20 },
};

function cuesOf(vtt) {
    const out = [];
    const re = /(\d{2}:\d{2}:\d{2}\.\d{3}) --> (\d{2}:\d{2}:\d{2}\.\d{3})\n([^\n]+)/g;
    let m;
    const sec = (t) => {
        const [h, mm, rest] = t.split(':');
        const [s, ms] = rest.split('.');
        return Number(h) * 3600 + Number(mm) * 60 + Number(s) + Number(ms) / 1000;
    };
    while ((m = re.exec(vtt))) out.push({ start: sec(m[1]), end: sec(m[2]), text: m[3] });
    return out;
}

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    // Fixed ids: the Media stubs below name them, and the person the owner check expects.
    await raw.prepare(`INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?)`)
        .run(3, 'alice', 'alice', 'a'.repeat(32));
    await raw.prepare(`INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?)`)
        .run(4, 'bob', 'bob', 'b'.repeat(32));
    const alice = 3;
    for (const [id, title] of [[500, 'Described stream'], [501, 'Explicit stream'], [502, 'Two views'], [503, 'Re-pointed'],
        [504, 'Nobody speaks'], [505, 'History only'], [506, 'No end'], [507, 'Joined'], [508, 'Still recording'], [509, 'Tail pending'],
        [510, 'One instant'], [511, 'Laugh at the join'], [514, 'Part two'], [515, 'Joined, described'], [516, 'Long stream'],
        [517, 'Talkative stream']]) {
        await raw.prepare(`INSERT INTO streams (id, user_id, title, category, protocol, is_live, started_at) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, 'irl', 'rtmp', 1, ov_now())`)
            .run(id, alice, title);
    }
    const s500 = 500, s501 = 501;

    // Scene notes: one in a gap, one during speech, and an explicit note on another stream.
    await db.addStreamMemory({ stream_id: s500, user_id: alice, offset_seconds: 5, description: 'A person in a red coat opens a blue door.' });
    await db.addStreamMemory({ stream_id: s500, user_id: alice, offset_seconds: 9, description: 'A dog sleeps on the sofa.' });
    await db.addStreamMemory({ stream_id: s501, user_id: alice, offset_seconds: 5, description: 'A person waves at the camera.' });
    await db.addStreamMemory({ stream_id: s501, user_id: alice, offset_seconds: 12, description: 'The streamer is having sex on camera.' });
    await db.addTimelineEvents([
        { stream_id: s500, user_id: alice, vod_id: 100, kind: 'speech', start_sec: 0, end_sec: 4, text: 'Hello and welcome.' },
        { stream_id: s500, user_id: alice, vod_id: 100, kind: 'speech', start_sec: 8, end_sec: 12, text: 'Today we build a table.' },
        // What the classifier heard, both during speech.
        { stream_id: s500, user_id: alice, vod_id: 100, kind: 'sound', start_sec: 2, end_sec: 3, label: 'Applause', confidence: 0.8 },
        { stream_id: s500, user_id: alice, vod_id: 100, kind: 'sound', start_sec: 9, end_sec: 10, label: 'Laughter', confidence: 0.9 },
    ]);

    await db.addTimelineEvents([
        // VOD 104: its linked view holds the longer text (a row stamped 104 from stream 503), its stream's own view a
        // late line the link never saw; a laugh is heard during that late line.
        { stream_id: 503, user_id: alice, vod_id: 104, kind: 'speech', start_sec: 0, end_sec: 4, text: 'A long opening line that has far more words in it than the late line does, by a lot.' },
        { stream_id: 502, user_id: alice, kind: 'speech', start_sec: 20, end_sec: 26, text: 'Late line.' },
        { stream_id: 502, user_id: alice, kind: 'sound', start_sec: 21, end_sec: 22, label: 'Laughter', confidence: 0.9 },
        // VOD 105: sounds, and it is known that nobody spoke.
        { stream_id: 504, user_id: alice, kind: 'sound', start_sec: 10, end_sec: 11, label: 'Laughter', confidence: 0.9 },
        // VOD 106 (stream time; its part is 100-130 s): a line that starts before the part and runs into it, a laugh
        // inside that line, a laugh in a silence, and applause during the last line, 3 s before the part ends.
        { stream_id: 505, user_id: alice, kind: 'speech', start_sec: 95, end_sec: 102, text: 'Starting soon, and here we go.' },
        { stream_id: 505, user_id: alice, kind: 'sound', start_sec: 101, end_sec: 101.5, label: 'Laughter', confidence: 0.9 },
        { stream_id: 505, user_id: alice, kind: 'sound', start_sec: 110, end_sec: 111, label: 'Laughter', confidence: 0.9 },
        { stream_id: 505, user_id: alice, kind: 'speech', start_sec: 124, end_sec: 129.9, text: 'And that is the end of it.' },
        { stream_id: 505, user_id: alice, kind: 'sound', start_sec: 127, end_sec: 128, label: 'Applause', confidence: 0.8 },
        // VOD 107: a spoken line with no end, and a laugh right after it starts.
        { stream_id: 506, user_id: alice, kind: 'speech', start_sec: 0, end_sec: null, text: 'Hello there.' },
        { stream_id: 506, user_id: alice, kind: 'sound', start_sec: 1, end_sec: 2, label: 'Laughter', confidence: 0.9 },
    ]);
    await db.run(`INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id, detail) VALUES (?, 'part', ?, ?, ?, ?)`,
        [505, 100, 130, 106, JSON.stringify({ part: 1 })]);
    await db.addTimelineEvents([
        // VOD 108: a laugh during the last line of part 1 (stream 45-49.9 s); part 2 opens in silence.
        { stream_id: 507, user_id: alice, kind: 'speech', start_sec: 45, end_sec: 49.9, text: 'See you after the break.' },
        { stream_id: 507, user_id: alice, kind: 'sound', start_sec: 48, end_sec: 49, label: 'Laughter', confidence: 0.9 },
        { stream_id: 507, user_id: alice, kind: 'speech', start_sec: 80, end_sec: 84, text: 'We are back.' },
        // VODs 110 and 111: the transcribed audio ends at 10 s, a laugh at its last line; what follows is not written yet.
        { stream_id: 508, user_id: alice, kind: 'speech', start_sec: 0, end_sec: 9.8, text: 'Hold on, one second.' },
        { stream_id: 508, user_id: alice, kind: 'sound', start_sec: 9, end_sec: 9.5, label: 'Laughter', confidence: 0.9 },
        { stream_id: 509, user_id: alice, kind: 'speech', start_sec: 0, end_sec: 9.8, text: 'Hold on, one second.' },
        { stream_id: 509, user_id: alice, kind: 'sound', start_sec: 9, end_sec: 9.5, label: 'Laughter', confidence: 0.9 },
        // VOD 112: a laugh during the first line, then "Yes." said at 5.5 s with no duration (Parakeet's t0 = t1).
        { stream_id: 510, user_id: alice, kind: 'speech', start_sec: 0, end_sec: 4, text: 'So that is the plan.' },
        { stream_id: 510, user_id: alice, kind: 'speech', start_sec: 5.5, end_sec: 5.5, text: 'Yes.' },
        { stream_id: 510, user_id: alice, kind: 'sound', start_sec: 2, end_sec: 3, label: 'Laughter', confidence: 0.9 },
        { stream_id: 511, user_id: alice, kind: 'sound', start_sec: 48, end_sec: 49.5, label: 'Laughter', confidence: 0.9 },
        { stream_id: 511, user_id: alice, kind: 'sound', start_sec: 52, end_sec: 53, label: 'Laughter', confidence: 0.9 },
    ]);

    // ── The cue builder on its own: gaps, no overlap, dedupe, and the explicit fail-closed rule ──
    const { cueList, buildVtt, gapStart } = require('../server/ai/descriptions');
    const speech = [{ start: 0, end: 4 }, { start: 8, end: 12 }];
    const list = cueList([
        { at: 5, text: 'A person in a red coat opens a blue door.' },
        { at: 9, text: 'A dog sleeps on the sofa.' },
        { at: 5, text: 'A person in a red coat opens a blue door.' },
    ], speech, 60);
    assert.strictEqual(list.length, 2, 'a repeated note becomes one cue');
    for (const cue of list) {
        assert.ok(cue.end > cue.start, 'a cue has duration');
        for (const s of speech) {
            assert.ok(cue.end <= s.start + 0.001 || cue.start >= s.end - 0.001, `cue "${cue.text}" does not overlap speech ${s.start}-${s.end}`);
        }
    }
    assert.ok(list.find((c) => /dog/.test(c.text)).start >= 12.3, 'a note during speech waits for the next silence');
    assert.ok(gapStart(5, 3, speech, 60) != null, 'a gap can be found at the note');
    assert.ok(buildVtt(list).startsWith('WEBVTT\n'), 'WebVTT header');
    assert.deepStrictEqual(cueList([{ at: 5, text: 'A person waves.' }, { at: 12, text: 'sexual acts on camera' }], speech, 60), [], 'one explicit note means no track');
    assert.deepStrictEqual(cueList([{ at: 5, text: 'A nude figure drawing session.' }], speech, 60).length, 1, 'nudity is art, not explicit');

    // ── The routes, with Media stubbed ──
    const media = require('../server/media-client');
    const notFound = (what) => new media.MediaApiError(`${what} not found`, 404, { error: `${what} not found` });
    media.getVod = async (id) => { const v = VODS[Number(id)]; if (!v) throw notFound('VOD'); return { ...v }; };
    media.getClip = async (id) => { const c = CLIPS[Number(id)]; if (!c) throw notFound('Clip'); return { ...c }; };

    const express = require('express');
    const app = express();
    // optionalAuth leaves an already-present req.user alone; this stands in for a signed-in Live session.
    app.use((req, res, next) => {
        const as = req.headers['x-test-user'];
        if (as) req.user = { id: Number(as), username: as === '3' ? 'alice' : 'bob', role: 'user' };
        next();
    });
    app.use('/api/vods', require('../server/media-proxy/vods'));
    app.use('/api/clips', require('../server/media-proxy/clips'));
    const server = http.createServer(app).listen(0);
    await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
    const get = (path, headers = {}) => new Promise((resolve, reject) => {
        http.get({ port: server.address().port, path, headers }, (res) => {
            let body = '';
            res.on('data', (c) => { body += c; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
        }).on('error', reject);
    });

    // Public VOD: a descriptions track for anyone.
    const pub = await get('/api/vods/100/descriptions.vtt');
    assert.strictEqual(pub.status, 200);
    assert.match(pub.headers['content-type'], /^text\/vtt/);
    assert.match(pub.headers['cache-control'], /public/);
    const pubCues = cuesOf(pub.body);
    assert.strictEqual(pubCues.length, 2);
    assert.ok(pubCues.some((c) => /red coat/.test(c.text)));
    assert.ok(pubCues.some((c) => /dog/.test(c.text)));
    assert.ok(pubCues.find((c) => /dog/.test(c.text)).start >= 12.3, 'the route keeps the note out of speech');

    // Private VOD: the missing-VOD answer until its owner asks; the owner and nobody else gets the track.
    const privAnon = await get('/api/vods/101/descriptions.vtt');
    assert.strictEqual(privAnon.status, 404, 'a private VOD is not described for a visitor');
    assert.deepStrictEqual(privAnon.body, JSON.stringify({ error: 'VOD not found' }));
    const privOther = await get('/api/vods/101/descriptions.vtt', { 'x-test-user': '4' });
    assert.strictEqual(privOther.status, 404, 'not for another person');
    const privOwner = await get('/api/vods/101/descriptions.vtt', { 'x-test-user': '3' });
    assert.strictEqual(privOwner.status, 200, 'the owner asks and gets it');
    assert.match(privOwner.headers['cache-control'], /private/);

    // A video with an explicit scene note: no track, not even for its owner.
    for (const who of [null, '3']) {
        const r = await get('/api/vods/102/descriptions.vtt', who ? { 'x-test-user': who } : {});
        assert.strictEqual(r.status, 404, 'explicit scenes are never described');
    }

    // Another app's media is not Live's to describe.
    assert.strictEqual((await get('/api/vods/103/descriptions.vtt')).status, 404);

    // A clip: the source notes inside its window, in the clip's own time, between speech.
    const clip = await get('/api/clips/200/descriptions.vtt');
    assert.strictEqual(clip.status, 200);
    const clipCues = cuesOf(clip.body);
    assert.strictEqual(clipCues.length, 2, 'both notes fall inside the clip window');
    assert.ok(clipCues.every((c) => c.end <= 12.001), 'clip cues stay inside the clip');
    assert.ok(clipCues.find((c) => /red coat/.test(c.text)).start <= 2.1, 'a note moves into the clip time');
    assert.strictEqual((await get('/api/clips/201/descriptions.vtt')).status, 404, 'a private clip needs its owner');
    assert.strictEqual((await get('/api/clips/201/descriptions.vtt', { 'x-test-user': '3' })).status, 200);

    // Sound captions: as heard by default; `?fit=speech` moves them into the silences, as the descriptions are.
    const heard = JSON.parse((await get('/api/vods/100/sounds')).body).cues;
    assert.deepStrictEqual(heard.map((c) => [c.start, c.text]), [[2, '[applause]'], [9, '[laughter]']], 'unchanged without the opt-in');
    const fit = await get('/api/vods/100/sounds?fit=speech');
    assert.strictEqual(fit.status, 200);
    const fitCues = JSON.parse(fit.body).cues;
    assert.deepStrictEqual(fitCues.map((c) => c.text), ['[applause]', '[laughter]']);
    for (const cue of fitCues) {
        for (const s of speech) assert.ok(cue.end <= s.start || cue.start >= s.end, `${cue.text} ${cue.start}-${cue.end} stays off speech ${s.start}-${s.end}`);
    }
    assert.deepStrictEqual(fitCues.map((c) => c.start), [4.35, 12.35], 'each waits for the next silence');
    assert.strictEqual((await get('/api/vods/101/sounds?fit=speech')).status, 404, 'a private VOD stays private');

    // fit-complementary-empty-unavailable-timings (review of 05582e96, C1).
    const fitOf = async (id) => { const r = await get(`/api/vods/${id}/sounds?fit=speech`); assert.strictEqual(r.status, 200); return { ...JSON.parse(r.body), headers: r.headers }; };
    // Complementary views: both count. The linked view alone (it has more text) knew only 0-4 s, so the laugh sat on
    // the late line at 20-26 s; with the union it waits for the silence after it.
    const both = await fitOf(104);
    assert.strictEqual(both.fit, 'speech');
    assert.deepStrictEqual(both.cues, [{ start: 26.35, end: 27.85, text: '[laughter]' }], 'a line only the stream view knows is still speech');
    const { vodSpeech } = require('../server/ai/descriptions');
    assert.deepStrictEqual(await vodSpeech(VODS[104]), [{ start: 0, end: 4 }, { start: 20, end: 26 }], 'the speech is the union of both views');
    // Known silence is [], and the cues stay where they were heard.
    assert.deepStrictEqual(await vodSpeech(VODS[105]), [], 'verified: nobody spoke');
    const silent = await fitOf(105);
    assert.deepStrictEqual([silent.fit, silent.cues], ['speech', [{ start: 10, end: 11.5, text: '[laughter]' }]], 'empty speech: fitted as silence');
    // A spoken line with no end is not silence: unknown, so no cue is fitted as if nobody spoke.
    assert.strictEqual(await vodSpeech(VODS[107]), null, 'a line without an end is unknown timing');
    const noEnd = await fitOf(107);
    assert.deepStrictEqual([noEnd.fit, noEnd.cues], ['unknown', []], 'unknown speech: no fitted cues');
    assert.match(noEnd.headers['cache-control'], /no-store/, 'an unknown answer is asked again, never cached');
    assert.deepStrictEqual(JSON.parse((await get('/api/vods/107/sounds')).body).cues.map((c) => c.start), [1], 'without the opt-in: as heard');
    // A failed timeline read is unknown too, never an empty timeline (either view).
    const realByVod = db.getTimelineByVod, realTimeline = db.getTimeline;
    try {
        db.getTimelineByVod = async () => { throw new Error('read failed'); };
        assert.strictEqual(await vodSpeech(VODS[104]), null, 'the linked view failed: unknown');
        assert.deepStrictEqual((await fitOf(104)).fit, 'unknown');
        db.getTimelineByVod = realByVod;
        db.getTimeline = async (id, opts = {}) => { if (opts.kind !== 'sound') throw new Error('read failed'); return realTimeline(id, opts); };
        assert.strictEqual(await vodSpeech(VODS[104]), null, 'the stream view failed: unknown');
        const failed = await fitOf(104);
        assert.deepStrictEqual([failed.fit, failed.cues], ['unknown', []], 'a failed read never fits cues as if nobody spoke');
    } finally {
        db.getTimelineByVod = realByVod;
        db.getTimeline = realTimeline;
    }

    // fit-history-only-duration-and-end-bound (C3): VOD 106 has no duration field, but its history part ends 30 s in.
    const hist = await fitOf(106);
    assert.strictEqual(hist.fit, 'speech');
    assert.deepStrictEqual(hist.cues, [{ start: 2.35, end: 3.85, text: '[laughter]' }, { start: 10, end: 11.5, text: '[laughter]' }],
        'the line that started before the part still covers 0-2 s; the applause has no silence before the end, so it is dropped');
    assert.ok(hist.cues.every((c) => c.end <= 30), 'no cue past the verified playable end');
    const vodTime = require('../server/media-proxy/vod-time');
    assert.strictEqual(vodTime.playableEnd(VODS[106], await vodTime.resolveMapping(VODS[106])), 30, 'the history part bounds a VOD with no duration');
    assert.strictEqual(vodTime.playableEnd(VODS[105], { part: null }), 60, 'no part: the duration');
    assert.strictEqual(vodTime.playableEnd({ id: 1, stream_id: 1 }, { part: null }), null, 'nothing verifies an end');
    // A joined recording: a line across the join is cut at both parts, a line in the recording gap is not in the video,
    // and a part with no stream offset leaves the speech unknown.
    const joined = { id: 300, stream_id: 600, recording: { vod_id: 300, hls_url: 'x.m3u8', parts: [{}, {}] } };
    const parts = [{ start_sec: 0, duration_sec: 50, stream_offset_sec: 0 }, { start_sec: 50, duration_sec: 40, stream_offset_sec: 70 }];
    assert.deepStrictEqual(vodTime.spansInVodTime(joined, [{ start: 45, end: 75 }, { start: 55, end: 60 }], { parts }), [{ start: 45, end: 50 }, { start: 50, end: 55 }]);
    assert.strictEqual(vodTime.playableEnd(joined, { parts }), 90);
    assert.strictEqual(vodTime.spansInVodTime(joined, [{ start: 1, end: 2 }], { parts: [parts[0], { ...parts[1], stream_offset_sec: null }] }), null);

    // A fitted cue stays in the part it was heard in: the laugh at 48 s of part 1 used to move to 50.25 s, over part 2
    // (stream 70 s, twenty seconds and a reconnect later), where inVodTime never lets a cue reach.
    const across = await fitOf(108);
    assert.strictEqual(across.fit, 'speech');
    assert.deepStrictEqual(across.cues, [], 'no silence left in part 1 after the laugh: dropped, not moved into part 2');
    assert.deepStrictEqual(vodTime.playableParts(VODS[108], await vodTime.resolveMapping(VODS[108])), [{ start: 0, end: 50 }, { start: 50, end: 90 }]);

    // Fitted cues are merged inside their own recorded part first, as the unfitted answer is: the laugh at part 1's end
    // used to swallow part 2's opening laugh (one stream-wide burst from 48 s, clipped at the join), so part 2 had none.
    const seamAsHeard = JSON.parse((await get('/api/vods/113/sounds')).body).cues;
    assert.deepStrictEqual(seamAsHeard.map((c) => [c.start, c.end]), [[48, 49.5], [50, 51.5]], 'as heard: one cue per part');
    const seamFit = await fitOf(113);
    assert.strictEqual(seamFit.fit, 'speech');
    assert.deepStrictEqual(seamFit.cues.map((c) => [c.start, c.end]), [[48, 49.5], [50, 51.5]], 'fitted: part 2 keeps its opening laugh');

    // Speech still being written is not known speech: the laugh used to be fitted at 10.15 s, on audio not transcribed yet.
    const recording = await fitOf(110);
    assert.deepStrictEqual([recording.fit, recording.cues], ['unknown', []], 'a VOD still recording: its speech is not all known yet');
    assert.match(recording.headers['cache-control'], /no-store/);
    const audio = require('../server/ai/stream-audio');
    const fs = require('fs');
    assert.strictEqual(audio.hasPendingAudio(509), false, 'no spool: nothing waits');
    fs.mkdirSync(audio.spoolDir(509), { recursive: true });
    fs.writeFileSync(require('path').join(audio.spoolDir(509), 'seg-000001.wav'), '');
    try {
        assert.strictEqual(audio.hasPendingAudio(509), true);
        const tail = await fitOf(111);
        assert.deepStrictEqual([tail.fit, tail.cues], ['unknown', []], 'audio waiting for the transcriber: unknown, asked again');
        assert.strictEqual(fs.readdirSync(audio.spoolDir(509)).length, 1, 'asking never touches the spool');
    } finally { audio.purgeSpool(509); }
    const drained = await fitOf(111);
    assert.deepStrictEqual([drained.fit, drained.cues], ['speech', [{ start: 10.15, end: 11.65, text: '[laughter]' }]], 'transcribed to the end: fitted');

    // fit-zero-length-line: a line whose end equals its start is speech, not unknown timing. Such a line comes from
    // the real transcriber (a one-token Parakeet sentence with t0 = t1), and one of them used to make the whole VOD
    // answer "unknown" for good. It is the shortest line speechSpans knows (0.2 s), an obstacle like any other: the
    // laugh at 2 s does not fit between 4.35 s and 5.15 s, so it waits until 6.05 s, never over "Yes." at 5.5 s.
    const { parseParakeet } = require('../server/ai/transcribe');
    assert.deepStrictEqual(parseParakeet('  [ 0] id=    1 frame=  0 dur_idx= 0 dur_val= 0 p=0.9 plog=-1 t0= 550 t1= 550 word_start=true "\u2581Yes."'),
        [{ start: 5.5, end: 5.5, text: 'Yes.' }], 'the transcriber writes such lines');
    assert.deepStrictEqual(await vodSpeech(VODS[112]), [{ start: 0, end: 4 }, { start: 5.5, end: 5.7 }], 'an instant line is 0.2 s of speech');
    const instant = await fitOf(112);
    assert.deepStrictEqual([instant.fit, instant.cues], ['speech', [{ start: 6.05, end: 7.55, text: '[laughter]' }]], 'fitted around the instant line');
    assert.ok(!/no-store/.test(String(instant.headers['cache-control'] || '')), 'a fitted answer, not an unknown one');

    // ── Descriptions in a video recorded in parts: both ends of each spoken line move into the VOD's time ──
    await db.addTimelineEvents([
        // VOD 116 (its part is stream 600-660 s): lines at 0-4 s and 8-20 s of the VOD.
        { stream_id: 514, user_id: alice, vod_id: 116, kind: 'speech', start_sec: 600, end_sec: 604, text: 'Welcome back.' },
        { stream_id: 514, user_id: alice, vod_id: 116, kind: 'speech', start_sec: 608, end_sec: 620, text: 'Now the second half of the build.' },
        // VOD 118: the last line of part 1 runs to its end; part 2 opens in silence and speaks from 60 s of the VOD.
        { stream_id: 515, user_id: alice, kind: 'speech', start_sec: 30, end_sec: 49.9, text: 'See you after the break.' },
        { stream_id: 515, user_id: alice, kind: 'speech', start_sec: 80, end_sec: 84, text: 'We are back.' },
    ]);
    await db.run(`INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id, detail) VALUES (?, 'part', ?, ?, ?, ?)`,
        [514, 600, 660, 116, JSON.stringify({ part: 2 })]);
    await db.addStreamMemory({ stream_id: 514, user_id: alice, offset_seconds: 605, description: 'A person in a red coat opens a blue door.' });
    await db.addStreamMemory({ stream_id: 514, user_id: alice, offset_seconds: 610, description: 'A dog sleeps on the sofa.' });
    await db.addStreamMemory({ stream_id: 515, user_id: alice, offset_seconds: 40, description: 'The streamer waves goodbye.' });
    await db.addStreamMemory({ stream_id: 515, user_id: alice, offset_seconds: 75, description: 'A cat walks past the camera.' });
    // Each line's end used to stay in stream time (0-604 s, 8-620 s), so the speech covered the whole 60 s video and the
    // VOD had no description at all. Now the door is told in the silence after 4 s, the dog after the line ends at 20 s.
    const part2 = await get('/api/vods/116/descriptions.vtt');
    assert.strictEqual(part2.status, 200, 'a later part of a stream is described');
    const part2Cues = cuesOf(part2.body);
    assert.deepStrictEqual(part2Cues.map((c) => [c.text.split(' ').slice(0, 3).join(' '), c.start]), [['A person in', 4.496], ['A dog sleeps', 20.35]]);
    for (const cue of part2Cues) {
        for (const s of [{ start: 0, end: 4 }, { start: 8, end: 20 }]) assert.ok(cue.end <= s.start || cue.start >= s.end, `${cue.text} stays off speech ${s.start}-${s.end}`);
    }
    // A joined recording: the goodbye (part 1, during its last line) used to be moved to 50.25 s, into part 2, over a
    // scene twenty seconds and a reconnect later. Each cue is now placed inside the segment its note played in
    // (main's per-segment rule, #1640): the goodbye is told in part 1's silence just before that line, never across the
    // join, and part 2's cat is told in part 2.
    const joinedVtt = await get('/api/vods/118/descriptions.vtt');
    assert.strictEqual(joinedVtt.status, 200);
    const joinedCues = cuesOf(joinedVtt.body);
    assert.deepStrictEqual(joinedCues.map((c) => [c.text, c.start]), [['The streamer waves goodbye.', 27.573], ['A cat walks past the camera.', 55]], 'no description crosses a join');
    assert.ok(joinedCues[0].end <= 30, 'the goodbye stays in part 1, clear of its last line (30-49.9 s)');
    assert.ok(joinedCues[1].start >= 50, 'the cat stays in part 2');

    // Speech that is not known never reads as silence: no track, rather than one that may talk over someone.
    await db.addStreamMemory({ stream_id: 506, user_id: alice, offset_seconds: 10, description: 'A lamp turns on.' });
    assert.strictEqual((await get('/api/vods/107/descriptions.vtt')).status, 404, 'a spoken line with no end: no track');
    try {
        db.getTimeline = async () => { throw new Error('read failed'); };
        assert.strictEqual((await get('/api/vods/100/descriptions.vtt')).status, 404, 'a failed speech read: no track, not a track placed as if nobody spoke');
        assert.strictEqual((await get('/api/clips/200/descriptions.vtt')).status, 404, 'the same for a clip');
    } finally { db.getTimeline = realTimeline; }
    assert.strictEqual((await get('/api/vods/100/descriptions.vtt')).status, 200, 'the read works again: the track is back');
    assert.strictEqual((await get('/api/clips/200/descriptions.vtt')).status, 200);
    await db.addStreamMemory({ stream_id: 509, user_id: alice, offset_seconds: 12, description: 'A lamp turns on.' });
    fs.mkdirSync(audio.spoolDir(509), { recursive: true });
    fs.writeFileSync(require('path').join(audio.spoolDir(509), 'seg-000002.wav'), '');
    try {
        assert.strictEqual((await get('/api/vods/111/descriptions.vtt')).status, 404, 'audio waiting for the transcriber: no track yet');
    } finally { audio.purgeSpool(509); }
    assert.strictEqual((await get('/api/vods/111/descriptions.vtt')).status, 200, 'transcribed to the end: described');

    // The real read failing (not a stub that throws): getTimeline answers [] on a failed query unless asked to be
    // strict, so a clip used to be described as if nobody spoke. Neither the VOD nor the clip has a track then.
    await db.run('ALTER TABLE stream_timeline_events RENAME TO stream_timeline_events_away');
    try {
        assert.strictEqual((await get('/api/vods/100/descriptions.vtt')).status, 404, 'the timeline query fails: no VOD track');
        assert.strictEqual((await get('/api/clips/200/descriptions.vtt')).status, 404, 'the timeline query fails: no clip track');
    } finally { await db.run('ALTER TABLE stream_timeline_events_away RENAME TO stream_timeline_events'); }
    assert.strictEqual((await get('/api/clips/200/descriptions.vtt')).status, 200, 'the query works again: the clip track is back');

    // A clip asks the same questions of its speech as the VOD (vodSpeech): audio still waiting for the transcriber, or
    // a spoken line with no end over the clip, is speech that is not known, so no track rather than a guessed one.
    fs.mkdirSync(audio.spoolDir(500), { recursive: true });
    fs.writeFileSync(require('path').join(audio.spoolDir(500), 'seg-000003.wav'), '');
    try {
        assert.strictEqual((await get('/api/clips/200/descriptions.vtt')).status, 404, 'a clip whose stream audio waits for the transcriber: no track yet');
    } finally { audio.purgeSpool(500); }
    assert.strictEqual((await get('/api/clips/200/descriptions.vtt')).status, 200, 'transcribed: the clip is described');
    assert.strictEqual((await get('/api/clips/202/descriptions.vtt')).status, 404, 'a clip over a spoken line with no end: no track');

    // A clip late in a long stream: 20000 sound rows before it used to fill the read's cap, so its own speech (stream
    // 1000-1006 s) was never seen and the lamp was told at 1 s, over the streamer. Now only speech is read.
    await db.run(`INSERT INTO stream_timeline_events (stream_id, user_id, kind, start_sec, end_sec, label, confidence)
        SELECT 516, 3, 'sound', g * 0.04, g * 0.04 + 0.02, 'Music', 0.5 FROM generate_series(0, 19999) AS g`);
    await db.addTimelineEvents([{ stream_id: 516, user_id: alice, kind: 'speech', start_sec: 1000, end_sec: 1006, text: 'Let me show you the lamp.' }]);
    await db.addStreamMemory({ stream_id: 516, user_id: alice, offset_seconds: 1001, description: 'A lamp turns on.' });
    const late = await get('/api/clips/203/descriptions.vtt');
    assert.strictEqual(late.status, 200);
    assert.deepStrictEqual(cuesOf(late.body).map((c) => [c.text, c.start]), [['A lamp turns on.', 6.35]], 'told after the line ends, not over it');
    // 20000 spoken lines before the clip: the read reaches its cap before the clip's own line, so that line is not
    // known. No track, rather than the lamp told at 1 s over the streamer.
    await db.run(`INSERT INTO stream_timeline_events (stream_id, user_id, kind, start_sec, end_sec, text)
        SELECT 517, 3, 'speech', g * 0.04, g * 0.04 + 0.02, 'word' FROM generate_series(0, 19999) AS g`);
    await db.addTimelineEvents([{ stream_id: 517, user_id: alice, kind: 'speech', start_sec: 1000, end_sec: 1006, text: 'Let me show you the lamp.' }]);
    await db.addStreamMemory({ stream_id: 517, user_id: alice, offset_seconds: 1001, description: 'A lamp turns on.' });
    assert.strictEqual((await get('/api/clips/204/descriptions.vtt')).status, 404, 'speech past the read cap is not known: no track');

    // A line that ends where it starts ("Yes." at 5.5 s, stream 510) is the shortest spoken line, not speech that is
    // not known, on the descriptions track as on the sound captions: the VOD and a clip over it are described, the
    // wave told after it (6.05 s), never over it. The clip path used to answer 404 for such a line.
    await db.addStreamMemory({ stream_id: 510, user_id: alice, offset_seconds: 5, description: 'A hand waves.' });
    for (const url of ['/api/vods/112/descriptions.vtt', '/api/clips/205/descriptions.vtt']) {
        const told = await get(url);
        assert.strictEqual(told.status, 200, `${url}: an instant line is speech, not unknown`);
        assert.deepStrictEqual(cuesOf(told.body).map((c) => [c.text, c.start]), [['A hand waves.', 6.05]], `${url}: told after the instant line`);
    }

    server.close();
    console.log('audio description: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });

/**
 * A stream recorded in parts is one video (owner, 2026-10-27: "instead of 'The stream was recorded in 2 parts: Part 1 ·
 * Part 2' it should automatically just have them as a single vod"; OpenVibe.Media docs/recordings.md).
 *
 * - streaming/recordings.js sends Media the stream's parts from its history (in order, each one's stream offset and the
 *   gap before it) as PUT /recordings/stream:<id>; one part sends nothing; the sweep closes an ended stream's recording.
 * - toRecordingTime / toStreamTime: the video's time skips the gap between parts.
 * - GET /api/vods/:id for the first part of a joined recording answers the whole video: its length, the joined playlist,
 *   the parts, every part's transcript in the video's time; its memories (chapters) are every part's, in the video's
 *   time. A later part says where it starts in the whole. Before Media joined them, both answer as parts.
 * - Lists people see give the first part the whole video's length (media.listVods whole: true).
 *
 *   node test/recordings-live.test.js
 */
'use strict';
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};

let failures = 0;
async function check(name, fn) {
    try { await fn(); quiet('  ✓', name); }
    catch (e) { failures++; quiet('  ✗', name, '\n     ', e.stack || e.message); }
}

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    const auth = require('../server/auth/auth');
    auth.optionalAuth = async (req, res, next) => next();
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role, created_at) OVERRIDING SYSTEM VALUE
                       VALUES (90, 'maticus', 'Maticus', 'm@x', 'x', 'user', '2025-01-01 00:00:00')`).run();
    await db.ensureChannel(90);
    const chan = await db.getChannelByUserId(90);
    const sid = Number((await db.createStream({ user_id: 90, channel_id: chan.id, title: 'BIRD DRAMA', protocol: 'webrtc' })).lastInsertRowid);
    const startMs = Math.floor(Date.now() / 1000) * 1000 - 2000 * 1000;
    const iso = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
    await raw.prepare('UPDATE streams SET started_at = ?, ended_at = ?, is_live = 0 WHERE id = ?').run(iso(startMs), iso(startMs + 1930000), sid);

    const media = require('../server/media-client');
    const puts = [];
    media.putRecording = async (key, body) => { puts.push({ key, body }); return { id: 'med_REC', key, state: body.state || 'open', vod_id: 7025, duration_ms: 1899000, parts: body.parts }; };
    const announced = [];
    const vodNotify = require('../server/media-proxy/vod-notify');
    const origAnnounce = vodNotify.announce;
    vodNotify.announce = async (data) => { announced.push(data); return { posted: [] }; };
    media.getVod = async (id) => ({ id: Number(id), stream_id: sid, title: 'BIRD DRAMA', visibility: 'public', is_public: 1, duration_seconds: 678 });
    const history = require('../server/streaming/stream-history');
    const recordings = require('../server/streaming/recordings');
    const stream = await db.getStreamById(sid);
    await history.partStarted(stream, { vodId: 7025, part: 1, atMs: startMs + 28000 });
    await history.partEnded(sid, 7025, startMs + 706000);

    await check('one part: nothing is sent (that VOD is the video); its durable close publishes the card', async () => {
        assert.strictEqual(await recordings.sync(sid), null);
        assert.strictEqual(puts.length, 0);
        assert.strictEqual(announced.length, 0, 'an open sync publishes no card');
        await recordings.sync(sid, { close: true });
        assert.strictEqual(puts.length, 0, 'a one-part stream sends no recording grouping');
        assert.strictEqual(announced.length, 1, 'its durable close publishes the saved-broadcast card');
        assert.deepStrictEqual([announced[0].stream_id, announced[0].id], [sid, 7025]);
        assert.ok(!announced[0].recording, 'no joined recording for a one-part broadcast');
    });

    await history.partStarted(stream, { vodId: 7026, part: 2, atMs: startMs + 709000 });
    await history.partEnded(sid, 7026, startMs + 1930000);

    await check('two parts: PUT /recordings/stream:<id> with the parts in order, offsets and the gap', async () => {
        const rec = await recordings.sync(sid);
        assert.strictEqual(rec.id, 'med_REC');
        const put = puts.at(-1);
        assert.strictEqual(put.key, `stream:${sid}`);
        assert.deepStrictEqual(put.body.parts, [
            { vod_id: 7025, gap_before_ms: 0, stream_offset_ms: 28000 },
            { vod_id: 7026, gap_before_ms: 3000, stream_offset_ms: 709000 },
        ]);
        assert.strictEqual(put.body.title, 'BIRD DRAMA');
        assert.ok(!('state' in put.body), 'open while it may go on');
        await recordings.sweep();
        assert.strictEqual(puts.at(-1).body.state, 'closed', 'the sweep closes an ended stream\'s recording');
        assert.strictEqual(announced.length, 2, 'the durable close publishes the closed two-part recording\'s card');
        assert.deepStrictEqual([announced[1].stream_id, announced[1].id, announced[1].recording.id, announced[1].recording.state, announced[1].recording.parts.length],
            [sid, 7025, 'med_REC', 'closed', 2]);
    });

    const parts = [{ vod_id: 7025, start_sec: 0, duration_sec: 678, stream_offset_sec: 28 }, { vod_id: 7026, start_sec: 678, duration_sec: 1221, stream_offset_sec: 709 }];
    await check('stream time ↔ the video\'s time, the gap skipped', () => {
        assert.strictEqual(recordings.toRecordingTime(parts, 100), 72);
        assert.strictEqual(recordings.toRecordingTime(parts, 900), 869);
        assert.strictEqual(recordings.toRecordingTime(parts, 707.5), null, 'between parts: not recorded');
        assert.strictEqual(recordings.toStreamTime(parts, 869), 900);
        assert.strictEqual(recordings.toStreamTime(parts, 10), 38);
    });

    // The VOD route over Media's answer.
    for (const [off, text] of [[100, 'birds in part one'], [900, 'robot in part two']]) {
        await raw.prepare('INSERT INTO stream_memories (stream_id, user_id, offset_seconds, description) VALUES (?, 90, ?, ?)').run(sid, off, text);
    }
    await raw.prepare(`INSERT INTO vod_ai_state (vod_id, ai_transcript_json, caption_publish_lang) VALUES (7025, ?, 'en'), (7026, ?, 'es')`)
        .run(JSON.stringify([{ start: 10, end: 12, text: 'hello from part one' }]), JSON.stringify([{ start: 5, end: 7, text: 'and part two' }]));
    let joined = true, firstPartMs = 678000;
    const REC = () => ({ id: 'med_REC', key: `stream:${sid}`, vod_id: 7025, duration_ms: firstPartMs + 1221000, ...(joined ? { hls_url: 'https://openvibe.media/o/med_REC/master.m3u8' } : {}),
        parts: [{ seq: 1, vod_id: 7025, start_ms: 0, duration_ms: firstPartMs, gap_before_ms: 0, stream_offset_ms: 28000 },
            { seq: 2, vod_id: 7026, start_ms: firstPartMs, duration_ms: 1221000, gap_before_ms: 3000, stream_offset_ms: 709000 }] });
    const VODS = {
        7025: { id: 7025, user_id: 90, stream_id: sid, title: 'BIRD DRAMA', visibility: 'public', is_public: 1, status: 'ready', duration_seconds: 678 },
        7026: { id: 7026, user_id: 90, stream_id: sid, title: 'BIRD DRAMA (Part 2)', visibility: 'public', is_public: 1, status: 'ready', duration_seconds: 1221 },
    };
    media.getVod = async (id) => (VODS[Number(id)].recording ? { ...VODS[Number(id)] }
        : { ...VODS[Number(id)], recording: { ...REC(), this_part: REC().parts.find((p) => p.vod_id === Number(id)) } });
    media.listClips = async () => ({ clips: [] });
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/vods', require('../server/media-proxy/vods'));
    const server = http.createServer(app).listen(0, '127.0.0.1');
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    let ip = 0;
    const call = (p) => new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: server.address().port, path: p, headers: { 'cf-connecting-ip': `10.3.0.${++ip}` } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode, json, text }); });
        }).on('error', reject);
    });

    await check('the first part of a joined recording answers the whole video', async () => {
        const r = await call('/api/vods/7025');
        assert.strictEqual(r.status, 200, r.text);
        const v = r.json.vod;
        assert.deepStrictEqual([v.duration_seconds, v.part_duration_seconds, v.hls_url], [1899, 678, 'https://openvibe.media/o/med_REC/master.m3u8']);
        assert.deepStrictEqual([v.recording.id, v.recording.joined, v.recording.vod_id, v.recording.parts.length], ['med_REC', true, 7025, 2]);
        assert.deepStrictEqual(v.recording.parts[1], { vod_id: 7026, start_sec: 678, duration_sec: 1221, gap_before_sec: 3, stream_offset_sec: 709 });
        assert.deepStrictEqual(JSON.parse(v.ai_transcript_json).map((s) => [s.start, s.text]), [[10, 'hello from part one'], [683, 'and part two']], 'every part, in the video\'s time');
        assert.deepStrictEqual(JSON.parse(v.ai_transcript_json).map((s) => s.lang), ['en', 'es'], 'each part\'s lines keep the language its full pass was in');
        assert.strictEqual(v.transcript_lang, 'en', 'a tie goes to the first language heard');
        assert.ok(!('part' in v), 'not "part 1" any more');
    });

    await check('joined-live-fallback-from-empty-full-pass: a discarded Spanish pass never tags the live line standing in', async () => {
        const oldLinked = db.getTimelineByVod;
        await raw.prepare('UPDATE vod_ai_state SET ai_transcript_json = ? WHERE vod_id = 7026').run('[]');
        db.getTimelineByVod = async (id) => (Number(id) === 7026
            ? [{ kind: 'speech', start_sec: 714, end_sec: 716, text: 'heard live', lang: 'auto' }] : []);
        try {
            const v = (await call('/api/vods/7025')).json.vod;
            const segs = JSON.parse(v.ai_transcript_json);
            assert.deepStrictEqual(segs.map((s) => [s.text, s.lang]), [['hello from part one', 'en'], ['heard live', undefined]],
                'the empty pass\'s "es" stays with the pass; the live line\'s unknown language stays unknown');
            assert.strictEqual(v.transcript_source, 'live');
            assert.strictEqual(v.transcript_lang, 'en', 'only the lines that say a language name the track');
        } finally {
            db.getTimelineByVod = oldLinked;
            await raw.prepare('UPDATE vod_ai_state SET ai_transcript_json = ? WHERE vod_id = 7026')
                .run(JSON.stringify([{ start: 5, end: 7, text: 'and part two' }]));
        }
    });

    await check('its chapters are every part\'s, in the video\'s time', async () => {
        const m = await call('/api/vods/7025/memories');
        assert.deepStrictEqual(m.json.memories.map((x) => [x.offset_seconds, x.description]), [[72, 'birds in part one'], [869, 'robot in part two']]);
    });

    await check('chapters, sounds and descriptions keep fractional Media joins and their half-open bounds', async () => {
        const oldMemories = db.getStreamMemories, oldTimeline = db.getTimeline, oldLinked = db.getTimelineByVod;
        // The first part's source rows can start at e.g. PTS 2s; Media returns
        // its actual length (max end - min start), not either PTS or rounded duration.
        // Part 1 plays stream [28,706.303), part 2 [709,1930); the gap is not played.
        firstPartMs = 678303;
        db.getStreamMemories = async () => [
            [706.302, 'Last frame in part one'], [706.303, 'Exact end of part one'],
            [707, 'Unrecorded gap'], [709, 'Part two opens'], [900, 'Later in part two'],
            [1930, 'Exact recording end'],
        ].map(([offset_seconds, description]) => ({ offset_seconds, description }));
        db.getTimelineByVod = async () => [];
        db.getTimeline = async () => [
            { start_sec: 706.302, end_sec: 707, label: 'Laughter', confidence: 0.99 },
            { start_sec: 706.303, end_sec: 707, label: 'Applause', confidence: 0.99 },
            { start_sec: 707, end_sec: 708, label: 'Bark', confidence: 0.99 },
            { start_sec: 709, end_sec: 709.5, label: 'Music', confidence: 0.99 },
            { start_sec: 1930, end_sec: 1932, label: 'Siren', confidence: 0.99 },
        ];
        try {
            const chapters = async (id) => {
                const r = await call(`/api/vods/${id}/memories`);
                assert.strictEqual(r.status, 200, r.text);
                return r.json.memories.map((m) => [m.offset_seconds, m.description]);
            };
            const sounds = async (id) => {
                const r = await call(`/api/vods/${id}/sounds`);
                assert.strictEqual(r.status, 200, r.text);
                return r.json.cues.map((c) => [c.start, c.end, c.text]);
            };
            assert.deepStrictEqual(await chapters(7025), [
                [678.302, 'Last frame in part one'], [678.303, 'Part two opens'], [869.303, 'Later in part two'],
            ]);
            assert.deepStrictEqual(await chapters(7026), [[0, 'Part two opens'], [191, 'Later in part two']]);
            assert.deepStrictEqual(await sounds(7025), [
                [678.302, 678.303, '[laughter]'], [678.303, 681.303, '[music]'],
            ]);
            assert.deepStrictEqual(await sounds(7026), [[0, 3, '[music]']]);
            firstPartMs = 678300;
            assert.deepStrictEqual(await chapters(7025), [[678.3, 'Part two opens'], [869.3, 'Later in part two']]);
            firstPartMs = 678303;
            // With only an opening note and no speech, the on-demand description
            // must start at the same millisecond as the chapter, with no generated text.
            db.getStreamMemories = async () => [{ offset_seconds: 709, description: 'The blue door opens' }];
            db.getTimeline = async () => [];
            const vtt = await call('/api/vods/7025/descriptions.vtt');
            assert.strictEqual(vtt.status, 200, vtt.text);
            assert.match(vtt.text, /00:11:18\.303 --> 00:11:20\.303\nThe blue door opens/);
            const partVtt = await call('/api/vods/7026/descriptions.vtt');
            assert.strictEqual(partVtt.status, 200, partVtt.text);
            assert.match(partVtt.text, /00:00:00\.000 --> 00:00:02\.000\nThe blue door opens/);
        } finally {
            firstPartMs = 678000;
            db.getStreamMemories = oldMemories;
            db.getTimeline = oldTimeline;
            db.getTimelineByVod = oldLinked;
        }
    });

    await check('sounds partition at the join; a standalone 8.3 s part keeps its tail', async () => {
        const oldMemories = db.getStreamMemories, oldTimeline = db.getTimeline, oldLinked = db.getTimelineByVod;
        firstPartMs = 678303;
        db.getStreamMemories = async () => [];
        db.getTimelineByVod = async () => [];
        db.getTimeline = async () => [
            { start_sec: 705.5, end_sec: 706.2, label: 'Laughter', confidence: 0.99 },
            { start_sec: 709, end_sec: 709.8, label: 'Laughter', confidence: 0.99 },
        ];
        try {
            const sounds = async (id) => {
                const r = await call(`/api/vods/${id}/sounds`);
                assert.strictEqual(r.status, 200, r.text);
                return r.json.cues.map((c) => [c.start, c.end, c.text]);
            };
            assert.deepStrictEqual(await sounds(7025), [
                [677.5, 678.303, '[laughter]'], [678.303, 679.803, '[laughter]'],
            ], 'part 2 opens with its own cue, not swallowed across the gap');
            // Standalone exact-ms tail: part 3 plays 8.3 s while duration_seconds rounds to 8. Media's
            // detail has no top-level duration_ms: the exact length is recording.this_part.duration_ms.
            await history.partStarted(stream, { vodId: 7027, part: 3, atMs: startMs + 2000000 });
            await history.partEnded(sid, 7027, startMs + 2008300);
            VODS[7027] = { id: 7027, user_id: 90, stream_id: sid, title: 'Tail', visibility: 'public', is_public: 1, status: 'ready', duration_seconds: 8,
                recording: { id: 'med_REC3', vod_id: 7028, parts: [{ seq: 1, vod_id: 7028, start_ms: 0, duration_ms: 4000 }, { seq: 2, vod_id: 7027, start_ms: 4000, duration_ms: 8300 }],
                    this_part: { seq: 2, vod_id: 7027, start_ms: 4000, duration_ms: 8300 } } };
            db.getStreamMemories = async () => [[2000, 'Opens'], [2008.2, 'Tail chapter'], [2008.3, 'Exact end']]
                .map(([offset_seconds, description]) => ({ offset_seconds, description }));
            db.getTimeline = async () => [{ start_sec: 2008.1, end_sec: 2009, label: 'Applause', confidence: 0.99 }];
            const memories = (await call('/api/vods/7027/memories')).json.memories.map((m) => [m.offset_seconds, m.description]);
            assert.deepStrictEqual(memories, [[0, 'Opens'], [8.2, 'Tail chapter']], 'standalone: playable tail kept at the exact Media bound');
            assert.deepStrictEqual(await sounds(7027), [[8.1, 8.3, '[applause]']], 'standalone sound clamped to the exact end, not dropped');
        } finally {
            firstPartMs = 678000;
            db.getStreamMemories = oldMemories;
            db.getTimeline = oldTimeline;
            db.getTimelineByVod = oldLinked;
            delete VODS[7027];
        }
    });

    await check('a spoken line spanning the gap is speech in both parts (descriptions)', async () => {
        const oldMemories = db.getStreamMemories, oldTimeline = db.getTimeline, oldLinked = db.getTimelineByVod;
        firstPartMs = 678303;
        db.getTimelineByVod = async () => [];
        db.getTimeline = async () => [{ kind: 'speech', start_sec: 705, end_sec: 709.5, text: 'across the gap' }];
        db.getStreamMemories = async () => [
            { offset_seconds: 709.2, description: 'The door opens' },
            { offset_seconds: 715, description: 'Birds sing' },
        ];
        try {
            const vtt = await call('/api/vods/7025/descriptions.vtt');
            assert.strictEqual(vtt.status, 200, vtt.text);
            const sec = (h, m, s2, ms) => Number(h) * 3600 + Number(m) * 60 + Number(s2) + Number(ms) / 1000;
            const cues = [...vtt.text.matchAll(/^(\d\d):(\d\d):(\d\d)\.(\d\d\d) --> (\d\d):(\d\d):(\d\d)\.(\d\d\d)\n(.+)$/gm)]
                .map((m) => ({ start: sec(m[1], m[2], m[3], m[4]), end: sec(m[5], m[6], m[7], m[8]), text: m[9] }));
            // The line's part-2 piece is joined speech [678.303, 678.803]: no description may
            // talk over it, and the valid note in real silence after it must still be placed.
            const door = cues.find((c) => c.text === 'The door opens');
            assert.ok(!door || door.start >= 678.803, `a description never talks over the next part's opening speech (got ${door && door.start})`);
            assert.ok(cues.some((c) => c.text === 'Birds sing'), 'valid VTT in real silence survives the spanning line');
        } finally {
            firstPartMs = 678000;
            db.getStreamMemories = oldMemories;
            db.getTimeline = oldTimeline;
            db.getTimelineByVod = oldLinked;
        }
    });

    await check('a failed clock lookup never answers sounds merged before partitioning', async () => {
        const oldMemories = db.getStreamMemories, oldTimeline = db.getTimeline, oldLinked = db.getTimelineByVod, oldPresent = recordings.presentParts;
        firstPartMs = 678303;
        db.getTimelineByVod = async () => [];
        db.getTimeline = async () => [
            { start_sec: 705.5, end_sec: 706.2, label: 'Laughter', confidence: 0.99 },
            { start_sec: 709, end_sec: 709.8, label: 'Laughter', confidence: 0.99 },
        ];
        // The first parts lookup fails, every later one answers: a route that recovers by merging
        // stream-wide and then mapping through a second lookup swallows part 2's opening.
        let fail = 1;
        recordings.presentParts = async (...a) => { if (fail-- > 0) throw new Error('parts lookup down'); return oldPresent(...a); };
        try {
            const want = [[677.5, 678.303, '[laughter]'], [678.303, 679.803, '[laughter]']];
            const first = await call('/api/vods/7025/sounds');
            if (first.status === 200) assert.deepStrictEqual(first.json.cues.map((c) => [c.start, c.end, c.text]), want, 'one verified clock or no answer');
            const again = await call('/api/vods/7025/sounds');
            assert.strictEqual(again.status, 200, again.text);
            assert.deepStrictEqual(again.json.cues.map((c) => [c.start, c.end, c.text]), want, 'the retry partitions and maps on one clock');
        } finally {
            recordings.presentParts = oldPresent;
            firstPartMs = 678000;
            db.getStreamMemories = oldMemories;
            db.getTimeline = oldTimeline;
            db.getTimelineByVod = oldLinked;
        }
    });

    await check('descriptions VTT: speech ends mapped on a part VOD, cues never cross a cut', async () => {
        const oldMemories = db.getStreamMemories, oldTimeline = db.getTimeline, oldLinked = db.getTimelineByVod;
        firstPartMs = 678303;
        db.getTimelineByVod = async () => [];
        const sec = (h, m, s2, ms) => Number(h) * 3600 + Number(m) * 60 + Number(s2) + Number(ms) / 1000;
        const cuesOf = (text) => [...text.matchAll(/^(\d\d):(\d\d):(\d\d)\.(\d\d\d) --> (\d\d):(\d\d):(\d\d)\.(\d\d\d)\n(.+)$/gm)]
            .map((m) => ({ start: sec(m[1], m[2], m[3], m[4]), end: sec(m[5], m[6], m[7], m[8]), text: m[9] }));
        try {
            // Part 2 standalone (stream [709, 1930)): a 5 s line at 720 and a note in the silence
            // at 760. Its end must map too, or the line reads as speech to minute 12 and no track.
            db.getTimeline = async () => [{ kind: 'speech', start_sec: 720, end_sec: 725, text: 'a short line' }];
            db.getStreamMemories = async () => [{ offset_seconds: 760, description: 'Rain on the window' }];
            const quiet = await call('/api/vods/7026/descriptions.vtt');
            assert.strictEqual(quiet.status, 200, `a note in real silence is described (got ${quiet.status})`);
            assert.deepStrictEqual(cuesOf(quiet.text).map((c) => [c.start, c.text]), [[51, 'Rain on the window']]);
            // A line that began in the gap and runs into part 2 is speech at part 2's opening.
            db.getTimeline = async () => [{ kind: 'speech', start_sec: 707, end_sec: 712, text: 'into part two' }];
            db.getStreamMemories = async () => [{ offset_seconds: 710, description: 'A cat walks in' }];
            const over = cuesOf((await call('/api/vods/7026/descriptions.vtt')).text);
            const cat = over.find((c) => c.text === 'A cat walks in');
            assert.ok(!cat || cat.start >= 3, `never over the opening speech [0, 3) (got ${cat && cat.start})`);
            // Joined: a note at part 1's last second must not run over the cut at 678.303.
            db.getTimeline = async () => [];
            db.getStreamMemories = async () => [{ offset_seconds: 706, description: 'The lights go down' }, { offset_seconds: 709.1, description: 'Part two begins' }];
            const joinedCues = cuesOf((await call('/api/vods/7025/descriptions.vtt')).text);
            assert.ok(joinedCues.length >= 1, 'the joined track has cues');
            for (const c of joinedCues) {
                assert.ok(c.end <= 678.303 || c.start >= 678.303, `${c.text} [${c.start}, ${c.end}] stays in its part`);
            }
        } finally {
            firstPartMs = 678000;
            db.getStreamMemories = oldMemories;
            db.getTimeline = oldTimeline;
            db.getTimelineByVod = oldLinked;
        }
    });

    await check('a later part says where it starts in the whole', async () => {
        const v = (await call('/api/vods/7026')).json.vod;
        assert.deepStrictEqual([v.recording.vod_id, v.recording.start_sec, v.duration_seconds], [7025, 678, 1221], 'its own length, and where to send people');
    });

    await check('before Media joined them, the first part answers as a part', async () => {
        joined = false;
        const v = (await call('/api/vods/7025')).json.vod;
        assert.deepStrictEqual([v.duration_seconds, v.recording.joined, v.hls_url], [678, false, undefined]);
        joined = true;
    });

    await check('live-info names the canonical recording timeline as the marker feed, with every earlier part', async () => {
        const origGet = media.getVod;
        const recId = 'med_' + 'A'.repeat(26);
        try {
            media.getVod = async (id) => ({ ...VODS[Number(id)], recording: { ...REC(), id: recId } });
            const r = await call('/api/vods/7026/live-info');
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json.marker_feed, {
                url: `https://openvibe.media/v1/timelines/${recId}`,
                object_id: recId,
                active_vod_id: 7026,
                parts: [
                    { vod_id: 7025, start_sec: 0, duration_sec: 678, stream_offset_sec: 28 },
                    { vod_id: 7026, start_sec: 678, duration_sec: 1221, stream_offset_sec: 709 },
                ],
            });
            // A new part with zero duration or unknown stream offset is still named, so the browser can
            // recognize ambiguity, while the earlier verified part stays available.
            media.getVod = async (id) => ({ ...VODS[Number(id)], recording: { ...REC(), id: recId, parts: [
                REC().parts[0], { ...REC().parts[1], duration_ms: 0 },
            ] } });
            const zero = (await call('/api/vods/7025/live-info')).json.marker_feed;
            assert.deepStrictEqual(zero.parts, [
                { vod_id: 7025, start_sec: 0, duration_sec: 678, stream_offset_sec: 28 },
                { vod_id: 7026, start_sec: 678, duration_sec: 0, stream_offset_sec: 709 },
            ], 'a zero-duration new part keeps the earlier highlight part and exposes the pending part');
            assert.strictEqual(zero.active_vod_id, 7025);
            media.getVod = async (id) => ({ ...VODS[Number(id)], recording: { ...REC(), id: recId, parts: [
                ...REC().parts, { seq: 3, vod_id: 7099, start_ms: 1899000, duration_ms: 1000, gap_before_ms: 1000, stream_offset_ms: null },
            ] } });
            const unknown = (await call('/api/vods/7025/live-info')).json.marker_feed;
            assert.deepStrictEqual(unknown.parts.map((p) => [p.vod_id, p.stream_offset_sec]), [
                [7025, 28], [7026, 709], [7099, null],
            ], 'a new part with an unknown stream offset is exposed as pending so the browser can judge ambiguity');
            // The Media object timeline no longer drives the live DVR bar: rows carry
            // no object_id and the timeline service is off, so the bar's hover
            // index is Live's own (/api/streams/:id/dvr-frames, kept from the
            // stream's thumbnails) and an object_id on the row changes nothing.
            media.getVod = async (id) => ({ ...VODS[Number(id)], is_recording: 1, status: 'recording', object_id: 'med_' + 'B'.repeat(26), recording: { ...REC(), id: recId } });
            const frames = (await call('/api/vods/7026/live-info')).json;
            assert.strictEqual(frames.frames_url, null);
            assert.strictEqual(frames.marker_feed.url, 'https://openvibe.media/v1/timelines/' + recId);
        } finally { media.getVod = origGet; }
    });

    await check('live-info offers no marker feed without a verified Media recording object id', async () => {
        const r = await call('/api/vods/7025/live-info');
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.json.marker_feed, null);
    });

    await check('lists people see give the first part the whole video\'s length', async () => {
        const rows = [{ id: 7025, duration_seconds: 678, recording: { recording_id: 'med_REC', parts: 2, duration_ms: 1899000, first_vod_id: 7025 } }, { id: 9, duration_seconds: 50 }];
        assert.deepStrictEqual(rows.map(media.wholeVideo).map((v) => [v.id, v.duration_seconds, v.part_duration_seconds]), [[7025, 1899, 678], [9, 50, undefined]]);
        const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'media-client.js'), 'utf8');
        assert.ok(src.includes('if (whole && out && Array.isArray(out.vods)) out.vods.forEach(wholeVideo);'), 'only with whole: true (jobs inside a part keep the part\'s length)');
        for (const f of ['home/routes.js', 'content/feed.js', 'seo/pages.js', 'media-proxy/lookups.js', 'media-proxy/vods.js']) {
            assert.ok(require('fs').readFileSync(require('path').join(__dirname, '..', 'server', f), 'utf8').includes('whole: true'), f);
        }
    });

    await check('a close without a real closed receipt or a lookup error publishes no card', async () => {
        const before = announced.length;
        const origPut = media.putRecording, origGet = media.getVod, origClose = media.closeRecording;
        try {
            media.putRecording = async (key, body) => ({ id: 'med_REC', key, state: 'open', vod_id: 7025, duration_ms: 1899000, parts: body.parts });
            media.getVod = async (id) => ({ id: Number(id), stream_id: sid, title: 'BIRD DRAMA', visibility: 'public', is_public: 1, duration_seconds: 678,
                recording: { id: 'med_REC', state: 'open', vod_id: 7025, duration_ms: 1899000, parts: [] } });
            media.closeRecording = async () => ({ id: 'med_REC', state: 'open' });
            await recordings.sync(sid, { close: true });
            assert.strictEqual(announced.length, before, 'an open close receipt never publishes');
            media.closeRecording = async () => { throw new Error('close lookup down'); };
            await recordings.sync(sid, { close: true });
            assert.strictEqual(announced.length, before, 'a close lookup error defers');
            media.closeRecording = async () => ({ id: 'med_REC', state: 'closed', vod_id: 7025, duration_ms: 1899000, parts: [] });
            media.getVod = async () => { throw new Error('Media down'); };
            await recordings.sync(sid, { close: true });
            assert.strictEqual(announced.length, before, 'a VOD lookup error defers');
        } finally {
            media.putRecording = origPut; media.getVod = origGet;
            if (origClose === undefined) delete media.closeRecording; else media.closeRecording = origClose;
        }
    });

    vodNotify.announce = origAnnounce;
    server.close();
    if (failures) { quiet(`recordings-live: ${failures} failed`); process.exit(1); }
    quiet('recordings-live: all passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });

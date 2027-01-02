/**
 * A VOD's stage on tape (Maticus, 12-04: "stage games are missing from VODs"; server/media-proxy/stage-tape.js).
 * A channel bound to an OpenVibe.Bot robot gets `stage_tape` on its VODs: Bot's tape player and how the video's seconds
 * map to the time it was live (one part, a later part, or a joined recording of several), for OpenVibe.Video to play
 * the game over it. No binding, no flag or no stream start: nothing.
 *
 *   node test/vod-stage-tape.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

process.env.NODE_ENV = 'test';
delete process.env.LIVE_BOT_URL;
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };

let failures = 0;
async function check(name, fn) {
    try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failures += 1; console.log(`  ✗ ${name}\n    ${e.stack}`); }
}

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, 'x', ?)`)
        .run(1, 'maticus', 'Maticus', 'maticus@x', 'streamer');
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, 'x', ?)`)
        .run(2, 'plain', 'Plain', 'plain@x', 'streamer');
    await db.ensureChannel(1);
    await db.ensureChannel(2);
    await db.updateChannel(1, { bot_robot_id: 'rob_01M8ZDK1F40YZEKE4A7M9Q2BHH' });
    const { stageTape, segmentsOf } = require('../server/media-proxy/stage-tape');
    const start = Date.UTC(2026, 11, 4, 9, 0, 0);
    const stream = { id: 7, started_at: '2026-12-04 09:00:00' };

    await check('one video of the stream, or a later part of it: its second 0 is the stream start plus where it begins', () => {
        assert.deepStrictEqual(segmentsOf({ id: 5, duration_seconds: 600 }, start), [{ from: 0, to: 600, at: start }]);
        assert.deepStrictEqual(segmentsOf({ id: 6, stream_offset_sec: 1200, duration_seconds: 300 }, start), [{ from: 0, to: 300, at: start + 1200 * 1000 }]);
        assert.deepStrictEqual(segmentsOf({ id: 6 }, null), [], 'no start, no tape');
    });

    await check('a joined recording of several parts: each part in its own live time, the gap between them left out', () => {
        const vod = { id: 10, recording: { joined: true, vod_id: 10, parts: [
            { vod_id: 10, start_sec: 0, duration_sec: 120, stream_offset_sec: 0 },
            { vod_id: 11, start_sec: 120, duration_sec: 60, stream_offset_sec: 300 },
            { vod_id: 12, start_sec: 180, duration_sec: 60, stream_offset_sec: null },
        ] } };
        assert.deepStrictEqual(segmentsOf(vod, start), [{ from: 0, to: 120, at: start }, { from: 120, to: 180, at: start + 300 * 1000 }]);
    });

    await check('a bound channel\'s VOD names Bot\'s tape player; an unbound one, or with the flag off, has none', async () => {
        process.env.LIVE_BOT_EMBED = '1';
        const tape = await stageTape({ id: 5, user_id: 1, duration_seconds: 90 }, stream);
        assert.deepStrictEqual(tape, { url: 'https://openvibe.bot/stage/tape/rob_01M8ZDK1F40YZEKE4A7M9Q2BHH', segments: [{ from: 0, to: 90, at: start }] });
        assert.strictEqual(await stageTape({ id: 8, user_id: 2, duration_seconds: 90 }, stream), null, 'no robot');
        assert.strictEqual(await stageTape({ id: 5, user_id: 1 }, null), null, 'no stream');
        delete process.env.LIVE_BOT_EMBED;
        assert.strictEqual(await stageTape({ id: 5, user_id: 1, duration_seconds: 90 }, stream), null, 'flag off');
    });

    await check('a stream from a slot with its own robot names that robot\'s tape (12-13: Shrimp Quest ran on the slot\'s robot, the VOD framed the channel\'s, empty)', async () => {
        process.env.LIVE_BOT_EMBED = '1';
        const SHRIMP = 'rob_01M7Z4NWHNDGJZ5MTDFYYZGHQ3';
        const chan = await db.getChannelByUserId(1);
        const mk = async (slug, attach) => {
            const id = Number((await db.createManagedStream({ user_id: 1, channel_id: chan.id, slug, title: slug, protocol: 'webrtc', stream_key: `${slug}`.padEnd(40, 'k') })).lastInsertRowid);
            if (attach !== undefined) await raw.prepare('UPDATE managed_streams SET bot_attach = ? WHERE id = ?').run(attach === null ? null : JSON.stringify(attach), id);
            return id;
        };
        const own = await mk('shrimpquest', { robot_id: SHRIMP });
        const none = await mk('screen-only', { robot_id: null });
        const follows = await mk('bladebot');
        const tapeOf = async (msId) => stageTape({ id: 9, user_id: 1, duration_seconds: 60 }, { id: 70 + msId, started_at: '2026-12-04 09:00:00', managed_stream_id: msId });
        assert.strictEqual((await tapeOf(own)).url, `https://openvibe.bot/stage/tape/${SHRIMP}`, 'the slot\'s own robot');
        assert.strictEqual(await tapeOf(none), null, 'a slot that shows no robot has no tape');
        assert.strictEqual((await tapeOf(follows)).url, 'https://openvibe.bot/stage/tape/rob_01M8ZDK1F40YZEKE4A7M9Q2BHH', 'a slot that follows the channel: the channel\'s');
        delete process.env.LIVE_BOT_EMBED;
    });

    await check('the VOD answer carries it, after the recording is presented (a joined video needs its parts)', () => {
        const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'media-proxy', 'vods.js'), 'utf8');
        const rec = src.indexOf('await presentRecording(vod, { join })');
        const tape = src.indexOf("require('./stage-tape').stageTape(vod, stream)");
        assert.ok(rec > 0 && tape > rec, 'stage_tape is worked out from the presented recording');
        assert.match(src, /if \(tape\) vod\.stage_tape = tape;/);
    });

    if (failures) { console.log(`vod-stage-tape: ${failures} failed`); process.exit(1); }
    console.log('vod-stage-tape: all passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });

/**
 * Going live hands over the link to share (the owner, 2026-10-28: streamers copied the studio's /broadcast address):
 * the channel's chat says "… is live. Share the stream: …/@name" once (server/streaming/live-events.js postLiveLink),
 * the studio shows its address as /@name/studio, which opens the channel for anyone else (public/js/app.js), and the
 * studio's go-live card hands over the link (public/js/broadcast-studio.js celebrate).
 *
 *   node --import ./test/helpers/pg-preload.mjs test/go-live-link.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

process.env.NODE_ENV = 'test';

(async () => {
    let failures = 0;
    const check = async (name, fn) => { try { await fn(); console.log(`  ✓ ${name}`); } catch (err) { failures++; console.log(`  ✗ ${name}\n    ${err.stack}`); } };

    const lines = [];
    const quiet = [];
    require.cache[require.resolve('../server/chat/chat-delivery')] = {
        id: 'chat-delivery', loaded: true,
        exports: {
            message: async (line) => { lines.push(line); return 1; },
            event: (target, frame, opts) => { quiet.push({ target, frame, opts }); return { ok: true, id: quiet.length }; },
            after: (v, fn) => (v && v.then ? v.then(fn) : fn(v)),
        },
    };
    // Global chat hears it a minute later (live-global.js, its own test): only that it is asked to, here.
    const scheduled = [];
    require.cache[require.resolve('../server/streaming/live-global')] = { id: 'live-global', loaded: true, exports: { schedule: (id) => { scheduled.push(id); } } };
    const liveEvents = require('../server/streaming/live-events');

    // Broadcast identity is durable now (streams.broadcast_id): this check runs
    // against real rows, so a resumed part dedupes by broadcast, not by hour.
    const db = require('../server/db/database');
    await db.initDb();
    await db.run(`INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (9, 'goosely', 'Goosely', ?)`, ['g'.repeat(32)]);
    await db.run(`INSERT INTO managed_streams (id, user_id, slug, stream_key) OVERRIDING SYSTEM VALUE VALUES (77, 9, 'my-second-stream', ?)`, ['m'.repeat(32)]);
    const insertStream = (id) => db.get(`INSERT INTO streams (id, user_id, managed_stream_id, title, started_at, is_live) OVERRIDING SYSTEM VALUE VALUES (?, 9, 77, 't', ov_now(), 1) RETURNING id`, [id]);
    await insertStream(501);

    await check('a stream going live puts its plain link in the channel\'s chat, once', async () => {
        await liveEvents.announceGoLive(await db.getStreamById(501), { id: 9, username: 'goosely', display_name: 'Goosely' });
        assert.strictEqual(lines.length, 1);
        const l = lines[0];
        assert.match(l.message, /^🔴 Goosely is live\. Share the stream: https?:\/\/[^ ]+\/@goosely$/);
        assert.ok(!l.message.includes('my-second-stream'), 'never the stream\'s slug');
        assert.deepStrictEqual([l.stream_id, l.channel_user_id, l.user_id, l.message_type, l.key], [501, 9, null, 'system', 'live:link:9:501']);
        assert.strictEqual(l.metadata.kind, 'live_link');
        assert.strictEqual(l.metadata.streamer_subject, null, 'no linked subject in the fixture: stamped null, never the sender');
        await db.endStream(501, 'heartbeat_lost'); // the transport drops; the part resumes in a new stream row
        await insertStream(502);
        await liveEvents.announceGoLive(await db.getStreamById(502), { id: 9, username: 'goosely' });
        assert.strictEqual(Number((await db.getStreamById(502)).broadcast_id), 501, 'the resumed row belongs to the first broadcast');
        assert.strictEqual(lines.length, 1, 'a resumed part of the same broadcast says nothing again');
        assert.strictEqual(quiet.length, 1, 'the resumed part posts one quiet resume card');
        assert.deepStrictEqual(quiet[0].target, { kind: 'stream', id: 502 });
        assert.strictEqual(quiet[0].frame.kind, 'reconnect');
        assert.ok(quiet[0].frame.gap_s >= 1, 'the resume card carries the measured gap');
        assert.strictEqual(quiet[0].opts.key, 'live:resume:501:502');
        const resumedRow = await db.getStreamById(502);
        assert.strictEqual(Number(resumedRow.broadcast_resume_pending), 0, 'Chat acknowledgement clears the pending marker');
        assert.ok(resumedRow.broadcast_resume_sent_at, 'Chat acknowledgement is recorded');
        assert.deepStrictEqual(scheduled, [501, 502], 'global chat is asked for the first go-live and its resumed part (live-global keeps one attempt per broadcast)');
    });

    await check('the studio shows /@name/studio, which opens the studio for its owner and the channel for anyone else', async () => {
        const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
        const fn = /function showStudioAddress\(\) \{[\s\S]*?\n\}/.exec(app);
        assert.ok(fn, 'showStudioAddress is in app.js');
        assert.match(app, /loadBroadcastPage\(\); showStudioAddress\(\);/, 'the studio route shows it');
        const calls = [];
        const run = new Function('location', 'currentUser', 'history', `${fn[0]}; showStudioAddress();`);
        run({ pathname: '/broadcast', search: '', hash: '' }, { username: 'goosely' }, { state: null, replaceState: (s, t, u) => calls.push(u) });
        run({ pathname: '/broadcast/slot-2', search: '', hash: '' }, { username: 'goosely' }, { state: null, replaceState: (s, t, u) => calls.push(u) });
        run({ pathname: '/broadcast', search: '', hash: '' }, null, { state: null, replaceState: (s, t, u) => calls.push(u) });
        assert.deepStrictEqual(calls, ['/@goosely/studio'], 'only the plain studio of a signed-in streamer');
        assert.match(app, /segments\[1\] === 'studio'\) \{[\s\S]{0,400}navigate\(mine \? `\/broadcast\$\{location\.search\}` : `\/@\$\{username\}`, true\)/, 'the route sends everyone else to the channel');
    });

    await check('the studio hands over the link when it goes live, and on the desktop control row', async () => {
        const studio = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'broadcast-studio.js'), 'utf8');
        assert.match(studio, /function celebrate\(streamId\)/);
        assert.match(studio, /window\.bcStudio = \{[^}]*copyLink, celebrate, streamLink/);
        const bc = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'broadcast.js'), 'utf8');
        assert.match(bc, /bcStudio\.celebrate\(streamData\.id\)/);
        const frag = fs.readFileSync(path.join(__dirname, '..', 'public', 'fragments', 'broadcast.html'), 'utf8');
        assert.match(frag, /onclick="window\.bcStudio && bcStudio\.copyLink\(this\)"/);
    });

    if (failures) { console.log(`\ngo-live link: ${failures} failed`); process.exit(1); }
    console.log('\ngo-live link: all checks passed');
})();

'use strict';
// Unlisted streams (migration 0078; the owner, 12-24: a stream that only feeds RobotStreamer has no place on the front
// page, and no AI looks at it). On the real schema, over HTTP where a page asks:
//   - it is on no list: Live Now, the home's featured stream, who streamed lately, the site menu, the sitemap's read;
//   - its channel is offline to everybody who does not name the slot; /@name/slot (by its name) gets it and only it;
//   - nobody is told: no global line, no live.stream.* event; going unlisted on air tells the others "ended";
//   - the AI jobs read the listed streams only;
//   - listed again, everything is back.
//   node --import ./test/helpers/pg-preload.mjs test/unlisted-streams.test.js
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');

process.env.NODE_ENV = 'test';
console.warn = () => {};
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };

const db = require('../server/db/database');
(async () => {
    await db.initDb();
    const mk = async (username) => {
        await db.createUser({ username, email: `${username}@x`, password_hash: 'x', display_name: username, stream_key: username.padEnd(32, '0') });
        const id = (await db.getUserByUsername(username)).id; await db.ensureChannel(id); return id;
    };
    const ann = await mk('annie'), bob = await mk('bobby');
    const slot = async (uid, slug) => Number((await db.run('INSERT INTO managed_streams (user_id, slug, title, protocol, stream_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ov_now(), ov_now()) RETURNING id',
        [uid, slug, slug, 'webrtc', `${uid}${slug}`.padEnd(40, 'a')])).lastInsertRowid);
    const saver = await slot(ann, 'saver'), main = await slot(bob, 'main');
    const live = async (uid, ms, title) => Number((await db.run(`INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live, viewer_count, started_at, media_seen_at, created_at)
        VALUES (?, ?, ?, 'webrtc', 1, 2, ov_now(), ov_now(), ov_now()) RETURNING id`, [uid, ms, title])).lastInsertRowid);
    const screensaver = await live(ann, saver, 'Holiday screensaver'), show = await live(bob, main, 'A real show');

    // Everything a public dataset asks for is in order: only the switch may keep it out.
    await db.run(`UPDATE streams SET content_labels = '{"labels":[],"suggested":[]}', is_nsfw = 0`);
    await db.run("INSERT INTO linked_accounts (user_id, service, service_user_id, service_username, subject_id) VALUES (?, 'network', '77', 'annie', 'usr_01KZZZZZZZZZZZZZZZZZZZZZZZ')", [ann]);
    await db.run("UPDATE streams SET tags = '[\"annies-tag\"]' WHERE id = ?", [screensaver]);

    require('../server/media-proxy/lookups').publicVodsForStreams = async () => new Map();
    require('../server/media-proxy/lookups').publicPartsForStreams = async () => new Map();
    const media = require('../server/media-client');
    media.listVods = async () => ({ vods: [], total: 0 }); media.listClips = async () => ({ clips: [], total: 0 }); media.viewCounts = async () => ({});
    const app = express();
    app.use('/api/streams', require('../server/streaming/routes'));
    app.use('/api/home', require('../server/home/routes'));
    const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
    const get = async (p) => { const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`); assert.strictEqual(r.status, 200, p); return await r.json(); };
    const titles = (rows) => (rows || []).filter((s) => s.is_live).map((s) => s.title);
    const menu = async () => JSON.stringify(await require('../server/menu-card').createMenuCard().card());
    const { createLiveGlobal } = require('../server/streaming/live-global');
    const sent = [];
    const global = () => createLiveGlobal({ db, deliver: async (b) => { sent.push(b); return 1; }, log: { warn() {} } }).post(screensaver);
    const events = require('../server/events/stream-events');
    const doc = async () => await require('../server/events/search-documents').documentFor(ann);
    try {
        // Listed, the default: there like any other.
        assert.deepStrictEqual(titles((await get('/api/streams')).streams).sort(), ['A real show', 'Holiday screensaver']);
        assert.deepStrictEqual(titles((await get('/api/streams/channel/annie/live')).streams), ['Holiday screensaver']);
        assert.strictEqual((await events.envelopeFor('started', screensaver)).event_type, 'live.stream.started');
        assert.strictEqual((await events.envelopeFor('ended', screensaver)).payload.dataset_eligible, true, 'listed: it may be in a public dataset');
        assert.strictEqual((await doc()).facets.live, true);

        await db.updateManagedStream(saver, ann, { unlisted: true });
        await require('../server/streaming/unlisted').changed(await db.getManagedStreamById(saver));

        // On no list.
        assert.deepStrictEqual(titles((await get('/api/streams')).streams), ['A real show']);
        const featured = await get('/api/home/featured');
        assert.deepStrictEqual([featured.stream.title, featured.count], ['A real show', 1]);
        const lately = (await get('/api/streams/recently-online?limit=10')).streamers.map((s) => s.username);
        assert.deepStrictEqual(lately, ['bobby'], 'who streamed lately');
        assert.ok(!(await menu()).includes('annie') && !(await menu()).includes('Holiday'), 'the site menu');
        const { newPeople, ...streamsOfPulse } = await db.getHomePulse(), pulse = JSON.stringify(streamsOfPulse);   // a new account is news of its own
        assert.ok(pulse.includes('bobby') && !pulse.includes('annie'), 'the home pulse: who is live, who streamed most');
        const air = JSON.stringify(await require('../server/rundown/read').onAir());
        assert.ok(air.includes('A real show') && !air.includes('Holiday'), 'the Rundown, on air');
        assert.ok(!(await db.getStreamTagUsage()).some((r) => String(r.tags).includes('annies-tag')), 'tags in use');
        assert.strictEqual(await require('../server/media-proxy/hidden-streams').isHidden(screensaver), true, 'what the AI wrote before leaves the public pages');
        assert.strictEqual(await require('../server/media-proxy/hidden-streams').isHidden(show), false);
        assert.deepStrictEqual((await db.getListedStreams()).map((s) => Number(s.id)), [show]);
        assert.deepStrictEqual((await db.getLiveStreams()).map((s) => Number(s.id)).sort(), [screensaver, show].sort(), 'the machinery still has it: recorder, restreams, chat relays');

        // Its channel is offline, except to who names the slot.
        // A slot with a name opens by it only: its number and its stream's count up (test/unlisted-by-name.test.js).
        for (const p of ['/api/streams/channel/annie/live', '/api/streams/channel/annie?pollOnly=1', '/api/streams/channel/annie?pollOnly=1&mine=1', '/api/streams/channel/annie/live?slot=other',
            `/api/streams/channel/annie/live?slot=${saver}`, `/api/streams/channel/annie?pollOnly=1&slot=${saver}`, `/api/streams/channel/annie/live?stream=${screensaver}`]) {
            const d = await get(p);
            assert.deepStrictEqual(titles(d.streams), [], p);
            assert.ok(!JSON.stringify(d).includes('Holiday') && !JSON.stringify(d.managed_streams || []).includes('saver'), `${p} does not name it`);
        }
        for (const p of ['/api/streams/channel/annie/live?slot=saver', '/api/streams/channel/annie?pollOnly=1&slot=saver', '/api/streams/channel/annie?vodManagedStreamSlug=saver', `/api/streams/channel/annie/live?slot=saver&stream=${screensaver}`]) {
            const d = await get(p);
            assert.deepStrictEqual(titles(d.streams), ['Holiday screensaver'], p);
            assert.ok(!JSON.stringify(d).includes('aaaaaaaa'), 'and never its key');
        }
        assert.strictEqual((await get('/api/streams/channel/annie/viewers')).live, false);

        assert.deepStrictEqual(titles((await get(`/api/streams/channel/annie/live?stream=${show}`)).streams), [], "another channel's stream names nothing here");
        // The pages that carry a slot in their own address pass it on: the OBS chat overlay, the embed, the pop-outs.
        const page = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
        assert.match(page('obs/chat.html'), /channel\/\$\{encodeURIComponent\(lookupUsername\)\}\$\{slotParam \? `\?slot=/);
        // By the slot's name first: a named unlisted slot opens by nothing else.
        assert.match(page('js/channel-embed.js'), /pollOnly=1\$\{wantSlot \|\| wantSource \? `&slot=\$\{encodeURIComponent\(wantSlot \|\| wantSource\)\}/);
        assert.match(page('js/stream-popout.js'), /pollOnly=1\$\{slotRef \? `&slot=/);
        assert.match(page('js/stream-popout.js'), /const slotRef = cfg\.slotRef != null \? String\(cfg\.slotRef\) : slotId;/);
        assert.match(page('popout-chat.html'), /if \(pinnedStreamId\) ask\.set\('stream', String\(pinnedStreamId\)\);\s+if \(pinnedSlot\) ask\.set\('slot', pinnedSlot\);/);
        assert.match(page('popout-chat.html'), /const pinnedSlot = String\(params\.get\('slot'\) \|\| ''\)/);
        assert.match(page('popout-chat.html'), /\+ \(pinnedSlot \? '\?slot=' \+ encodeURIComponent\(pinnedSlot\) : ''\);/, 'and keeps it when it tidies its address');

        // Nobody is told.
        assert.deepStrictEqual(await global(), { posted: false, why: 'unlisted' }); assert.strictEqual(sent.length, 0);
        assert.strictEqual(await events.envelopeFor('started', screensaver), null);
        // ... not even when the database fails while the go-live is worked out: not known to be listed is not told.
        {
            const live = require('../server/streaming/live-events'), known = db.isStreamUnlisted, emitted = [];
            const res = { write: (x) => emitted.push(String(x)), on() {}, set() {}, status() { return res; }, flushHeaders() {}, writeHead() {} };
            db.isStreamUnlisted = async () => { throw new Error('pool closed'); };
            try { live.subscribe({ on() {}, headers: {}, query: {}, socket: { setTimeout() {}, setNoDelay() {}, setKeepAlive() {} } }, res); await live.announceGoLive({ id: screensaver, user_id: ann, title: 'Holiday screensaver' }, { id: ann, username: 'annie' }); await new Promise((r) => setTimeout(r, 80)); } finally { db.isStreamUnlisted = known; }
            assert.ok(!emitted.join('').includes('Holiday'), 'a failed read announces nothing');
        }
        assert.strictEqual(await events.envelopeFor('ended', screensaver), null);
        const bye = await events.envelopeFor('ended', screensaver, { leaving: true });
        assert.strictEqual(bye.event_type, 'live.stream.ended');
        assert.ok(bye.payload.ended_at && bye.payload.dataset_eligible === false, 'the sites that heard "started" hear "ended"');
        const d = await doc();
        assert.ok(d === null || (d.facets.live === false && !d.body.includes('Holiday')), 'Search');
        assert.strictEqual(await db.isStreamUnlisted(screensaver), true); assert.strictEqual(await db.isStreamUnlisted(show), false);

        // The AI rests: the three jobs that look and listen read the listed streams, and a direct ask is refused.
        for (const f of ['stream-memory-job', 'timeline-job', 'auto-clip-job']) {
            const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'ai', `${f}.js`), 'utf8');
            assert.ok(src.includes('db.getListedStreams()') && !src.includes('db.getLiveStreams()'), f);
        }
        await db.run("INSERT INTO stream_timeline_events (stream_id, user_id, kind, start_sec, end_sec, text, created_at) VALUES (?, ?, 'speech', 1, 4, 'said before', ov_now()), (?, ?, 'speech', 1, 4, 'said on the show', ov_now())", [screensaver, ann, show, bob]);
        assert.deepStrictEqual((await require('../server/rundown/desk').candidates()).map((s) => Number(s.id)), [show], 'the Rundown writer');
        // Its recordings and clips enter no AI queue; another stream's do.
        {
            const outcomes = require('../server/media-proxy/outcomes');
            await outcomes.apply('vod.ready', { id: 9001, stream_id: screensaver }); await outcomes.apply('clip.ready', { id: 9104, stream_id: screensaver, start_time: 5, end_time: 20, duration_seconds: 15 });
            await outcomes.apply('vod.ready', { id: 9002, stream_id: show }); await outcomes.apply('clip.ready', { id: 9102, stream_id: show });
            assert.deepStrictEqual([(await db.getVodsNeedingTranscript(9)).map((r) => Number(r.id)), (await db.getMediaNeedingAiAnalysis('clip', 9)).filter((r) => r.transcript_status === 'pending').map((r) => Number(r.id))], [[9002], [9102]], 'the AI queues');
            // A row that got in all the same (a trimmed clip, a slot unlisted later) is never handed to the AI, and steps aside.
            await db.setVodTranscriptStatus(9003, 'pending'); await db.setClipTranscriptStatus(9103, 'pending');
            const of = { 9001: screensaver, 9002: show, 9003: screensaver, 9104: screensaver, 9102: show, 9103: screensaver };
            media.getVod = async (id) => ({ id, stream_id: of[id], status: 'ready' }); media.getClip = async (id) => ({ id, stream_id: of[id], status: 'ready' });
            const remote = require('../server/ai/ai-media-analyze'), given = [], kept = { enabled: remote.enabled, analyze: remote.analyze };
            remote.enabled = () => true; remote.analyze = async (kind, item) => { given.push(`${kind} ${item.id}`); };
            await require('../server/ai/backfill-job').tick();
            Object.assign(remote, kept);
            assert.deepStrictEqual(given.sort(), ['clip 9102', 'vod 9002'], 'the backfill job');
            for (const q of [db.getVodsNeedingOverview, db.getClipsNeedingOverview, db.getVodsNeedingTranscript, db.getClipsNeedingTranscript]) assert.ok(!(await q(9)).some((r) => Number(of[r.id]) === screensaver), 'out of every queue for a day');
        }
        // Sound still waiting when the switch is pressed is thrown away, never transcribed.
        {
            const audio = require('../server/ai/stream-audio'), said = [];
            const real = { ...audio };
            Object.assign(audio, { spooledStreamIds: () => [screensaver], stopContinuousCapture: () => {}, pendingSegments: (id) => (Number(id) === screensaver ? [{ path: '/nope', offsetSec: 0 }] : []), purgeSpool: (id) => said.push(Number(id)), isCapturing: () => true, startContinuousCapture: async () => {} });
            const transcribe = require('../server/ai/transcribe'); const heard = [];
            for (const k of Object.keys(transcribe)) if (/^transcribe/.test(k) && typeof transcribe[k] === 'function') transcribe[k] = async (...x) => { heard.push(x); return null; };
            const ai = require('../server/ai/ai-analysis'); ai.transcriptionEnabled = async () => true;
            await db.setSetting('ai_timeline_enabled', 'true');
            await require('../server/ai/timeline-job').tick();
            assert.deepStrictEqual([said, heard.length], [[screensaver], 0], 'purged, not heard');
            Object.assign(audio, real);
        }
        assert.ok(!await require('../server/ai/stream-memory-job').captureMemoryNow(await db.getStreamById(screensaver)));
        // The AI's fresh publication proof says no too: a snapshot read while the slot was still listed buys no look.
        {
            const ai = require('../server/ai/ai-analysis'), vision = require('../server/ai/stream-vision');
            const kept = { enabled: ai.streamMemoryEnabled, capture: vision.captureFrame }; let looked = 0;
            ai.streamMemoryEnabled = async () => true; vision.captureFrame = async () => { looked++; return null; };
            assert.ok(!await db.getCurrentPublishedBroadcast(screensaver), 'no AI publication while unlisted');
            assert.strictEqual(await require('../server/ai/stream-memory-job').captureMemoryNow({ ...await db.getStreamById(screensaver), unlisted: false }), false);
            assert.strictEqual(looked, 0, 'no frame taken of an unlisted slot');
            ai.streamMemoryEnabled = kept.enabled; vision.captureFrame = kept.capture;
        }

        // Listed again: back.
        await db.updateManagedStream(saver, ann, { unlisted: false });
        assert.deepStrictEqual(titles((await get('/api/streams')).streams).sort(), ['A real show', 'Holiday screensaver']);
        assert.deepStrictEqual(titles((await get('/api/streams/channel/annie/live')).streams), ['Holiday screensaver']);
        assert.deepStrictEqual(await global(), { posted: true });
        assert.ok(await db.getCurrentPublishedBroadcast(screensaver), 'listed again: an AI publication again');
        assert.strictEqual((await events.envelopeFor('ended', screensaver)).payload.dataset_eligible, false, 'hidden for a while: in no public dataset, listed again or not');
        // The slot deleted while unlisted (migration 0079): its sessions keep out of everything, they do not come back.
        await db.updateManagedStream(saver, ann, { unlisted: true });
        await db.run("UPDATE streams SET is_live = 0, ended_at = ov_now() WHERE id = ?", [screensaver]);
        await db.deleteManagedStream(saver, ann);
        require('../server/media-proxy/hidden-streams').forget(ann);
        assert.strictEqual((await db.get('SELECT managed_stream_id FROM streams WHERE id = ?', [screensaver])).managed_stream_id, null, 'the slot is gone');
        assert.strictEqual(await db.isStreamUnlisted(screensaver), true, 'still unlisted');
        assert.strictEqual((await db.getStreamById(screensaver)).unlisted, true);
        assert.ok(!(await db.getRecentStreams(20)).some((s) => Number(s.id) === screensaver), 'who streamed lately');
        assert.ok(!(await get('/api/streams/recently-online?limit=10')).streamers.some((s) => s.username === 'annie'), 'who streamed lately, over HTTP');
        assert.ok(!(await db.getStreamTagUsage()).some((r) => String(r.tags).includes('annies-tag')), 'tags in use');
        assert.strictEqual(await require('../server/media-proxy/hidden-streams').isHidden(screensaver), true, 'its AI words stay off the public pages');
        assert.strictEqual(await events.envelopeFor('ended', screensaver), null, 'no public fact');
        const after = await doc();
        assert.ok(after === null || !after.body.includes('Holiday'), 'Search');
        assert.strictEqual(await db.isStreamUnlisted(show), false, 'another stream is untouched');
        // A session that went live between the "not live" check and the delete keeps out too: no global line, no AI.
        await db.run('UPDATE streams SET is_live = 1, ended_at = NULL WHERE id = ?', [screensaver]);
        assert.deepStrictEqual(await global(), { posted: false, why: 'unlisted' }, 'nobody is told');
        assert.deepStrictEqual((await db.getListedStreams()).map((s) => Number(s.id)), [show], 'the AI jobs read the listed streams');
        assert.ok(!(await db.getChannelLiveStreams(ann)).length, 'its channel is offline');
        assert.ok(!await db.getCurrentPublishedBroadcast(screensaver), 'a session kept unlisted is no AI publication either');
        await db.run('UPDATE streams SET is_live = 0, ended_at = ov_now() WHERE id = ?', [screensaver]);
        quiet('unlisted-streams: on no list, only at its own address, told to nobody, no AI; and back when listed again');
        process.exit(0);
    } finally { server.close(); }
})().catch((e) => { console.error(e); process.exit(1); });

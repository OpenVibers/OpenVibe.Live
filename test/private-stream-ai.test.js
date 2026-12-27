/**
 * What the AI wrote down of a stream leaves with its recording (server/media-proxy/hidden-streams.js). On 2026-12-23 a
 * private stream's whole transcript, its moments and their pictures still answered anybody who asked with its number, and
 * the channel's AI Timeline listed the numbers. Checked as a stranger on every public reader: the AI Timeline, the name
 * card's memories, the transcript, the pictures, and what the public overview is written from.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/private-stream-ai.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

process.env.NODE_ENV = 'test';
const say = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) say(...a); };
console.warn = () => {};

const db = require('../server/db/database');

(async () => {
    await db.initDb();
    await db.getDb().prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role, created_at) OVERRIDING SYSTEM VALUE
        VALUES (61, 'erin', 'Erin', 'erin@x', 'x', 'streamer', '2025-01-01 00:00:00')`).run();
    await db.ensureChannel(61);
    const channel = await db.getChannelByUserId(61);
    const pictures = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-private-ai-'));
    const FRAME_UUID = '3f2b8c1e-9a4d-4e7b-8c21-5d6f7a8b9c0d';
    const stream = async (title, vodId) => {
        const id = Number((await db.createStream({ user_id: 61, channel_id: channel.id, title, protocol: 'rtmp' })).lastInsertRowid);
        if (title !== 'LIVE NOW') await db.endStream(id);
        if (vodId) await db.run("INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id) VALUES (?, 'part', 0, 600, ?)", [id, vodId]);
        await db.run('INSERT INTO stream_memories (stream_id, user_id, offset_seconds, captured_at, description, tags, thumbnail_url, transcript_json) VALUES (?, 61, 20, ov_now(), ?, ?, ?, ?)',
            [id, `MEMORY OF ${title}`, '[]', `/data/ai-moments/${id}/20.jpg`, JSON.stringify([{ start: 1, end: 4, text: `WORDS OF ${title}` }])]);
        fs.mkdirSync(path.join(pictures, String(id)));
        fs.writeFileSync(path.join(pictures, String(id), '20.jpg'), 'jpeg');
        // The name stream-memory-job gives a new capture's frame: <offset>-<uuid>.jpg.
        fs.writeFileSync(path.join(pictures, String(id), `20-${FRAME_UUID}.jpg`), 'jpeg');
        return id;
    };
    const ids = {
        open: await stream('OPEN', 71), closed: await stream('CLOSED', 72), link: await stream('LINK ONLY', 73), people: await stream('FOR PEOPLE', 74), gone: await stream('DELETED', 75),
        joined: await stream('RECONNECTED', 80), taken: await stream('TAKEN DOWN', 76), mixed: await stream('TWO PARTS', 77), early: await stream('BEFORE HISTORY'), never: await stream('NEVER RECORDED'), live: await stream('LIVE NOW', 79),
    };
    await db.run("INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id) VALUES (?, 'part', 600, 900, 78)", [ids.mixed]);
    await db.run("INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id) VALUES (?, 'part', 600, 900, 81)", [ids.joined]);
    await db.run('UPDATE streams SET replay_removed_at = ov_now() WHERE id = ?', [ids.taken]);
    await db.run('UPDATE streams SET is_live = 1 WHERE id = ?', [ids.live]);

    // OpenVibe.Media, as the recordings are now
    const media = require('../server/media-client');
    const vod = (id, streamId, visibility, extra = {}) => ({ id, user_id: 61, stream_id: streamId, visibility, is_public: visibility === 'public', status: 'ready', ...extra });
    let rows = [vod(71, ids.open, 'public'), vod(72, ids.closed, 'private'), vod(73, ids.link, 'unlisted'), vod(74, ids.people, 'public', { audience: 'people' }), vod(76, ids.taken, 'public'),
        vod(77, ids.mixed, 'public'), vod(78, ids.mixed, 'private', { part_of: 77 }), vod(80, ids.joined, 'public'), vod(81, ids.joined, 'public', { part_of: 80 }), vod(70, ids.early, 'private'), vod(79, ids.live, 'private', { is_recording: true })];
    let down = false, asked = 0;
    let gale = [], hale = [], iris = [], publicListDown = false;   // the recordings of three more streamers, below
    media.listVods = async (q = {}) => {
        if (q.include_private) asked++;
        if (down) throw new media.MediaApiError('Media unreachable', 0);
        if (publicListDown && !q.include_private) throw new media.MediaApiError('Media timed out', 0);
        if (publicListEmpty && !q.include_private) return null;
        const other = { 62: gale, 63: hale, 64: iris }[Number(q.user_id)];
        if (other) {
            const list = other.filter((v) => q.include_private || v.visibility === 'public');
            return { vods: list.slice(Number(q.offset) || 0, (Number(q.offset) || 0) + (Number(q.limit) || 50)), total: list.length };
        }
        // Like Media: a joined recording is one row, its first part, unless the parts are asked for.
        const list = rows.filter((v) => (q.include_parts || !v.part_of) && (q.include_private || v.visibility === 'public') && (!q.stream_id || v.stream_id === Number(q.stream_id)));
        return { vods: list.slice(Number(q.offset) || 0, (Number(q.offset) || 0) + (Number(q.limit) || 50)), total: list.length };
    };
    let getVodDown = false, getVodEmpty = false, publicListEmpty = false;
    // Like Media: Live's key sees every recording of its own, so an id it does not know answers 404 (deleted). An empty
    // 200 is what media-client gives when the body never came.
    media.getVod = async (id) => {
        if (getVodDown) throw new media.MediaApiError('Media timed out', 0);
        if (getVodEmpty) return null;
        const v = rows.find((r) => r.id === Number(id));
        if (!v) throw new media.MediaApiError('VOD not found', 404, { error: 'VOD not found' });
        return v;
    };

    const hidden = require('../server/media-proxy/hidden-streams');
    const express = require('express');
    const app = express();
    app.use('/api/chat-ai', require('../server/ai/chat-ai-routes'));
    app.use('/data/ai-moments', hidden.pictureGate, express.static(pictures, { maxAge: '5m', index: false }));
    // What server/index.js mounts at /data/ai-moments: the frame router (ai/moment-frames.js), which keeps the same rule.
    process.env.AI_MOMENTS_PATH = pictures;
    app.use('/served', require('../server/ai/moment-frames').createRoutes({ db, media }));
    const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
    const get = async (p) => { const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`); return { status: r.status, text: await r.text(), cache: r.headers.get('cache-control') }; };

    // A hidden stream's transcript is an empty answer, the shape every page asks for (main's contract, #1865), not a 404.
    const said = async (sid) => { const t = await get(`/api/chat-ai/transcript/${sid}`); assert.strictEqual(t.status, 200, `transcript ${sid}`); return t.text.includes('WORDS'); };
    const SHOWN = ['open', 'joined', 'never', 'live'], HIDDEN = ['closed', 'link', 'people', 'gone', 'taken', 'mixed', 'early'];
    assert.deepStrictEqual([...(await hidden.forUser(61)).hidden].sort((a, b) => a - b), HIDDEN.map((k) => ids[k]).sort((a, b) => a - b), 'private, link, people, deleted, taken down, one private part, from before the history');

    const timeline = JSON.parse((await get('/api/chat-ai/timeline/erin')).text);
    assert.deepStrictEqual(timeline.sessions.map((s) => s.id).sort((a, b) => a - b), SHOWN.map((k) => ids[k]).sort((a, b) => a - b));
    assert.deepStrictEqual([timeline.index.length, timeline.sessionCount, timeline.momentCount], [4, 4, 4], 'the counts tell nothing either');
    const card = await get('/api/chat-ai/user/61');
    for (const name of ['CLOSED', 'LINK ONLY', 'FOR PEOPLE', 'DELETED', 'TAKEN DOWN', 'TWO PARTS', 'BEFORE HISTORY']) assert.ok(!card.text.includes(name) && !JSON.stringify(timeline).includes(name), name);
    for (const key of HIDDEN) {
        const t = await get(`/api/chat-ai/transcript/${ids[key]}`), p = await get(`/data/ai-moments/${ids[key]}/20.jpg`);
        assert.deepStrictEqual([JSON.parse(t.text), p.status, t.cache, p.cache], [{ streamId: ids[key], vodId: null, parts: [], segments: [], events: [], coverageSec: 0 }, 404, 'no-store', 'no-store'], key);
        const s = await get(`/served/${ids[key]}/20.jpg`);
        assert.deepStrictEqual([s.status, s.cache], [404, 'private, no-store'], `the served picture of ${key}`);
        const n = await get(`/data/ai-moments/${ids[key]}/20-${FRAME_UUID}.jpg`);
        assert.deepStrictEqual([n.status, n.cache], [404, 'no-store'], `${key}: a new capture's frame leaves with its stream too`);
    }
    for (const key of SHOWN) {
        const t = await get(`/api/chat-ai/transcript/${ids[key]}`), p = await get(`/data/ai-moments/${ids[key]}/20.jpg`);
        assert.deepStrictEqual([t.status, p.status, t.text.includes('WORDS')], [200, 200, true], key);
        assert.ok(/max-age=300\b/.test(p.cache) && !/immutable/.test(p.cache), 'no cache keeps a picture for a month');
        const s = await get(`/served/${ids[key]}/20.jpg`);
        assert.deepStrictEqual([s.status, s.text, s.cache], [200, 'jpeg', 'private, no-store'], `the served picture of ${key}`);
        // A new capture's frame (review of d0f417b4, point 1: every one answered 404).
        const n = await get(`/data/ai-moments/${ids[key]}/20-${FRAME_UUID}.jpg`);
        assert.deepStrictEqual([n.status, n.text], [200, 'jpeg'], `${key}: a new capture's frame is served`);
        assert.ok(/max-age=300\b/.test(n.cache) && !/immutable/.test(n.cache), 'nor a new capture\'s');
    }
    const unknown = await get('/api/chat-ai/transcript/999999');
    assert.deepStrictEqual([unknown.status, JSON.parse(unknown.text).segments], [200, []], 'an unknown stream');

    // The path as sent, not as fetch() would clean it: the static server resolves `..` inside its root, so a public
    // stream's number in front must not open a private stream's picture (review of 22208d40, point 1).
    const rawGet = (p) => new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: server.address().port, path: p }, (r) => {
            let body = ''; r.on('data', (c) => { body += c; }); r.on('end', () => resolve({ status: r.statusCode, text: body, cache: r.headers['cache-control'] }));
        }).on('error', reject);
    });
    assert.strictEqual((await rawGet(`/data/ai-moments/${ids.open}/20.jpg`)).status, 200, 'the plain path still serves');
    assert.strictEqual((await rawGet(`/data/ai-moments/${ids.open}/20-${FRAME_UUID}.jpg`)).status, 200, 'and a new capture\'s');
    for (const p of [`${ids.open}/../${ids.closed}/20.jpg`, `${ids.open}/%2e%2e/${ids.closed}/20.jpg`, `${ids.open}/%2E%2E/${ids.closed}/20.jpg`,
        `${ids.open}/..%2f${ids.closed}%2f20.jpg`, `${ids.open}/./../${ids.closed}/20.jpg`, `${ids.open}/x/../../${ids.closed}/20.jpg`,
        `${ids.open}%2f..%2f${ids.closed}/20.jpg`, `${ids.open}/20.jpg/../../${ids.closed}/20.jpg`, `${ids.open}/../${ids.live}/../${ids.closed}/20.jpg`,
        `${ids.open}/../${ids.closed}/20-${FRAME_UUID}.jpg`, `${ids.open}/%2e%2e/${ids.closed}/20-${FRAME_UUID}.jpg`,
        // Only the exact two names: no other suffix, no capitals, no short or long uuid, no dotted name.
        `${ids.open}/20-${FRAME_UUID.toUpperCase()}.jpg`, `${ids.open}/20-${FRAME_UUID.slice(1)}.jpg`, `${ids.open}/20-${FRAME_UUID}0.jpg`,
        `${ids.open}/20-x.jpg`, `${ids.open}/20-.jpg`, `${ids.open}/-${FRAME_UUID}.jpg`, `${ids.open}/20-${FRAME_UUID}.jpg.jpg`, `${ids.open}/.frame-x/frame.jpg`]) {
        const r = await rawGet(`/data/ai-moments/${p}`);
        assert.deepStrictEqual([r.status, r.text, r.cache], [404, '', 'no-store'], p);
    }

    // The public overview is written from what everybody may watch.
    const seen = (await db.getStreamMemoriesByUser(61, 4, { without: (await hidden.forUser(61)).hidden })).map((m) => m.stream_id).sort((a, b) => a - b);
    assert.deepStrictEqual(seen, SHOWN.map((k) => ids[k]).sort((a, b) => a - b), 'private ones do not use up the limit');

    assert.strictEqual(await db.countStreamMemoriesByUser(61, { without: (await hidden.forUser(61)).hidden }), 4, 'nor does the tab\'s number');

    // An overview written before is withheld until it is written again without them, and again when one more goes private.
    await db.upsertStreamerOverview(61, { overview: 'Erin talks about CLOSED things at home.', sources: JSON.stringify({ memories: 9 }) });
    assert.strictEqual(await hidden.overviewFor(61), null, 'written when nobody asked');
    assert.ok(String((await db.getStreamerOverview(61)).generated_at).startsWith('2000-01-01'), 'the job takes it next');
    assert.ok(!(await get('/api/chat-ai/user/61')).text.includes('CLOSED things') && !(await get('/api/chat-ai/timeline/erin')).text.includes('CLOSED things'));
    const left = [...(await hidden.forUser(61)).hidden];
    await db.upsertStreamerOverview(61, { overview: 'Erin plays games with friends.', sources: JSON.stringify({ pastes: 1, public_pastes: true, without: left }) });
    assert.ok((await hidden.overviewFor(61)).overview.includes('plays games') && (await get('/api/chat-ai/user/61')).text.includes('plays games'));
    await db.upsertStreamerOverview(61, { overview: 'Erin plays games with friends.', sources: JSON.stringify({ pastes: 1, public_pastes: true, without: left.slice(1) }) });
    assert.strictEqual(await hidden.overviewFor(61), null, 'one more is hidden than it left out');
    // Written from pastes before only public ones were used: it may tell of a private paste or a hidden stream's AI note,
    // which `without` does not list (review of 22208d40, point 3). Withheld and asked for again; a refused one waits.
    await db.upsertStreamerOverview(61, { overview: 'Erin wrote PRIVATE PASTE things.', sources: JSON.stringify({ memories: 4, pastes: 2, without: left }) });
    hidden._reset();
    assert.strictEqual(await hidden.overviewFor(61), null, 'pastes of any visibility');
    assert.ok(String((await db.getStreamerOverview(61)).generated_at).startsWith('2000-01-01'), 'the job writes it again');
    await db.markStreamerOverviewRefused(61, 'floor');
    hidden._reset();
    assert.strictEqual(await hidden.overviewFor(61), null, 'a refused one keeps the old text: still withheld');
    assert.ok(!String((await db.getStreamerOverview(61)).generated_at).startsWith('2000-01-01'), 'and the floor\'s day is kept');
    await db.upsertStreamerOverview(61, { overview: 'Erin plays games with friends.', sources: JSON.stringify({ memories: 4, pastes: 0, without: left }) });
    assert.ok((await hidden.overviewFor(61)).overview.includes('plays games'), 'one written from no pastes is shown');

    // The AI Timeline answers the overview it checked, not the copy in its 15-minute cache: an overview withdrawn and
    // written again is not shown again (review of b6c55981, point 3).
    await db.clearAiTimelineCache(61);
    await db.upsertStreamerOverview(61, { overview: 'Erin WITHDRAWN once told of a private night.', sources: JSON.stringify({ pastes: 1, public_pastes: true, without: left }) });
    assert.ok((await get('/api/chat-ai/timeline/erin')).text.includes('WITHDRAWN'), 'the timeline is kept with this one');
    await db.upsertStreamerOverview(61, { overview: 'Erin builds things.', sources: JSON.stringify({ pastes: 1, public_pastes: true, without: left }) });
    const again = await get('/api/chat-ai/timeline/erin');
    assert.ok(!again.text.includes('WITHDRAWN'), 'the withdrawn overview is not served from the kept timeline');
    assert.strictEqual(JSON.parse(again.text).overview.overview, 'Erin builds things.');

    // The whole-person synthesis is matched to what it was made from by content, not by two lengths: one made from a
    // withdrawn overview of the same length is not shown again (review of d913a079, point 7).
    const insightClient = require('../server/chat/insight-client'), realGetUser = insightClient.getUser;
    insightClient.getUser = async () => ({ overview_alltime: 'Chats kindly.' });
    try {
        const withdrawn = 'Erin SECRET things.', current = 'Erin builds things.';
        assert.strictEqual(withdrawn.length, current.length);
        await db.setState('ai_whole_overview_61', JSON.stringify({ text: 'SYNTH: Erin SECRET things, chats kindly.', generated_at: Date.now(), src: `${withdrawn.length}|${'Chats kindly.'.length}` }));
        const whole = JSON.parse((await get('/api/chat-ai/timeline/erin')).text).combinedOverview;
        assert.ok(!String(whole).includes('SECRET'), 'an equal-length rewrite does not bring the old synthesis back');
        assert.strictEqual(whole, `${current}\n\nChats kindly.`, 'the plain stitch of what is shown now');
        const src = 'sha256:' + require('crypto').createHash('sha256').update(current).update('\0').update('Chats kindly.').digest('hex');
        await db.setState('ai_whole_overview_61', JSON.stringify({ text: 'SYNTH: Erin builds and chats.', generated_at: Date.now(), src }));
        assert.strictEqual(JSON.parse((await get('/api/chat-ai/timeline/erin')).text).combinedOverview, 'SYNTH: Erin builds and chats.', 'one made from these texts is shown');
    } finally { insightClient.getUser = realGetUser; }

    // Going private takes effect though the timeline itself is kept 15 minutes; one minute's answers cost one question.
    asked = 0;
    await Promise.all([get('/api/chat-ai/timeline/erin'), get(`/data/ai-moments/${ids.open}/20.jpg`), get(`/api/chat-ai/transcript/${ids.open}`)]);
    assert.strictEqual(asked, 0, 'kept for a minute');
    rows = rows.map((v) => (v.id === 71 ? { ...v, visibility: 'private', is_public: false } : v));
    hidden._reset();
    assert.ok(!(await get('/api/chat-ai/timeline/erin')).text.includes('MEMORY OF OPEN'), 'the kept timeline drops it');
    assert.strictEqual((await get(`/data/ai-moments/${ids.open}/20.jpg`)).status, 404);
    assert.strictEqual((await get(`/served/${ids.open}/20.jpg`)).status, 404, 'the served picture goes private with it');

    // Media silent and nothing kept: nothing is shown.
    down = true;
    hidden._reset();
    assert.deepStrictEqual(JSON.parse((await get('/api/chat-ai/timeline/erin')).text).sessions, []);
    assert.strictEqual(await said(ids.never), false);
    assert.strictEqual((await get(`/served/${ids.never}/20.jpg`)).status, 404, 'nor a served picture while it cannot be known');
    down = false;
    assert.strictEqual(await said(ids.never), true, 'and back when Media answers');
    assert.strictEqual((await get(`/served/${ids.never}/20.jpg`)).status, 200, 'the served picture too');

    // A refresh Media does not answer is not the old answer again: a recording may have gone private since (point 1).
    hidden._reset();
    assert.strictEqual(await said(ids.never), true);
    down = true;
    const realNow = Date.now;
    Date.now = () => realNow() + 61_000;   // the minute's answer is due again
    try {
        assert.strictEqual(await said(ids.never), false, 'a failed refresh shows nothing');
        assert.deepStrictEqual(JSON.parse((await get('/api/chat-ai/timeline/erin')).text).sessions, []);
    } finally { Date.now = realNow; down = false; }

    // A late fresh answer stays its own (review of f14598a8, point 2). A link reader's lookup (recap.js notStricterAtMedia
    // asks fresh) reads the slot while it is listed and is held there; the owner unlists it, which forgets the kept answer;
    // a stranger's refresh fails. The held lookup then finishes: what it read before the switch must not become the
    // answer strangers are given for the next minute.
    const lateSlot = Number((await db.run("INSERT INTO managed_streams (user_id, slug, title, protocol, stream_key, created_at, updated_at) VALUES (61, 'late', 'late', 'webrtc', ?, ov_now(), ov_now()) RETURNING id",
        ['61late'.padEnd(40, 'a')])).lastInsertRowid);
    await db.run('UPDATE streams SET managed_stream_id = ? WHERE id = ?', [lateSlot, ids.never]);
    hidden._reset();
    assert.strictEqual(await said(ids.never), true, 'listed: its words are shown');
    const realAll = db.all;
    let hold = null, reached = null;
    const held = new Promise((r) => { reached = r; });
    db.all = async (sql, params) => {
        const out = await realAll(sql, params);
        if (hold && /kept_unlisted/.test(sql)) { const wait = hold; hold = null; reached(); await wait; }
        return out;
    };
    let release;
    hold = new Promise((r) => { release = r; });
    try {
        const linkReader = hidden.forUser(61, { fresh: true });
        await held;   // it has read the slot as listed
        await db.updateManagedStream(lateSlot, 61, { unlisted: true });
        await require('../server/streaming/unlisted').changed(await db.getManagedStreamById(lateSlot));
        down = true;
        assert.strictEqual(await said(ids.never), false, 'the stranger\'s refresh fails: nothing');
        down = false;
        release();
        assert.strictEqual((await linkReader).hidden.has(ids.never), false, 'the held lookup answers what it read, to its own reader');
        assert.strictEqual(await said(ids.never), false, 'the next stranger is not admitted by the late answer');
        assert.strictEqual(await said(ids.never), false, 'nor the one after');
        assert.strictEqual(await hidden.isHidden(ids.never), true);
    } finally {
        db.all = realAll; down = false; if (release) release();
        await db.run('UPDATE streams SET managed_stream_id = NULL, kept_unlisted = false WHERE id = ?', [ids.never]);
        await db.run('DELETE FROM managed_streams WHERE id = ?', [lateSlot]);
        hidden._reset();
    }
    assert.strictEqual(await said(ids.never), true, 'listed again: shown');

    // More recordings than 10,000: the last one is read like the first (point 4).
    await db.getDb().prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role, created_at) OVERRIDING SYSTEM VALUE
        VALUES (62, 'gale', 'Gale', 'gale@x', 'x', 'streamer', '2025-01-01 00:00:00'), (63, 'hale', 'Hale', 'hale@x', 'x', 'streamer', '2025-01-01 00:00:00')`).run();
    const otherStream = async (uid, vodId, word) => {
        await db.ensureChannel(uid);
        const ch = await db.getChannelByUserId(uid);
        const id = Number((await db.createStream({ user_id: uid, channel_id: ch.id, title: word, protocol: 'rtmp' })).lastInsertRowid);
        await db.endStream(id);
        await db.run("INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id) VALUES (?, 'part', 0, 600, ?)", [id, vodId]);
        await db.run('INSERT INTO stream_memories (stream_id, user_id, offset_seconds, captured_at, description, tags, transcript_json) VALUES (?, ?, 20, ov_now(), ?, ?, ?)',
            [id, uid, `MEMORY OF ${word}`, '[]', JSON.stringify([{ start: 1, end: 4, text: `WORDS OF ${word}` }])]);
        return id;
    };
    const lastOne = await otherStream(62, 40_000, 'GALE LAST');
    gale = Array.from({ length: 10_001 }, (_, i) => ({ id: 30_000 + i, user_id: 62, stream_id: i === 10_000 ? lastOne : null, visibility: 'public', is_public: true, status: 'ready' }));
    gale[10_000].id = 40_000;
    hidden._reset();
    assert.ok(!(await hidden.forUser(62)).hidden.has(lastOne), 'the 10,001st public recording is not hidden');
    assert.strictEqual(await said(lastOne), true);
    gale[10_000] = { ...gale[10_000], visibility: 'private', is_public: false };
    hidden._reset();
    assert.strictEqual(await said(lastOne), false, 'and hidden once it is private');

    // A streamer with nothing public is not due on every tick: their overview is emptied and stamped (point 5).
    const onlyPrivate = await otherStream(63, 50_000, 'HALE SECRET');
    hale = [{ id: 50_000, user_id: 63, stream_id: onlyPrivate, visibility: 'private', is_public: false, status: 'ready' }];
    await db.upsertStreamerOverview(63, { overview: 'Hale once talked about HALE SECRET things.', sources: JSON.stringify({ memories: 1 }) });
    await db.run("UPDATE streamer_overviews SET generated_at = '2000-01-01 00:00:00' WHERE user_id = 63");
    require('../server/ai/llm').isEnabled = async () => true;
    const analysis = require('../server/ai/ai-analysis');
    analysis.withinBudget = async () => true;
    // OpenVibe.Community: what it lists of each person, public or not (Live asks for the hidden ones as staff).
    const PASTES = { erin: [
        { id: 1, slug: 'p-open', title: 'NOTE OF RECONNECTED', visibility: 'public', stream_id: ids.joined, ai_summary: 'an open note', metadata: JSON.stringify({ ai_moment: true, live: true, stream_id: ids.joined }) },
        { id: 2, slug: 'p-plain', title: 'A PLAIN PASTE', visibility: 'public', ai_summary: 'a plain one' },
        { id: 3, slug: 'p-vod', title: 'NOTE OF VOD 80', visibility: 'public', ai_summary: 'from a public recording', metadata: JSON.stringify({ ai_moment: true, vod_id: 80, vod_link: '/vod/80?t=20' }) },
        { id: 4, slug: 'p-closed', title: 'NOTE OF CLOSED', visibility: 'public', stream_id: ids.closed, ai_summary: 'a private stream' },
        { id: 5, slug: 'p-meta', title: 'NOTE OF TAKEN DOWN', visibility: 'public', ai_summary: 'a taken-down replay', metadata: JSON.stringify({ ai_moment: true, live: true, stream_id: ids.taken }) },
        { id: 6, slug: 'p-link', title: 'NOTE OF VOD 72', visibility: 'public', ai_summary: 'a private recording', metadata: JSON.stringify({ ai_moment: true, vod_link: '/vod/72?t=5' }) },
        { id: 7, slug: 'p-private', title: 'A PRIVATE PASTE', visibility: 'private', ai_summary: 'only for me' },
        { id: 8, slug: 'p-unlisted', title: 'AN UNLISTED PASTE', visibility: 'unlisted', ai_summary: 'only for the link' },
    ] };
    let communityDown = false, pageTwoEmpty = false, dropAfterPageOne = null, afterPageOne = null;
    const pasteAsks = [];
    const realPasteRequest = require('../server/pastes-client').request;
    require('../server/pastes-client').request = async (method, p, { query = {} } = {}) => {
        if (communityDown) throw new Error('Community timed out');
        const list = (PASTES[query.username] || []).filter((x) => query.include_unlisted || x.visibility === 'public');
        pasteAsks.push({ username: query.username, limit: query.limit, offset: query.offset });
        if (pageTwoEmpty && Number(query.offset) > 0) return { pastes: [], total: list.length };
        const page = list.slice(Number(query.offset) || 0, (Number(query.offset) || 0) + (Number(query.limit) || list.length));
        const answer = { pastes: page.map((x) => ({ ...x })), total: list.length };
        // The streamer deletes a paste once the first page has been served: the rest of the list slides up one place.
        if (dropAfterPageOne != null && !(Number(query.offset) > 0)) {
            PASTES[query.username] = PASTES[query.username].filter((x) => x.id !== dropAfterPageOne);
            dropAfterPageOne = null;
        }
        if (afterPageOne && !(Number(query.offset) > 0)) { const change = afterPageOne; afterPageOne = null; change(PASTES[query.username]); }
        return answer;
    };
    // The overview everybody reads is written from public pastes only, and none of a hidden stream or recording.
    let wrote = null;
    require('../server/ai/ai-service').structured = async (kind, input) => { if (input.streamer && input.streamer.username === 'erin') { wrote = input; return { overview: 'Erin plays games and writes notes.' }; } throw new Error('nothing public: no AI call'); };
    hidden._reset();
    await analysis.generateStreamerOverview(61);
    assert.deepStrictEqual(wrote.pastes.map((x) => x.title).sort(), ['A PLAIN PASTE', 'NOTE OF RECONNECTED', 'NOTE OF VOD 80'], 'public pastes of streams and recordings everybody may watch');
    const written = await db.getStreamerOverview(61);
    assert.strictEqual(JSON.parse(written.sources).public_pastes, true);
    assert.ok((await hidden.overviewFor(61)).overview.includes('writes notes'), 'and shown');
    assert.ok((await db.getStreamersNeedingOverview({ limit: 50 })).some((r) => Number(r.user_id) === 63), 'due before');
    assert.strictEqual(await analysis.generateStreamerOverview(63), null);
    assert.ok(!(await db.getStreamersNeedingOverview({ limit: 50 })).some((r) => Number(r.user_id) === 63), 'not due again at once');
    const emptied = await db.getStreamerOverview(63);
    assert.deepStrictEqual([emptied.overview, emptied.overview_short], ['', null], 'the old text is gone, not kept');

    // Only a paste is public and the stream memories are hidden: a source that did not answer is not "nothing public", so
    // the saved overview stays (review of 851d681d, point 3: a Community timeout emptied it).
    await db.getDb().prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role, created_at) OVERRIDING SYSTEM VALUE
        VALUES (64, 'iris', 'Iris', 'iris@x', 'x', 'streamer', '2025-01-01 00:00:00')`).run();
    const irisPrivate = await otherStream(64, 60_000, 'IRIS SECRET');
    iris = [{ id: 60_000, user_id: 64, stream_id: irisPrivate, visibility: 'private', is_public: false, status: 'ready' }];
    PASTES.iris = [{ id: 20, slug: 'i-plain', title: 'IRIS PASTE', visibility: 'public', ai_summary: 'a public paste' }];
    const SAVED = 'Iris writes long public pastes.';
    await db.upsertStreamerOverview(64, { overview: SAVED, line: 'Iris writes.', sources: JSON.stringify({ pastes: 1 }) });
    const irisText = async () => (await db.getStreamerOverview(64)).overview;
    for (const [what, set] of [['Community timed out', (v) => { communityDown = v; }], ['Media\'s public list timed out', (v) => { publicListDown = v; }]]) {
        hidden._reset();
        set(true);
        if (what.startsWith('Media')) PASTES.iris = [];   // nothing else to write from either
        try { assert.strictEqual(await analysis.generateStreamerOverview(64), null, what); } finally { set(false); }
        assert.strictEqual(await irisText(), SAVED, `${what}: the saved overview stays`);
        PASTES.iris = [{ id: 20, slug: 'i-plain', title: 'IRIS PASTE', visibility: 'public', ai_summary: 'a public paste' }];
    }
    // Its only public paste is a note of a recording Media could not be asked about: not known, so not cleared either.
    PASTES.iris = [{ id: 21, slug: 'i-vod', title: 'IRIS NOTE', visibility: 'public', ai_summary: 'a note', metadata: JSON.stringify({ ai_moment: true, vod_id: 71 }) }];
    hidden._reset(); require('../server/media-proxy/recording-shown')._reset();
    getVodDown = true;
    try { assert.strictEqual(await analysis.generateStreamerOverview(64), null, 'the recording could not be checked'); } finally { getVodDown = false; }
    assert.strictEqual(await irisText(), SAVED, 'a failed recording check keeps the saved overview');
    hidden._reset(); require('../server/media-proxy/recording-shown')._reset();
    getVodEmpty = true;
    try { assert.strictEqual(await analysis.generateStreamerOverview(64), null, 'Media answered 200 with no recording'); } finally { getVodEmpty = false; }
    assert.strictEqual(await irisText(), SAVED, 'an empty recording answer keeps the saved overview');

    // The answer came (HTTP 200) and its body did not: a timeout after the headers is a failed read, not an empty list
    // (review of c2b1d5e0, point 3). Through the real paste client, with Community's body cut off mid-read.
    PASTES.iris = [{ id: 20, slug: 'i-plain', title: 'IRIS PASTE', visibility: 'public', ai_summary: 'a public paste' }];
    const pastesClient = require('../server/pastes-client'), principal = require('../server/net/network-principal');
    const fakePaste = pastesClient.request, realHeaders = principal.serviceHeaders, realFetch = globalThis.fetch;
    let cutOff = 0;
    pastesClient.request = realPasteRequest;
    principal.serviceHeaders = async () => ({ Authorization: 'Bearer test' });
    globalThis.fetch = async (url, opts) => {
        if (!String(url).includes('/api/pastes')) return realFetch(url, opts);
        cutOff++;
        return new Response(new ReadableStream({ start(c) {
            c.enqueue(new TextEncoder().encode('{"pastes":[{"id":20,"slug":"i-plain"'));
            c.error(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }));
        } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    try {
        hidden._reset();
        assert.strictEqual(await analysis.generateStreamerOverview(64), null, 'Community\'s body never came');
    } finally { pastesClient.request = fakePaste; principal.serviceHeaders = realHeaders; globalThis.fetch = realFetch; }
    assert.strictEqual(cutOff, 1, 'the real client asked Community');
    assert.strictEqual(await irisText(), SAVED, 'a body read that failed after 200 keeps the saved overview');
    // The same for Media's public list: an empty 200 is not "no recordings".
    PASTES.iris = [];
    hidden._reset();
    publicListEmpty = true;
    try { assert.strictEqual(await analysis.generateStreamerOverview(64), null, 'Media\'s list came back empty-bodied'); } finally { publicListEmpty = false; }
    assert.strictEqual(await irisText(), SAVED, 'an empty-bodied recording list keeps the saved overview');

    // Its only public paste is a note of a recording Media says is gone (404): that is an answer, so the overview is emptied
    // and stamped like any with nothing public, not left due on every tick (review of c2b1d5e0, point 4).
    PASTES.iris = [{ id: 22, slug: 'i-gone', title: 'IRIS NOTE OF A DELETED RECORDING', visibility: 'public', ai_summary: 'a note', metadata: JSON.stringify({ ai_moment: true, vod_id: 99 }) }];
    await db.run("UPDATE streamer_overviews SET generated_at = '2000-01-01 00:00:00' WHERE user_id = 64");
    assert.ok((await db.getStreamersNeedingOverview({ limit: 50 })).some((r) => Number(r.user_id) === 64), 'Iris is due');
    hidden._reset(); require('../server/media-proxy/recording-shown')._reset();
    assert.strictEqual(await analysis.generateStreamerOverview(64), null);
    assert.strictEqual(await irisText(), '', 'a deleted recording is a finished check: emptied');
    assert.ok(!(await db.getStreamersNeedingOverview({ limit: 50 })).some((r) => Number(r.user_id) === 64), 'and stamped: not due again at once');
    await db.upsertStreamerOverview(64, { overview: SAVED, line: 'Iris writes.', sources: JSON.stringify({ pastes: 1 }) });
    // 26 public pastes and only the 26th is summarized: the first page of 25 does not hold it (review of bc0c792c, point 2).
    // Community's total says more is there, so the next page is read: the overview is written from that paste, and a page
    // that cannot be read keeps the saved texts instead of clearing them.
    const many = (summarizedAt) => Array.from({ length: 26 }, (_, i) => ({ id: 100 + i, slug: `i-${i}`, title: `IRIS PASTE ${i + 1}`, visibility: 'public', ai_summary: i + 1 === summarizedAt ? 'the one that counts' : null }));
    PASTES.iris = many(26);
    hidden._reset(); require('../server/media-proxy/recording-shown')._reset();
    await db.upsertStreamerOverview(64, { overview: SAVED, line: 'Iris writes.', sources: JSON.stringify({ pastes: 1 }) });
    pasteAsks.length = 0;
    let irisInput = null;
    const structured = require('../server/ai/ai-service').structured;
    require('../server/ai/ai-service').structured = async (kind, input) => { irisInput = input; return { overview: 'Iris wrote one note that counts.', line: 'Iris notes.' }; };
    try { await analysis.generateStreamerOverview(64); } finally { require('../server/ai/ai-service').structured = structured; }
    assert.deepStrictEqual(irisInput && irisInput.pastes.map((x) => x.title), ['IRIS PASTE 26'], 'the 26th paste is read from the second page');
    assert.deepStrictEqual(pasteAsks.map((a) => a.offset), [0, 25], 'both pages were asked for');
    assert.strictEqual(await irisText(), 'Iris wrote one note that counts.');
    // The second page does not come (an empty page though the total says 26): the first 25 hold nothing, which is not "nothing public".
    PASTES.iris = many(26).map((x) => ({ ...x, ai_summary: null }));
    await db.upsertStreamerOverview(64, { overview: SAVED, line: 'Iris writes.', sources: JSON.stringify({ pastes: 1 }) });
    hidden._reset(); require('../server/media-proxy/recording-shown')._reset();
    pageTwoEmpty = true;
    try { assert.strictEqual(await analysis.generateStreamerOverview(64), null); } finally { pageTwoEmpty = false; }
    assert.strictEqual(await irisText(), SAVED, 'a page left unchecked keeps the saved overview');
    assert.ok((await db.getStreamerOverview(64)).overview_short, 'and the card line');
    // Only the 26th is summarized and an unsummarized paste on page one is deleted between the reads: the 26th slides to
    // place 25, offset 25 answers nothing, and the new total (25) equals what was seen counting the deleted one. The list
    // moved, so the read is not complete and both saved texts stay (review of 2bf40656, point 2).
    PASTES.iris = many(26);
    await db.upsertStreamerOverview(64, { overview: SAVED, line: 'Iris writes.', sources: JSON.stringify({ pastes: 1 }) });
    hidden._reset(); require('../server/media-proxy/recording-shown')._reset();
    pasteAsks.length = 0;
    dropAfterPageOne = 103;
    let movedCalls = 0;
    require('../server/ai/ai-service').structured = async () => { movedCalls++; return { overview: 'Iris wrote one note that counts.', line: 'Iris notes.' }; };
    try { assert.strictEqual(await analysis.generateStreamerOverview(64), null); } finally { require('../server/ai/ai-service').structured = structured; dropAfterPageOne = null; }
    assert.deepStrictEqual(pasteAsks.map((a) => a.offset), [0, 25], 'the second page was asked for after the delete');
    assert.strictEqual(movedCalls, 0, 'the moved page held nothing to write from');
    assert.strictEqual(await irisText(), SAVED, 'a list that moved between pages keeps the saved overview');
    assert.ok((await db.getStreamerOverview(64)).overview_short, 'and the card line');
    // The next run reads the list as it now stands and writes from the surviving public summary.
    hidden._reset(); require('../server/media-proxy/recording-shown')._reset();
    require('../server/ai/ai-service').structured = async (kind, input) => { irisInput = input; return { overview: 'Iris wrote one note that counts.', line: 'Iris notes.' }; };
    try { await analysis.generateStreamerOverview(64); } finally { require('../server/ai/ai-service').structured = structured; }
    assert.deepStrictEqual(irisInput.pastes.map((x) => x.title), ['IRIS PASTE 26'], 'the surviving summary is written from');
    assert.strictEqual(await irisText(), 'Iris wrote one note that counts.');
    // The same total, and still one skipped (review of a8f6c8c1, point 3): between the pages paste 1 is deleted and an
    // older, unsummarized paste is made public. The 26th slides to place 25, offset 25 answers the older one, and 26
    // distinct pastes were seen against a total of 26. A second read finds a different list, so both saved texts stay.
    PASTES.iris = [...many(26), { id: 126, slug: 'i-old', title: 'IRIS OLD PASTE', visibility: 'private', ai_summary: null }];
    await db.upsertStreamerOverview(64, { overview: SAVED, line: 'Iris writes.', sources: JSON.stringify({ pastes: 1 }) });
    hidden._reset(); require('../server/media-proxy/recording-shown')._reset();
    pasteAsks.length = 0;
    afterPageOne = (list) => { list.splice(0, 1); list.find((x) => x.id === 126).visibility = 'public'; };
    let swapCalls = 0;
    require('../server/ai/ai-service').structured = async () => { swapCalls++; return { overview: 'Iris wrote one note that counts.', line: 'Iris notes.' }; };
    try { assert.strictEqual(await analysis.generateStreamerOverview(64), null); } finally { require('../server/ai/ai-service').structured = structured; afterPageOne = null; }
    assert.strictEqual(swapCalls, 0, 'the torn read held nothing to write from');
    assert.deepStrictEqual(pasteAsks.map((a) => a.offset), [0, 25, 0, 25], 'the list was read again before clearing');
    assert.strictEqual(await irisText(), SAVED, 'an unchanged total over a moved list keeps the saved overview');
    assert.ok((await db.getStreamerOverview(64)).overview_short, 'and the card line');
    hidden._reset(); require('../server/media-proxy/recording-shown')._reset();
    require('../server/ai/ai-service').structured = async (kind, input) => { irisInput = input; return { overview: 'Iris wrote one note that counts.', line: 'Iris notes.' }; };
    try { await analysis.generateStreamerOverview(64); } finally { require('../server/ai/ai-service').structured = structured; }
    assert.deepStrictEqual(irisInput.pastes.map((x) => x.title), ['IRIS PASTE 26'], 'the next run writes from the 26th');
    PASTES.iris = many(26).map((x) => ({ ...x, ai_summary: null }));
    await db.upsertStreamerOverview(64, { overview: SAVED, line: 'Iris writes.', sources: JSON.stringify({ pastes: 1 }) });
    // All pages read and none summarized, twice alike: nothing public, emptied.
    hidden._reset(); require('../server/media-proxy/recording-shown')._reset();
    assert.strictEqual(await analysis.generateStreamerOverview(64), null);
    assert.strictEqual(await irisText(), '', 'every page read, none summarized: emptied');
    await db.upsertStreamerOverview(64, { overview: SAVED, line: 'Iris writes.', sources: JSON.stringify({ pastes: 1 }) });

    // Every source answered and nothing is public: then it is emptied, as for Hale.
    PASTES.iris = [];
    hidden._reset(); require('../server/media-proxy/recording-shown')._reset();
    assert.strictEqual(await analysis.generateStreamerOverview(64), null);
    assert.strictEqual(await irisText(), '', 'emptied once every source answered');

    server.close();
    fs.rmSync(pictures, { recursive: true, force: true });
    console.log('private streams: the AI timeline, the name card, transcripts, pictures and the overview leave with the recording');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });

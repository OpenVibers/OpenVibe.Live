'use strict';
// Every way to a stream by its number asks the same question about who may watch (streaming/stream-gate.js). On the real
// schema and the real routes:
//   - the RTMP picture, GET /api/streams/rtmp-proxy/<number>.flv, of a named unlisted slot opens with its name only
//     (?slot=<name>), and to its streamer and staff; the link the channel page, the stream read and the studio hand out
//     carries the name; a listed stream's plays by the number as before;
//   - an unlisted slot made so before the save named it (and not saved since) has no name: its number opens it to its
//     streamer and staff only, never to a stranger counting numbers; migration 0106 names it, and by that name it plays;
//   - the picture of a session kept unlisted after its slot was deleted (migration 0079), and of a private agent stream,
//     goes to its streamer and staff only;
//   - the channel's reads, /live?stream=<number> and ?slot=null, open a kept session to nobody; its streamer's own read
//     (?mine=1) still has it.
//   node test/stream-number-gate.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');

process.env.NODE_ENV = 'test';
console.warn = () => {};
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };

const db = require('../server/db/database');
(async () => {
    await db.initDb();
    const auth = require('../server/auth/auth');
    const signIn = async (req) => { const u = await db.getUserById(Number(req.headers['x-test-user'] || 0)); if (u) req.user = u; return u; };
    auth.requireAuth = async (req, res, next) => ((await signIn(req)) ? next() : res.status(401).json({ error: 'Authentication required' }));
    auth.optionalAuth = async (req, res, next) => { await signIn(req); next(); };

    // The RTMP server's HTTP-FLV side (NMS at rtmp.port + 8000): any key gets a few bytes of picture.
    const nms = await new Promise((r) => { const s = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'video/x-flv' }); res.end('FLV'); }).listen(0, '127.0.0.1', () => r(s)); });
    require('../server/config').rtmp.port = nms.address().port - 8000;
    require('../server/openre/mirror').sessionForStream = async () => null;

    const mk = async (username) => {
        await db.createUser({ username, email: `${username}@x`, password_hash: 'x', display_name: username, stream_key: username.padEnd(32, '0') });
        const id = (await db.getUserByUsername(username)).id; await db.ensureChannel(id); return id;
    };
    const run = Date.now().toString(36).slice(-6);   // the test database may outlive a run: its own names
    const A = `gann${run}`, B = `gbob${run}`;
    const ann = await mk(A), bob = await mk(B);
    const staff = await mk(`gmod${run}`);
    await db.run("UPDATE users SET role = 'global_mod' WHERE id = ?", [staff]);
    const slot = async (uid, slug, title, kind = 'normal') => Number((await db.run('INSERT INTO managed_streams (user_id, slug, title, protocol, stream_key, kind, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ov_now(), ov_now()) RETURNING id',
        [uid, slug, title, 'rtmp', `${uid}${slug || title}${run}`.padEnd(40, 'a'), kind])).lastInsertRowid);
    const live = async (uid, ms, title) => Number((await db.run(`INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live, viewer_count, started_at, media_seen_at, created_at)
        VALUES (?, ?, ?, 'rtmp', 1, 2, datetime('now', '-5 minutes'), ov_now(), ov_now()) RETURNING id`, [uid, ms, title])).lastInsertRowid);

    require('../server/media-proxy/lookups').publicVodsForStreams = async () => new Map();
    require('../server/media-proxy/lookups').publicPartsForStreams = async () => new Map();
    const media = require('../server/media-client');
    media.listVods = async () => ({ vods: [], total: 0 }); media.listClips = async () => ({ clips: [], total: 0 }); media.viewCounts = async () => ({});
    const app = express();
    app.use(express.json());
    app.use('/api/streams', require('../server/streaming/routes'));
    const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
    const base = () => `http://127.0.0.1:${server.address().port}`;
    const call = async (method, p, { as = null, body } = {}) => {
        const r = await fetch(`${base()}/api${p}`, { method, headers: { 'content-type': 'application/json', ...(as ? { 'x-test-user': String(as) } : {}) }, body: body ? JSON.stringify(body) : undefined });
        const text = await r.text();
        let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* the picture */ }
        return { status: r.status, text, body: json };
    };
    // The picture at a path (the FLV proxy's): 200 with the bytes, or its refusal.
    const picture = async (p, as = null) => { const r = await call('GET', p, { as }); return r.status === 200 && r.text === 'FLV' ? 'plays' : r.status; };
    const flv = (sid, q = '') => `/streams/rtmp-proxy/${sid}.flv${q}`;
    const liveIds = (b) => ((b && b.streams) || []).filter((s) => s.is_live).map((s) => Number(s.id));

    try {
        // A named unlisted slot (named by the studio's save).
        const ms = await slot(ann, null, 'Back room');
        const sid = await live(ann, ms, 'Back room stream');
        const saved = await call('PUT', `/streams/managed/${ms}`, { as: ann, body: { unlisted: true } });
        assert.strictEqual(saved.status, 200);
        const name = saved.body.managed_stream.slug;
        assert.ok(name, 'named by the save');

        for (const as of [null, bob]) {
            const who = as ? 'another account' : 'signed out';
            assert.strictEqual(await picture(flv(sid), as), 404, `${who}: the number alone does not play a named unlisted slot's picture`);
            assert.strictEqual(await picture(flv(sid, `?slot=${ms}`), as), 404, `${who}: nor with the slot's number`);
            assert.strictEqual(await picture(flv(sid, `?slot=${name}`), as), 'plays', `${who}: with its name it plays`);
        }
        assert.strictEqual(await picture(flv(sid), ann), 'plays', 'its streamer plays it by the number');
        assert.strictEqual(await picture(flv(sid), staff), 'plays', 'and staff');

        // The links handed out carry the name, so whoever was given one plays it.
        const page = await call('GET', `/streams/channel/${A}/live?slot=${name}`);
        const card = page.body.streams.find((s) => Number(s.id) === sid);
        assert.ok(card && card.endpoint, 'the channel page by the name has the stream');
        assert.strictEqual(card.endpoint.flvUrl, `/api/streams/rtmp-proxy/${sid}.flv?slot=${encodeURIComponent(name)}`, 'its link names the slot');
        assert.strictEqual(await picture(card.endpoint.flvUrl.replace(/^\/api/, '')), 'plays', 'and the page\'s link plays signed out');
        const read = await call('GET', `/streams/${sid}?slot=${name}`);
        assert.strictEqual(read.status, 200);
        assert.strictEqual(await picture(read.body.stream.endpoint.flvUrl.replace(/^\/api/, '')), 'plays', 'so does the stream read\'s');
        // The WebRTC player and the PIP add the name to their viewer socket from the stream they were given
        // (stream-player.js initWebRTC, stream-pip.js; test/stream-number-gate-socket.test.js): the channel page's read and
        // the stream read carry it.
        const full = await call('GET', `/streams/channel/${A}?slot=${name}`);
        const given = ((full.body && full.body.streams) || []).find((s) => Number(s.id) === sid);
        for (const [what, s] of [['the channel page\'s read', given], ['the stream read', read.body.stream]]) {
            assert.ok(s && s.unlisted === true && s.managed_stream_slug === name, `${what} names the slot: ${JSON.stringify(s && { unlisted: s.unlisted, slug: s.managed_stream_slug })}`);
        }
        const studio = await call('GET', `/streams/${sid}/endpoint`, { as: ann });
        assert.strictEqual(studio.status, 200);
        assert.strictEqual(await picture(studio.body.endpoint.flvUrl.replace(/^\/api/, '')), 'plays', 'and the studio\'s');

        // Listed: the number plays, as before.
        const open = await slot(bob, `open${run}`, 'Open');
        const openSid = await live(bob, open, 'Open stream');
        assert.strictEqual(await picture(flv(openSid)), 'plays', 'a listed stream plays by its number');
        // Unlisted before it had a name (made so before the save named it, not saved since): the number counts up, so it
        // opens nothing of it to a stranger, not its picture, nor its reads, nor the slot by its number.
        const old = await slot(ann, null, 'Old room');
        const oldSid = await live(ann, old, 'Old room stream');
        const bare = await slot(bob, null, 'Bare listed');   // a listed slot with no name: the migration leaves it so
        await db.run('UPDATE managed_streams SET unlisted = true WHERE id = ?', [old]);
        for (const as of [null, bob]) {
            const who = as ? 'another account' : 'signed out';
            assert.strictEqual(await picture(flv(oldSid), as), 404, `${who}: an unlisted slot with no name does not play by its stream's number`);
            assert.strictEqual(await picture(flv(oldSid, `?slot=${old}`), as), 404, `${who}: nor with the slot's number`);
            for (const p of ['', '/pips', '/health', '/history']) assert.strictEqual((await call('GET', `/streams/${oldSid}${p}`, { as })).status, 404, `${who}: /streams/<number>${p}`);
            assert.ok(!liveIds((await call('GET', `/streams/channel/${A}?slot=${old}`, { as })).body).includes(oldSid), `${who}: the channel page by the slot's number`);
            assert.ok(!liveIds((await call('GET', `/streams/channel/${A}/live?stream=${oldSid}`, { as })).body).includes(oldSid), `${who}: the pop-out by the stream's number`);
            assert.strictEqual((await call('GET', `/streams/channel/${A}/resolve/${old}`, { as })).status, 404, `${who}: /resolve by the slot's number`);
        }
        assert.strictEqual(await picture(flv(oldSid), ann), 'plays', 'its streamer plays it by the number');
        assert.strictEqual(await picture(flv(oldSid), staff), 'plays', 'and staff');
        // Migration 0106 names every such slot as the save would, so it has an address again; listed slots keep theirs.
        const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '0107_unlisted_slots_named.sql'), 'utf8');
        assert.match(sql, /^-- phase: migrate\n/, 'a migrate-phase migration');
        await db.run(sql.split('\n').filter((l) => !l.startsWith('--')).join('\n'));
        const oldName = (await db.get('SELECT slug FROM managed_streams WHERE id = ?', [old])).slug;
        assert.match(String(oldName), /^u[a-h2-9]{24}$/, `named nobody can guess: ${oldName}`);
        assert.ok(db.isValidManagedStreamSlug(oldName), 'a name the studio accepts');
        assert.strictEqual((await db.get('SELECT slug FROM managed_streams WHERE id = ?', [bare])).slug, null, 'a listed slot with no name keeps none');
        assert.strictEqual((await db.get('SELECT slug FROM managed_streams WHERE id = ?', [ms])).slug, name, 'a named unlisted slot keeps its name');
        assert.strictEqual(await picture(flv(oldSid)), 404, 'the number still opens nothing');
        assert.strictEqual(await picture(flv(oldSid, `?slot=${oldName}`)), 'plays', 'by its new name it plays');

        // A private agent stream's picture: its streamer and staff only (its page hands the others a view ticket).
        const agent = await slot(ann, `agent${run}`, 'Agent', 'agent');
        const agentSid = await live(ann, agent, 'Agent stream');
        for (const as of [null, bob]) assert.strictEqual(await picture(flv(agentSid, `?slot=agent${run}`), as), 404, 'a private agent stream\'s picture does not open by number');
        assert.strictEqual(await picture(flv(agentSid), ann), 'plays', 'its streamer plays it');

        // A session kept unlisted when its slot went (still live: the slot was deleted as it started).
        const gone = await slot(ann, null, 'Gone room');
        await db.run('UPDATE managed_streams SET unlisted = true WHERE id = ?', [gone]);
        await db.deleteManagedStream(gone, ann);
        const keptSid = await live(ann, null, 'Gone room stream');
        await db.run('UPDATE streams SET kept_unlisted = true WHERE id = ?', [keptSid]);
        for (const as of [null, bob]) {
            const who = as ? 'another account' : 'signed out';
            for (const p of [`/streams/channel/${A}/live?stream=${keptSid}`, `/streams/channel/${A}/live?slot=null`, `/streams/channel/${A}?slot=null`, `/streams/channel/${A}/viewers?slot=null`]) {
                const r = await call('GET', p, { as });
                assert.strictEqual(r.status, 200, p);
                assert.ok(!liveIds(r.body).includes(keptSid), `${who} ${p}: a kept session opens by no address`);
                if (r.body && 'live' in r.body && !r.body.streams) assert.strictEqual(r.body.live, false, `${who} ${p}: not counted live`);
            }
            assert.strictEqual(await picture(flv(keptSid), as), 404, `${who}: nor its picture`);
        }
        assert.ok(liveIds((await call('GET', `/streams/channel/${A}?mine=1`, { as: ann })).body).includes(keptSid), 'its streamer still finds it in their own read');
        assert.strictEqual(await picture(flv(keptSid), ann), 'plays', 'and plays it');
        assert.strictEqual(await picture(flv(keptSid), staff), 'plays', 'and staff');

        quiet('stream-number-gate: a stream\'s picture and its other reads by number ask the same question');
        process.exit(0);
    } finally { server.close(); nms.close(); }
})().catch((err) => { console.error(err); process.exit(1); });

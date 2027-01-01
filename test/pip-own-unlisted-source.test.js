'use strict';
// A streamer's own unlisted slot used as a PIP over their listed stream: its name is the only key to its page, so a
// viewer of the listed stream must not read it. On the real schema and the real routes, signed out and as another
// account, GET /api/streams/<listed number>/pips, GET /api/streams/<listed number> and the channel read name neither
// the unlisted slot nor its stream. The streamer (and staff), and the PIP editor, still get it, never from a shared
// cache; a listed PIP beside it still shows to everyone; over a slot that is unlisted too, a reader who has that slot's
// name still sees the camera. The old single-PIP read (getPipOverlayForManagedStream) keeps the same rule, and the VOD's
// PIP spans (pip-history.js) keep only what a viewer saw live.
//   node test/pip-own-unlisted-source.test.js
const assert = require('assert');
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

    const mk = async (username) => {
        await db.createUser({ username, email: `${username}@x`, password_hash: 'x', display_name: username, stream_key: username.padEnd(32, '0') });
        const id = (await db.getUserByUsername(username)).id; await db.ensureChannel(id); return id;
    };
    const run = Date.now().toString(36).slice(-6);
    const A = `pann${run}`;
    const ann = await mk(A), bob = await mk(`pbob${run}`), staff = await mk(`pmod${run}`);
    await db.run("UPDATE users SET role = 'global_mod' WHERE id = ?", [staff]);
    const slot = async (uid, slug, title) => Number((await db.run('INSERT INTO managed_streams (user_id, slug, title, protocol, stream_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ov_now(), ov_now()) RETURNING id',
        [uid, slug, title, 'webrtc', `${uid}${slug || title}`.padEnd(40, 'a')])).lastInsertRowid);
    const live = async (uid, ms, title) => Number((await db.run(`INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live, viewer_count, started_at, media_seen_at, created_at)
        VALUES (?, ?, ?, 'webrtc', 1, 2, datetime('now', '-5 minutes'), ov_now(), ov_now()) RETURNING id`, [uid, ms, title])).lastInsertRowid);

    require('../server/media-proxy/lookups').publicVodsForStreams = async () => new Map();
    require('../server/media-proxy/lookups').publicPartsForStreams = async () => new Map();
    const media = require('../server/media-client');
    media.listVods = async () => ({ vods: [], total: 0 }); media.listClips = async () => ({ clips: [], total: 0 }); media.viewCounts = async () => ({});
    const app = express();
    app.use(express.json());
    app.use('/api/streams', require('../server/streaming/routes'));
    const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
    const call = async (method, p, { as = null, body } = {}) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api${p}`, { method, headers: { 'content-type': 'application/json', ...(as ? { 'x-test-user': String(as) } : {}) }, body: body ? JSON.stringify(body) : undefined });
        const text = await r.text();
        return { status: r.status, text, body: text ? JSON.parse(text) : null, cache: r.headers.get('cache-control') || '' };
    };
    const sources = (pips) => (pips || []).map((p) => Number(p.source_msid)).sort((a, b) => a - b);

    try {
        // Ann's listed main slot, live, with two PIPs of her own: a listed one and one she made unlisted (named by the save).
        const main = await slot(ann, `main${run}`, 'Main');
        const mainSid = await live(ann, main, 'Main stream');
        const cam = await slot(ann, `cam${run}`, 'Camera');
        const camSid = await live(ann, cam, 'Camera stream');
        const hid = await slot(ann, null, 'Hidden camera');
        const hidSid = await live(ann, hid, 'Hidden camera stream');
        const saved = await call('PUT', `/streams/managed/${hid}`, { as: ann, body: { unlisted: true } });
        assert.strictEqual(saved.status, 200);
        const name = saved.body.managed_stream.slug;
        assert.match(String(name), /^u[a-km-z2-9]{15}$/, 'the unlisted slot has its secret name');
        const put = await call('PUT', `/streams/managed/${main}/pips`, { as: ann, body: { pips: [{ source_msid: hid }, { source_msid: cam }] } });
        assert.strictEqual(put.status, 200, 'the streamer may put her own unlisted slot over her stream');

        const told = (r) => r.text.includes(name) || r.text.includes(`"stream_id":${hidSid}`) || r.text.includes(`"source_msid":${hid}`);
        for (const as of [null, bob]) {
            const who = as ? 'another account' : 'signed out';
            const pips = await call('GET', `/streams/${mainSid}/pips`, { as });
            assert.strictEqual(pips.status, 200);
            assert.deepStrictEqual(sources(pips.body.pips), [cam], `${who}: /pips keeps the listed PIP and leaves out the unlisted one`);
            assert.ok(!told(pips), `${who}: /pips names neither the unlisted slot nor its stream`);
            const one = await call('GET', `/streams/${mainSid}`, { as });
            assert.strictEqual(one.status, 200);
            assert.deepStrictEqual(sources(one.body.stream.pip_overlays), [cam], `${who}: GET /streams/:id leaves it out`);
            assert.ok(!told(one), `${who}: GET /streams/:id does not name it`);
            const ch = await call('GET', `/streams/channel/${A}?slot=main${run}`, { as });
            assert.strictEqual(ch.status, 200);
            const mainLive = (ch.body.streams || []).find((s) => Number(s.id) === mainSid);
            assert.ok(mainLive, `${who}: the channel read has the listed stream`);
            assert.deepStrictEqual(sources(mainLive.pip_overlays), [cam], `${who}: the channel read leaves it out`);
            assert.ok(!ch.text.includes(name), `${who}: the channel read does not tell the name`);
        }

        // The streamer and staff still see it, with its name (the player needs it to play it), and no shared cache holds it.
        for (const as of [ann, staff]) {
            const pips = await call('GET', `/streams/${mainSid}/pips`, { as });
            assert.deepStrictEqual(sources(pips.body.pips), [cam, hid], `reader ${as}: their own PIPs, all of them`);
            assert.strictEqual(pips.body.pips.find((p) => Number(p.source_msid) === hid).slug, name);
            assert.match(pips.cache, /private/, 'the streamer\'s answer is private');
            const one = await call('GET', `/streams/${mainSid}`, { as });
            assert.deepStrictEqual(sources(one.body.stream.pip_overlays), [cam, hid]);
            assert.match(one.cache, /private/, 'GET /streams/:id for the streamer is private');
        }
        const ownCh = await call('GET', `/streams/channel/${A}?slot=main${run}`, { as: ann });
        assert.deepStrictEqual(sources((ownCh.body.streams || []).find((s) => Number(s.id) === mainSid).pip_overlays), [cam, hid], 'the streamer\'s channel read');
        const editor = await call('GET', `/streams/managed/${main}/pips`, { as: ann });
        assert.deepStrictEqual(sources(editor.body.pips), [cam, hid], 'the PIP editor lists it, so a save keeps it');

        // Over a slot that is unlisted too, the one who has that slot's name sees the camera in it.
        const room = await slot(ann, null, 'Private room');
        const roomSid = await live(ann, room, 'Private room stream');
        const roomName = (await call('PUT', `/streams/managed/${room}`, { as: ann, body: { unlisted: true } })).body.managed_stream.slug;
        await call('PUT', `/streams/managed/${room}/pips`, { as: ann, body: { pips: [{ source_msid: hid }] } });
        const inRoom = await call('GET', `/streams/${roomSid}/pips?slot=${roomName}`);
        assert.deepStrictEqual(sources(inRoom.body.pips), [hid], 'an unlisted slot\'s own unlisted camera shows to its link');
        assert.ok(camSid > 0);

        // The old single-PIP read (pip_source_msid) keeps the same rule: it named the source's slot and stream with no
        // hidden check, so wiring it to a viewer's read would have told the name again.
        await db.updateManagedStream(main, ann, { pip_source_msid: hid });
        assert.strictEqual(await db.getPipOverlayForManagedStream(main), null, 'old single PIP: a viewer\'s read leaves out her own unlisted slot over a listed one');
        const ownOld = await db.getPipOverlayForManagedStream(main, { own: true });
        assert.ok(ownOld && ownOld.source_msid === hid && ownOld.slug === name && ownOld.stream_id === hidSid, 'old single PIP: her own read has it, with its name');
        await db.updateManagedStream(room, ann, { pip_source_msid: hid });
        assert.strictEqual((await db.getPipOverlayForManagedStream(room) || {}).source_msid, hid, 'old single PIP: over a slot unlisted too, it shows');
        const bobSlot = await slot(bob, `bobmain${run}`, 'Bob main');
        await db.run('UPDATE managed_streams SET pip_source_msid = ? WHERE id = ?', [hid, bobSlot]);
        assert.strictEqual(await db.getPipOverlayForManagedStream(bobSlot, { own: true }), null, 'old single PIP: another account\'s unlisted slot, never');
        await db.updateManagedStream(main, ann, { pip_source_msid: cam });
        assert.strictEqual((await db.getPipOverlayForManagedStream(main) || {}).stream_id, camSid, 'old single PIP: a listed source shows to everyone');

        // The VOD keeps what its live stream showed a viewer: every VOD reader gets the spans (pipsForVod knows no
        // reader), so the unlisted slot over the listed stream is not kept; over the unlisted room it is.
        const pipHistory = require('../server/streaming/pip-history');
        await pipHistory.tick(Date.now());
        assert.deepStrictEqual((await pipHistory.spansOf(mainSid)).map((sp) => sp.source_stream_id), [camSid], 'the listed stream\'s VOD keeps only the listed PIP');
        assert.ok(!JSON.stringify(await pipHistory.spansOf(mainSid)).includes('Hidden camera'), 'nor the unlisted slot\'s title');
        assert.deepStrictEqual((await pipHistory.spansOf(roomSid)).map((sp) => sp.source_stream_id), [hidSid], 'the unlisted room\'s VOD keeps its camera');
        quiet('pip-own-unlisted-source: a streamer\'s own unlisted PIP is named to nobody over a listed stream');
        process.exit(0);
    } finally { server.close(); }
})().catch((err) => { console.error(err); process.exit(1); });

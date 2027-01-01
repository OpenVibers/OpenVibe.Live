'use strict';
// An unlisted slot with a name opens by that name only (follow-up of #1884 and #1888). The name is "nobody can guess"
// because the slot's number and its stream's number count up: a read that names either number must not find the
// stream, nor tell the name. On the real schema and the real routes:
//   - /streams/channel/:u?slot=<number>, /live?slot=<number>, /live?stream=<number>, /viewers?slot=<number> and
//     /streams/<stream number> (and its /pips, /health, /history) and /streams/channel/:u/resolve/<number> find nothing
//     of it, signed out or as another account;
//   - /@u/<number>/popout is no page for it (its label would tell the name); by its name it is, and its player asks by
//     the name; the chat pop-out from /@u/<name> carries the name, so it still finds the stream;
//   - by its name it is there, and the streamer (and their studio) sees it by any number;
//   - a slot made unlisted before it had a name (born before #1888, and not saved since) opens by no number either:
//     migration 0106 names it, and its streamer still sees it by any number (their chat pop-out's /live?stream=<number>
//     too, before 0106 and after, answered private, no-store).
//   node test/unlisted-by-name.test.js
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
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
    const run = Date.now().toString(36).slice(-6);   // the test database may outlive a run: its own names
    const A = `nann${run}`, B = `nbob${run}`;
    const ann = await mk(A), bob = await mk(B);
    const staff = await mk(`nmod${run}`);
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
        return { status: r.status, text, body: text ? JSON.parse(text) : null };
    };
    const liveIds = (b) => ((b && b.streams) || []).filter((s) => s.is_live).map((s) => Number(s.id));

    try {
        // A slot made unlisted through the studio's save: the server names it.
        const ms = await slot(ann, null, 'Secret room');
        const sid = await live(ann, ms, 'Secret room stream');
        const saved = await call('PUT', `/streams/managed/${ms}`, { as: ann, body: { unlisted: true } });
        assert.strictEqual(saved.status, 200);
        const name = saved.body.managed_stream.slug;
        assert.match(String(name), /^u[a-km-z2-9]{15}$/, 'named by the save');

        // By its number (signed out, and as another account): nothing of it, and never its name.
        for (const as of [null, bob]) {
            const who = as ? 'another account' : 'signed out';
            for (const p of [`/streams/channel/${A}?slot=${ms}`, `/streams/channel/${A}?vodManagedStreamId=${ms}`, `/streams/channel/${A}/live?slot=${ms}`,
                `/streams/channel/${A}/live?stream=${sid}`, `/streams/channel/${A}?pollOnly=1&slot=${ms}`]) {
                const r = await call('GET', p, { as });
                assert.strictEqual(r.status, 200, p);
                assert.deepStrictEqual(liveIds(r.body), [], `${who} ${p}: the number does not open a named unlisted slot`);
                assert.ok(!r.text.includes(name), `${who} ${p}: the name is not told`);
            }
            const viewers = await call('GET', `/streams/channel/${A}/viewers?slot=${ms}`, { as });
            assert.strictEqual(viewers.body.live, false, `${who}: /viewers by the number`);
            const byId = await call('GET', `/streams/${sid}`, { as });
            assert.strictEqual(byId.status, 404, `${who} /streams/${sid}: the stream's own number does not open it`);
            assert.ok(!byId.text.includes(name), `${who} /streams/${sid}: the name is not told`);
            const resolved = await call('GET', `/streams/channel/${A}/resolve/${ms}`, { as });
            assert.strictEqual(resolved.status, 404, `${who} /resolve/<number>: the number does not resolve a named unlisted slot`);
            assert.ok(!resolved.text.includes(name) && !resolved.text.includes('Secret room'), `${who} /resolve/<number>: neither name nor title told`);
            assert.ok(!resolved.text.includes(String(sid)), `${who} /resolve/<number>: nor its live stream`);
            for (const sub of ['pips', 'health', 'history']) {
                const r = await call('GET', `/streams/${sid}/${sub}`, { as });
                assert.strictEqual(r.status, 404, `${who} /streams/<number>/${sub}: the stream's number does not open it`);
                assert.ok(!r.text.includes(name), `${who} /streams/<number>/${sub}: the name is not told`);
            }
        }
        // Its PIPs, health and parts: by a read that names the slot, and for the streamer and staff by the number; never
        // cached for a shared cache (its address would then hand them to a read without the name).
        for (const sub of ['pips', 'health', 'history']) {
            assert.strictEqual((await call('GET', `/streams/${sid}/${sub}?slot=${name}`)).status, 200, `/streams/<number>/${sub}?slot=<name>`);
            for (const as of [ann, staff]) assert.strictEqual((await call('GET', `/streams/${sid}/${sub}`, { as })).status, 200, `/streams/<number>/${sub} for ${as === ann ? 'the streamer' : 'staff'}`);
        }
        {
            const r = await fetch(`http://127.0.0.1:${server.address().port}/api/streams/${sid}/pips?slot=${name}`);
            assert.match(String(r.headers.get('cache-control')), /^private/, 'an unlisted stream\'s PIPs are not for a shared cache');
        }
        // /resolve by the name answers anybody; the streamer (and staff) by the number too.
        {
            const byName = await call('GET', `/streams/channel/${A}/resolve/${name}`);
            assert.strictEqual(byName.status, 200);
            assert.strictEqual(byName.body.live_stream_id, sid, '/resolve by the name finds the live stream');
            for (const as of [ann, staff]) {
                const own = await call('GET', `/streams/channel/${A}/resolve/${ms}`, { as });
                assert.strictEqual(own.status, 200, `/resolve by the number for ${as === ann ? 'the streamer' : 'staff'}`);
                assert.strictEqual(own.body.managed_stream.slug, name);
            }
        }

        // By its name: there, for anybody. The pop-out names the stream and the slot.
        assert.deepStrictEqual(liveIds((await call('GET', `/streams/channel/${A}?slot=${name}`)).body), [sid], 'the name opens it');
        assert.deepStrictEqual(liveIds((await call('GET', `/streams/channel/${A}/live?slot=${name}`)).body), [sid]);
        assert.deepStrictEqual(liveIds((await call('GET', `/streams/channel/${A}/live?slot=${name}&stream=${sid}`)).body), [sid]);
        assert.strictEqual((await call('GET', `/streams/channel/${A}/viewers?slot=${name}`)).body.live, true);
        assert.strictEqual((await call('GET', `/streams/${sid}?slot=${name}`)).status, 200, 'the stream read that names the slot');
        // The streamer: by any number, and their studio's own read.
        assert.strictEqual((await call('GET', `/streams/${sid}`, { as: ann })).status, 200, 'the streamer reads their own stream');
        assert.deepStrictEqual(liveIds((await call('GET', `/streams/channel/${A}?pollOnly=1&mine=1`, { as: ann })).body), [sid]);

        // The player pop-out page: by the number, no page (it would print the name); by the name, a page asking by it.
        const embed = require('../server/streaming/channel-embed');
        const page = async (params) => { const res = { headers: {}, statusCode: 200, set(k, v) { this.headers[k] = v; return this; }, sendStatus(n) { this.statusCode = n; return this; },
            getHeader(k) { return this.headers[k]; }, setHeader(k, v) { this.headers[k] = v; }, type() { return this; }, send(t) { this.body = t; return this; } };
        await embed.popout({ params, query: {} }, res); return res; };
        const byNumber = await page({ username: A, slot: String(ms) });
        assert.strictEqual(byNumber.statusCode, 404, `/@${A}/<number>/popout`);
        assert.ok(!String(byNumber.body || '').includes(name));
        const byName = await page({ username: A, slot: name });
        assert.strictEqual(byName.statusCode, 200);
        assert.ok(byName.body.includes(`&quot;slotRef&quot;:&quot;${name}&quot;`), 'its player asks by the name');

        // The chat pop-out from the channel page at /@${A}/<name>: its window asks with the name and the stream.
        {
            const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'chat.js'), 'utf8');
            const fnText = (n) => { const i = src.indexOf(`function ${n}(`); assert.ok(i >= 0, n); return src.slice(i, src.indexOf('\n}\n', i) + 2); };
            const opened = [];
            const ctx = { location: { pathname: `/@${A}/${name}` }, chatStreamId: sid, currentChannelUsername: A, currentStreamData: null, chatChannel: null,
                document: { querySelector: () => null, getElementById: () => null }, toast() {}, setInterval() {},
                window: { screenX: 0, outerWidth: 1000, screenY: 0, open: (u) => { opened.push(u); return {}; } } };
            vm.createContext(ctx);
            vm.runInContext(`var _popoutChatWindows = new Map();\n${['_getChatPopoutContainers', 'popoutChat', 'popoutStreamChat'].map(fnText).join('\n')}\npopoutStreamChat();`, ctx);
            assert.deepStrictEqual(opened, [`/popout/${A}/${sid}?slot=${name}`], 'the pop-out carries the slot\'s name');
            const q = new URL(opened[0], 'http://x').searchParams;
            assert.deepStrictEqual(liveIds((await call('GET', `/streams/channel/${A}/live?stream=${sid}&slot=${q.get('slot')}`)).body), [sid], 'and its window finds the stream');
        }

        // Born before the name: an unlisted slot with no name yet opens by no number (they count up), but to its streamer.
        const old = await slot(ann, null, 'Old room');
        const oldSid = await live(ann, old, 'Old room stream');
        await db.run('UPDATE managed_streams SET unlisted = true WHERE id = ?', [old]);
        for (const as of [null, bob]) {
            const who = as ? 'another account' : 'signed out';
            assert.deepStrictEqual(liveIds((await call('GET', `/streams/channel/${A}?slot=${old}`, { as })).body), [], `${who}, no name yet: the slot's number opens nothing`);
            assert.deepStrictEqual(liveIds((await call('GET', `/streams/channel/${A}/live?stream=${oldSid}`, { as })).body), [], `${who}: nor the pop-out by its stream`);
            assert.strictEqual((await call('GET', `/streams/${oldSid}`, { as })).status, 404, `${who}: nor the stream's number`);
            assert.strictEqual((await call('GET', `/streams/${oldSid}/pips`, { as })).status, 404, `${who}: nor its PIPs`);
            assert.strictEqual((await call('GET', `/streams/channel/${A}/resolve/${old}`, { as })).status, 404, `${who}: nor /resolve by its number`);
        }
        assert.deepStrictEqual(liveIds((await call('GET', `/streams/channel/${A}?slot=${old}`, { as: ann })).body), [oldSid], 'its streamer finds it by the number');
        assert.strictEqual((await call('GET', `/streams/${oldSid}`, { as: ann })).status, 200, 'and reads it');
        // owner-legacy-popout: the streamer's own chat pop-out (/live?stream=<number>) still finds it, before 0106 names it and
        // after; only for them, and never for a cache. Signed out and another account: nothing, before and after.
        const popout = async (as, q) => {
            const r = await fetch(`http://127.0.0.1:${server.address().port}/api/streams/channel/${A}/live?${q}`, { headers: as ? { 'x-test-user': String(as) } : {} });
            return { ids: liveIds(await r.json()), cache: String(r.headers.get('cache-control')), vary: String(r.headers.get('vary')) };
        };
        const ownPopout = async (when) => {
            const own = await popout(ann, `stream=${oldSid}`);
            assert.deepStrictEqual(own.ids, [oldSid], `${when}: the streamer's pop-out finds their unlisted stream by its number`);
            assert.strictEqual(own.cache, 'private, no-store', `${when}: the streamer's answer is not for a cache`);
            for (const as of [null, bob]) {
                const other = await popout(as, `stream=${oldSid}`);
                assert.deepStrictEqual(other.ids, [], `${when}, ${as ? 'another account' : 'signed out'}: the pop-out by the number finds nothing`);
                assert.match(other.vary, /Cookie/, `${when}: a shared cache keys the answer by the sign-in`);
            }
        };
        await ownPopout('no name yet');
        const sql0105 = fs.readFileSync(path.join(__dirname, '..', 'migrations', '0107_unlisted_slots_named.sql'), 'utf8');
        await db.run(sql0105.split('\n').filter((l) => !l.startsWith('--')).join('\n'));
        const oldName = (await db.get('SELECT slug FROM managed_streams WHERE id = ?', [old])).slug;
        assert.ok(oldName, 'migration 0106 named it');
        await ownPopout('after 0106');
        assert.deepStrictEqual((await popout(null, `stream=${oldSid}&slot=${oldName}`)).ids, [oldSid], 'after 0106: by its new name, anybody');
        // A listed stream reads by its number as before.
        const open = await slot(bob, 'open', 'Open');
        const openSid = await live(bob, open, 'Open stream');
        assert.strictEqual((await call('GET', `/streams/${openSid}`)).status, 200);
        for (const sub of ['pips', 'health', 'history']) assert.strictEqual((await call('GET', `/streams/${openSid}/${sub}`)).status, 200, `a listed stream's ${sub} by its number`);
        {
            const r = await fetch(`http://127.0.0.1:${server.address().port}/api/streams/${openSid}/pips`);
            assert.match(String(r.headers.get('cache-control')), /^public/, 'a listed stream\'s PIPs stay shared-cacheable');
        }
        assert.deepStrictEqual(liveIds((await call('GET', `/streams/channel/${B}/live?stream=${openSid}`)).body), [openSid]);
        for (const as of [bob, ann]) assert.deepStrictEqual(liveIds((await call('GET', `/streams/channel/${B}/live?stream=${openSid}`, { as })).body), [openSid], 'a listed stream\'s pop-out, signed in');
        assert.match(String((await fetch(`http://127.0.0.1:${server.address().port}/api/streams/channel/${B}/live?stream=${openSid}`)).headers.get('cache-control')), /^public/, 'a listed pop-out read stays shared-cacheable signed out');
        assert.strictEqual((await call('GET', `/streams/channel/${B}/resolve/${open}`)).body.live_stream_id, openSid, 'a listed slot resolves by its number');
        quiet('unlisted-by-name: a named unlisted slot opens by its name only, never by its number or its stream\'s');
        process.exit(0);
    } finally { server.close(); }
})().catch((err) => { console.error(err); process.exit(1); });

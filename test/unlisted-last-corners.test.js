'use strict';
// Unlisted streams, the last corners (follow-ups of #1884). On the real schema, with the real page functions:
//   1. /@name to /@name/slot inside the site (and the polls' and the player's reloads) ask with the slot, so the page
//      finds the unlisted stream at once, not "offline";
//   2. the streamer's own reads (?mine=1, /streams/mine) have it, marked unlisted; the Go live screen wears the chip;
//   3. no AI title on an unlisted slot (the old engine and v2), not even when it is made unlisted while the AI writes,
//      and the channel's public title list leaves its titles out;
//   4. an unlisted slot with no name gets one nobody can guess (two saves at once keep one), the studio shows that
//      link and its copy button under the switch, and never the slot's number.
//   node --import ./test/helpers/pg-preload.mjs test/unlisted-last-corners.test.js
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');
const express = require('express');

process.env.NODE_ENV = 'test';
console.warn = () => {};
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };

const pub = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', 'js', f), 'utf8');
/** The real function's text, `async` included. */
const fnText = (src, name) => {
    let start = src.indexOf(`function ${name}(`);
    assert.ok(start >= 0, name);
    if (src.slice(start - 6, start) === 'async ') start -= 6;
    return src.slice(start, src.indexOf('\n}\n', start) + 2);
};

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
    const ann = await mk('cornann'), bob = await mk('cornbob');
    const slot = async (uid, slug, title = slug || 'slot') => Number((await db.run('INSERT INTO managed_streams (user_id, slug, title, protocol, stream_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ov_now(), ov_now()) RETURNING id',
        [uid, slug, title, 'webrtc', `${uid}${slug || title}`.padEnd(40, 'a')])).lastInsertRowid);
    const live = async (uid, ms, title) => Number((await db.run(`INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live, viewer_count, started_at, media_seen_at, created_at)
        VALUES (?, ?, ?, 'webrtc', 1, 2, datetime('now', '-5 minutes'), ov_now(), ov_now()) RETURNING id`, [uid, ms, title])).lastInsertRowid);
    const unlist = (ms, on = true) => db.run('UPDATE managed_streams SET unlisted = ? WHERE id = ?', [on, ms]);
    const saver = await slot(ann, 'saver');
    const screensaver = await live(ann, saver, 'Holiday screensaver');
    await unlist(saver);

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
        return { status: r.status, body: await r.json() };
    };
    const get = async (p, as) => { const r = await call('GET', p, { as }); assert.strictEqual(r.status, 200, p); return r.body; };
    const liveTitles = (d) => (d.streams || []).filter((s) => s.is_live).map((s) => s.title);

    try {
        // ── 1. The channel page asks with the slot of its own address ─────────────────────────────────────────────
        {
            const src = pub('app-channel.js');
            const asked = [];
            const ctx = {
                location: { pathname: '/@cornann', search: '' }, window: {}, URLSearchParams,
                document: { querySelector: () => null },
                api: (p) => { asked.push(p); return new Promise(() => {}); },   // the answer never comes: only the ask is looked at
                _restoreChannelChat() {}, _watchTabsClip() {}, _applyChatHistoryLinks() {}, _channelReady() {},
            };
            vm.createContext(ctx);
            vm.runInContext(`var currentChannelUsername = null, channelVodsPageByUser = {}, channelClipsPageByUser = {}, currentChannelVodFilter = null,
                currentChannelVodOrder = 'newest', _popularAhead = null, CHANNEL_VODS_PAGE_SIZE = 12, CHANNEL_CLIPS_PAGE_SIZE = 12,
                _channelVisit = 0, _clipsOfList = null, _aiClipList = null;
                let _channelAgain = null;
                ${['_takeEarly', '_profileSubject', '_channelRecordKey', '_slotAsk', '_channelAgainStop', 'loadChannelPage'].map((n) => fnText(src, n)).join('\n')}
                this.load = loadChannelPage;`, ctx);
            const lastAsk = () => asked.filter((p) => !p.endsWith('/popular')).pop();
            const visit = async (pathname, ...args) => { ctx.location.pathname = pathname; ctx.load(...args); await new Promise((r) => setImmediate(r)); return lastAsk(); };

            const first = await visit('/@cornann', 'cornann');
            assert.deepStrictEqual(liveTitles(await get(first)), [], '/@cornann: the unlisted stream is not on the channel');
            // Inside the site, /@cornann to /@cornann/saver: the same channel, so no fresh visit.
            const inside = await visit('/@cornann/saver', 'cornann', 'saver');
            assert.deepStrictEqual(liveTitles(await get(inside)), ['Holiday screensaver'], `${inside}: going to the slot finds its stream at once`);
            // The polls and the player reload with no slot: the address still names it.
            const reload = await visit('/@cornann/saver', 'cornann');
            assert.deepStrictEqual(liveTitles(await get(reload)), ['Holiday screensaver'], `${reload}: a reload keeps the slot`);
            // A fresh visit names it once, in the address the page's head asked for already.
            const fresh = await visit('/@cornbob/main', 'cornbob', 'main');
            assert.ok(fresh.includes('vodManagedStreamSlug=main') && !fresh.includes('slot='), fresh);
        }

        // ── 2. The streamer's own reads have it, marked ──────────────────────────────────────────────────────────
        {
            const asked = [];
            const ctx = { currentUser: { username: 'cornann' }, api: async (p) => { asked.push(p); return {}; }, document: { getElementById: () => ({ style: {} }) } };
            vm.createContext(ctx);
            vm.runInContext(`${fnText(pub('dashboard.js'), 'loadBotEmbedSetting')}\nthis.run = loadBotEmbedSetting;`, ctx);
            await ctx.run();
            assert.strictEqual(asked.length, 1);
            const own = (await get(asked[0], ann)).streams.find((s) => s.is_live);
            assert.ok(own && own.title === 'Holiday screensaver' && own.unlisted === true, `${asked[0]}: the dashboard's own read has it, marked unlisted`);
            assert.deepStrictEqual(liveTitles(await get(asked[0], bob)), [], 'mine=1 from somebody else is nothing');
            const mine = (await get('/streams/mine', ann)).streams.find((s) => Number(s.id) === screensaver);
            assert.strictEqual(mine.unlisted, true, '/streams/mine (the Go live screen) says it is unlisted');

            // The Go live screen's slot row: Live, and the small Unlisted chip on the unlisted slot only.
            const list = { innerHTML: '' };
            const w = { document: { getElementById: (id) => (id === 'bc-ws-list' ? list : null) }, esc: (s) => String(s), window: { _bcMyLive: [{ managed_stream_id: saver }] },
                broadcastState: { streams: new Map() }, _wsMethodLabel: () => 'Browser', _glMethodIcon: () => 'globe',
                _wsState: { selectedId: saver, managedStreams: [{ id: saver, title: 'saver', unlisted: true }, { id: 9999, title: 'open', unlisted: false }] } };
            vm.createContext(w);
            vm.runInContext(['_wsLiveStreamFor', '_wsIsManagedStreamLive', '_wsRenderSidebar'].map((n) => fnText(pub('broadcast-workspace.js'), n)).join('\n') + '\n_wsRenderSidebar();', w);
            const [mineBtn, other] = list.innerHTML.split('</button>');
            assert.ok(mineBtn.includes('>Live</span>') && mineBtn.includes('class="gl-unlisted-chip">Unlisted<'), 'the live unlisted slot: Live and Unlisted');
            assert.ok(!other.includes('Unlisted'), 'a listed slot has no chip');
        }

        // ── 3. No AI title on an unlisted slot ───────────────────────────────────────────────────────────────────
        {
            const autoTitle = require('../server/streaming/auto-title');
            let asks = 0, during = null;
            const deps = { styles: [], now: { any: true, speech: 'x', picture: '', sounds: '', chat: '' }, wordFilter: null,
                llm: { complete: async () => { asks++; if (during) await during(); return { json: { title: 'A brand new title' } }; } } };
            const row = async (id) => db.get('SELECT id, user_id, managed_stream_id, title, started_at FROM streams WHERE id = ?', [id]);
            await autoTitle.saveSettings(saver, ann, { enabled: true });
            assert.strictEqual(await autoTitle.runFor(await row(screensaver), deps), 'unlisted');
            assert.strictEqual(asks, 0, 'the AI is not asked');
            // Made unlisted while the AI wrote: the title is not put on.
            const quiet2 = await slot(ann, 'quiet'), quietLive = await live(ann, quiet2, 'Own title');
            await autoTitle.saveSettings(quiet2, ann, { enabled: true });
            during = () => unlist(quiet2);
            assert.strictEqual(await autoTitle.runFor(await row(quietLive), deps), 'unlisted');
            assert.strictEqual(asks, 1);
            assert.strictEqual((await row(quietLive)).title, 'Own title', 'the title stays the streamer\'s');
            // Listed, it titles as before.
            during = null; await unlist(saver, false);
            assert.strictEqual(await autoTitle.runFor(await row(screensaver), deps), 'start');
            assert.strictEqual((await row(screensaver)).title, 'A brand new title');
            await unlist(saver);
            // The channel's public titles leave out an unlisted slot's.
            await autoTitle.record({ userId: ann, msId: quiet2, streamId: quietLive, title: 'Secret plans', source: 'streamer' });
            const told = (await get('/streams/channel/cornann/titles')).titles.map((t) => t.title);
            assert.ok(!told.includes('Secret plans') && !told.includes('A brand new title'), `the public titles: ${told}`);
            await unlist(saver, false);
            assert.ok((await get('/streams/channel/cornann/titles')).titles.some((t) => t.title === 'A brand new title'), 'listed again, its titles are back');
            await unlist(saver);

            // v2 (off by default; run here on its own store): no signal is kept, none is due, and nothing is written.
            const v2 = require('../server/streaming/auto-title-v2');
            const { createStore } = require('../server/streaming/auto-title-v2-store');
            const store = createStore({ db: db.getDb(), minMs: v2.MIN_MS, freshMs: v2.FRESH_MS });
            const v2slot = await slot(bob, 'v2slot'), v2live = await live(bob, v2slot, 'Old scene');
            let completes = 0, mid = null;
            const engine = v2.createEngine({ store, complete: async (q) => { completes++; if (mid) await mid(); return { title: `Back to ${q.evidence[0].label}`, evidence: 0 }; } });
            assert.ok(await store.saveSettings(v2slot, bob, { enabled: true, mode: 'auto' }, Date.now()));
            const signal = (id) => ({ streamId: v2live, kind: 'frame', sourceId: id, atMs: Date.now(), fingerprint: id, label: 'Forest trail', confidence: 'confirmed', category: 'scene' });
            await unlist(v2slot);
            assert.strictEqual(await engine.noteSignal(signal('one')), false, 'v2 keeps no signal of an unlisted slot');
            await unlist(v2slot, false);
            assert.strictEqual(await engine.noteSignal(signal('two')), true);
            await unlist(v2slot);
            assert.deepStrictEqual(await engine.tick(), [], 'a signal kept before it was unlisted is not due');
            assert.strictEqual(await store.nextDue(Date.now()), null, 'and wakes nothing');
            await unlist(v2slot, false);
            mid = () => unlist(v2slot);
            assert.deepStrictEqual(await engine.tick(), ['superseded'], 'made unlisted while the AI wrote: nothing is written');
            assert.strictEqual(completes, 1);
            assert.strictEqual((await row(v2live)).title, 'Old scene');
        }

        // ── 4. A name nobody can guess, and its copy button ─────────────────────────────────────────────────────
        {
            const bare = await slot(ann, null, 'Bare');
            const both = await Promise.all([1, 2].map(() => call('PUT', `/streams/managed/${bare}`, { as: ann, body: { unlisted: true, slug: null } })));
            assert.deepStrictEqual(both.map((r) => r.status), [200, 200]);
            const name = both[0].body.managed_stream.slug;
            assert.match(String(name), /^u[a-km-z2-9]{15}$/, 'a name nobody can guess');
            assert.strictEqual(both[1].body.managed_stream.slug, name, 'two saves at once keep one name');
            assert.strictEqual((await db.getManagedStreamById(bare)).slug, name);
            assert.deepStrictEqual(liveTitles(await get(`/streams/channel/cornann/live?slot=${name}`)), [], 'the name opens the slot (offline now)');
            // A later save from a page with an empty name box keeps it: clearing it would leave the number.
            assert.strictEqual((await call('PUT', `/streams/managed/${bare}`, { as: ann, body: { slug: null, title: 'Bare again' } })).body.managed_stream.slug, name);
            // A slot with a name of its own keeps it; one made unlisted before this change gets a name at its next save.
            assert.strictEqual((await call('PUT', `/streams/managed/${saver}`, { as: ann, body: { unlisted: true } })).body.managed_stream.slug, 'saver');
            const old = await slot(ann, null, 'Old'); await unlist(old);
            assert.match(String((await call('PUT', `/streams/managed/${old}`, { as: ann, body: { title: 'Old one' } })).body.managed_stream.slug), /^u[a-km-z2-9]{15}$/);
            // Listed, nothing is named for it.
            const open = await slot(ann, null, 'Open');
            assert.strictEqual((await call('PUT', `/streams/managed/${open}`, { as: ann, body: { title: 'Open one' } })).body.managed_stream.slug, null);
            const secretName = db.unlistedSlotName;
            assert.strictEqual(new Set(Array.from({ length: 200 }, secretName)).size, 200, 'never the same name twice');

            // The studio: under the switch the named link and its copy button, never the number.
            const els = {};
            const el = (id) => (els[id] = els[id] || { id, hidden: false, disabled: false, textContent: '' });
            const copied = [];
            const s = { document: { getElementById: el }, location: { origin: 'https://openvibe.live' }, currentUser: { username: 'cornann' },
                channelPath: (u, sl) => `/@${u}/${sl}`, _wsCopyText: (t) => copied.push(t), _wsState: {} };
            vm.createContext(s);
            vm.runInContext(['_glUnlistedLink', '_glSyncUnlisted', '_glCopyUnlistedLink'].map((n) => fnText(pub('broadcast-workspace.js'), n)).join('\n') + '\nthis.sync = _glSyncUnlisted; this.copy = _glCopyUnlistedLink;', s);
            s._wsState.selectedMs = { id: bare, unlisted: true, slug: null };   // switched on, the save not back yet
            s.sync(s._wsState.selectedMs); s.copy();
            assert.ok(!el('gl-unlisted-link').hidden && el('gl-unlisted-copy').disabled && !el('gl-unlisted-url').textContent.includes(String(bare)), 'no number link while the name is made');
            assert.deepStrictEqual(copied, []);
            s._wsState.selectedMs = both[0].body.managed_stream;
            s.sync(s._wsState.selectedMs); s.copy();
            assert.strictEqual(el('gl-unlisted-url').textContent, `https://openvibe.live/@cornann/${name}`);
            assert.ok(!el('gl-unlisted-copy').disabled && !el('gl-live-unlisted').hidden);
            assert.deepStrictEqual(copied, [`https://openvibe.live/@cornann/${name}`]);
            s.sync({ id: open, unlisted: false, slug: 'x' });
            assert.ok(el('gl-unlisted-link').hidden && el('gl-live-unlisted').hidden, 'listed: no link row, no chip');
        }
        quiet('unlisted-last-corners: the slot is found inside the site, the owner sees it marked, no AI titles, and a name nobody can guess');
        process.exit(0);
    } finally { server.close(); }
})().catch((err) => { console.error(err); process.exit(1); });

'use strict';
/**
 * The Rundown's takes and episodes say their views (the owner, 12-25: "add the views feature to everything else, like
 * pastes and posts"), in the one view store there is (openvibe-shared ov-views.js, OpenVibe.Media's counts):
 *
 *   read path   a take and an episode everyone may see are `counted`; one kept to a link, one whose recording is
 *               private, an adults-only one and one whose check failed are not (an error is never "public")
 *   the refs    a counted item is counted under the ref the read hands out with it (view_ref: live:take:<key>,
 *               live:episode:<key>), a random key kept in rundown_view_refs and never its number, the same on every
 *               page and after Live's secrets are rotated; Media answers any ref it is asked for, so a ref made up from
 *               an id must lead nowhere, and an item narrowed after it was public is handed out with no ref again, nor
 *               does a page showing it ask Media for its old one or send under it; a failed read of the refs counts nothing
 *   cards       every take and episode card carries its ref and the place for its number beside its time; one that
 *               is not counted carries neither
 *   the page    an episode's page says it is open (data-ov-view-open), not for a private one, nor for a browser that
 *               asked not to be tracked, which still sees the numbers
 *   in a page   the pinned openvibe-shared ov-views.js itself, on a real DOM (linkedom) with Media faked: a card mounted
 *               after it loaded gets its number (a folded take too; one Media does not know stays empty, never 0), a
 *               card on screen counts once, an episode page is opened once per navigation and stops when it is left,
 *               also for Home with the Rundown's section still in the page (app.js teardownRoute, the real one), also
 *               when the reader leaves while the episode is still loading (its late answer mounts nothing), and
 *               a browser that asked not to be tracked sends nothing and still gets the numbers
 *   still now   no card is drawn counting: seen, it is asked about again (POST /api/rundown/views/check, the real
 *               read) and only then counted. A page drawn while public and made private while it is open counts
 *               nothing more: not a folded take opened later, not a card scrolled to later, and its open page stops
 *               at the next check. A card off screen or hidden within its second, or whose answer came after it left,
 *               is taken back and asked again; a failed check counts nothing
 *
 *   node test/rundown-views.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const db = require('../server/db/database');

// linkedom is a declared dependency of openvibe-shared; resolved the way the home-page tests do.
function loadLinkedom() {
    try { return require('linkedom'); }
    catch { return require(require.resolve('linkedom', { paths: [path.dirname(require.resolve('openvibe-shared/package.json'))] })); }
}
const VIEWS_JS = fs.readFileSync(require.resolve('openvibe-shared/ov-views'), 'utf8');

/**
 * A page with the pinned ov-views.js running in it, as the navbar loads it: a real DOM, a clock the test moves (no
 * sleeps), Media's view store answering from `known` and keeping every event posted to it.
 */
function viewsPage(nav) {
    const { window, document } = loadLinkedom().parseHTML('<!doctype html><html><head></head><body><main id="app"></main></body></html>');
    let clock = 1e12, nextId = 1;
    const timers = new Map();
    const setT = (fn, ms) => { const id = nextId++; timers.set(id, { fn, at: clock + Math.max(0, Number(ms) || 0) }); return id; };
    const clearT = (id) => { timers.delete(id); };
    class FakeDate extends Date { static now() { return clock; } }
    const known = new Map(), posted = [], asked = [], watchers = [];
    const key = (r) => `${r.service}:${r.kind}:${r.id}`;
    async function fetch(url, opts = {}) {
        if (opts.method === 'POST') { posted.push(...JSON.parse(opts.body).events); return { ok: true, json: async () => ({ results: [] }) }; }
        const refs = JSON.parse(new URL(url).searchParams.get('refs'));
        asked.push({ refs: refs.map(key), auth: !!(opts.headers && opts.headers.Authorization), credentials: opts.credentials });
        const counts = {};
        for (const r of refs) if (known.has(key(r))) counts[key(r)] = { views: known.get(key(r)) };
        return { ok: true, json: async () => ({ counts }) };
    }
    // As the browser's: a new observe reports where the element stands now; a move reports to every observer of it.
    const where = new Map(), pending = new Set();
    const entry = (el) => ({ target: el, isIntersecting: (where.get(el) || 0) > 0, intersectionRatio: where.get(el) || 0 });
    class IO {
        constructor(cb) { this.cb = cb; this.els = new Set(); watchers.push(this); }
        observe(el) { this.els.add(el); setT(() => { if (this.els.has(el)) this.cb([entry(el)]); }, 0); }
        unobserve(el) { this.els.delete(el); } disconnect() { this.els.clear(); } takeRecords() { return []; }
    }
    const win = { document, navigator: nav, location: { hostname: 'openvibe.live' }, sessionStorage: { getItem: () => null, setItem() {} },
        fetch, IntersectionObserver: IO, MutationObserver: window.MutationObserver, addEventListener() {}, removeEventListener() {}, crypto: require('crypto').webcrypto };
    vm.runInNewContext(VIEWS_JS, { window: win, document, setTimeout: setT, clearTimeout: clearT, Date: FakeDate, console });
    assert.ok(win.OpenVibeViews, 'ov-views.js ran');
    /** Lets the page's own work run: mutation records and Media's answers, then every timer due within `ms`. */
    async function settle(ms = 3000) {
        const until = clock + ms;
        for (;;) {
            await new Promise((r) => setImmediate(r));
            while (pending.size) { await Promise.all([...pending]); await new Promise((r) => setImmediate(r)); }   // Live's answers
            let next = null;
            for (const [id, t] of timers) if (t.at <= until && (!next || t.at < next[1].at)) next = [id, t];
            if (!next) break;
            timers.delete(next[0]);
            clock = Math.max(clock, next[1].at);
            next[1].fn();
        }
        clock = until;
    }
    /** The element moves on screen (all of it, or `ratio` of it), as the browser's IntersectionObserver says it. */
    function onScreen(el, ratio = 1) { where.set(el, ratio); for (const io of watchers) if (io.els.has(el)) io.cb([entry(el)]); }
    function offScreen(el) { onScreen(el, 0); }
    /** A call to Live that settle() waits for. */
    const waitFor = (p) => { pending.add(p); p.then(() => pending.delete(p), () => pending.delete(p)); return p; };
    /** rundown.js on this page: its document, its observers and its clock. */
    function wire(v) {
        Object.assign(v, { document, IntersectionObserver: IO, MutationObserver: window.MutationObserver, setTimeout: setT, clearTimeout: clearT, Date: FakeDate });
        return v;
    }
    return { document, app: document.getElementById('app'), known, posted, asked, settle, onScreen, offScreen, waitFor, wire, now: () => clock };
}

const NAME = 'rdviews' + Date.now().toString(36);

async function seed() {
    const user = async (name) => {
        await db.createUser({ username: name, display_name: name, stream_key: name.padEnd(32, '0') });
        const id = Number((await db.get('SELECT id FROM users WHERE username = ?', [name])).id);
        await db.ensureChannel(id);
        return id;
    };
    const goose = await user(NAME);
    const linky = await user(NAME + 'l');
    await db.run("INSERT INTO rundown_prefs (user_id, default_audience) VALUES (?, 'link')", [linky]);
    const ids = {};
    let hour = 0;
    for (const [word, owner] of [['pub', goose], ['adult', goose], ['vodprivate', goose], ['link', linky]]) {
        hour += 1;
        const id = Number((await db.createStream({ user_id: owner, title: `The ${word} stream`, category: 'Science & Technology', protocol: 'rtmp' })).lastInsertRowid);
        await db.run(`UPDATE streams SET is_live = 0, started_at = datetime('now', '-${hour + 2} hours'), ended_at = datetime('now', '-${hour + 1} hours'), duration_seconds = 3600 WHERE id = ?`, [id]);
        await db.run(`INSERT INTO rundown_episodes (stream_id, user_id, title, logline, recap, chapters_json, vod_id, minutes, aired_at)
            VALUES (?, ?, ?, 'Fridges.', 'Fridges.', '[]', NULL, 60, datetime('now', '-${hour} hours'))`, [id, owner, `The ${word} episode`]);
        await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, score, quotes_json, mentions, said_at)
            VALUES (?, ?, NULL, 0, 20, ?, 'He read about fridges.', 5, '[]', '{}', datetime('now', '-${hour} hours'))`, [id, owner, `The ${word} bit`]);
        ids[word] = id;
    }
    await db.run('UPDATE streams SET is_nsfw = 1 WHERE id = ?', [ids.adult]);
    await db.run("INSERT INTO rundown_visibility (stream_id, vod_audience) VALUES (?, 'private')", [ids.vodprivate]);
    return { ids, goose, linky };
}

// app.js's own route teardown (every in-app move and Back runs it), with only what it reaches for.
function routeTeardown(win) {
    const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
    const at = app.indexOf('function teardownRoute(');
    assert.ok(at >= 0, 'app.js has its route teardown');
    const ctx = vm.createContext({ window: win, ovClearStrandedOverlays() {}, clearInterval() {}, uptimeInterval: 0, console });
    vm.runInContext(app.slice(at, app.indexOf('\n}\n', at) + 2) + '\nthis.teardownRoute = teardownRoute;', ctx);
    return ctx.teardownRoute;
}

// rundown.js as the page runs it, with only what app.js would give it.
function page() {
    const ctx = vm.createContext({
        navigator: {}, document: { addEventListener() {}, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
        location: { pathname: '/rundown', search: '' }, URL, URLSearchParams, console,
        videoHref: (kind, id) => `/${kind}/${id}`, handleLinkClick: () => false, ovViewsOptedOut: () => !!(ctx.navigator.globalPrivacyControl),
    });
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'rundown.js'), 'utf8'), ctx);
    return ctx;
}

(async () => {
    {
        // The refs' table comes in one expand migration, numbered after every other (openvibe-sdk refuses a shared number).
        const dir = path.join(__dirname, '..', 'migrations');
        const files = fs.readdirSync(dir).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
        const mine = files.filter((f) => /CREATE TABLE IF NOT EXISTS rundown_view_refs\b/.test(fs.readFileSync(path.join(dir, f), 'utf8')));
        assert.strictEqual(mine.length, 1, 'one migration makes rundown_view_refs');
        assert.deepStrictEqual(files.filter((f) => f.slice(0, 4) === mine[0].slice(0, 4)), mine, 'no other migration shares its number');
        assert.match(fs.readFileSync(path.join(dir, mine[0]), 'utf8'), /^-- phase: expand\n/, 'an expand migration');
    }
    await db.initDb();
    const read = require('../server/rundown/read');
    const browse = require('../server/rundown/browse');
    const { ids, goose, linky } = await seed();
    const pub = ids.pub;

    /** Live as a page in a test reaches it: the views check answered by the real read (settle() waits for it), the rest by `pages`. */
    const live = (b, pages, log = []) => (p, opts = {}) => {
        if (p === '/rundown/views/check') { log.push(opts.body.refs); return b.waitFor(read.stillCounted(opts.body.refs).then((set) => ({ counted: [...set] }))); }
        return pages(p, opts);
    };

    // ── the read path ──
    const owner = (userId) => ({ viewer: { userId, key: 'k' + userId } });
    const mineGoose = await read.streamer(NAME, owner(goose));
    const counted = (list) => Object.fromEntries(list.map((x) => [x.stream_id, x.counted]));
    assert.deepStrictEqual(counted(mineGoose.episodes), { [pub]: true, [ids.adult]: false, [ids.vodprivate]: false }, 'only the public episode is counted, even for its owner');
    const mineLink = await read.streamer(NAME + 'l', owner(linky));
    assert.deepStrictEqual(counted(mineLink.episodes), { [ids.link]: false }, 'an episode kept to its link is not counted');
    const found = await browse.browse({ streamer: NAME });
    assert.deepStrictEqual(counted(found.episodes), { [pub]: true, [ids.adult]: false }, 'the gathered pages count the public episode; an adults-only one is shown, not counted');
    assert.deepStrictEqual(counted(found.takes), { [pub]: true, [ids.adult]: false }, 'and their takes');
    const feed = await read.streamsFeed({});
    const issue = feed.streams.find((g) => g.stream_id === pub);
    assert.strictEqual(issue.episode.counted, true, 'the front page knows its episode is counted');
    const ep = await read.episode(pub);
    assert.strictEqual(ep.episode.counted, true);
    assert.ok(ep.segments.length && ep.segments.every((s) => s.counted === true), 'its takes on its page are counted');

    // ── the refs: a keyed hash, never the item's number ──
    const REF = /^live:(take|episode):[A-Za-z0-9_-]{24}$/;
    const tRef = ep.segments[0].view_ref, eRef = ep.episode.view_ref;
    assert.ok(REF.test(tRef) && tRef.startsWith('live:take:') && REF.test(eRef) && eRef.startsWith('live:episode:'), 'a counted take and episode come with their refs');
    // Made from the number is the number itself as the key; a random key may hold the number's digits by chance.
    const fromNumber = (ref, id) => ref.split(':')[2] === String(id);
    assert.ok(!fromNumber(`live:take:Ab${ep.segments[0].id}${'x'.repeat(22 - String(ep.segments[0].id).length)}`, ep.segments[0].id), 'a key that holds the digits by chance is not one made from the number');
    assert.ok(!fromNumber(tRef, ep.segments[0].id) && !fromNumber(eRef, pub), 'neither is made from the item\'s number, so none can be made up from an id');
    const kept = async (kind, id) => { const r = await db.get('SELECT ref_key FROM rundown_view_refs WHERE kind = ? AND item_id = ?', [kind, id]); return r ? `live:${kind}:${r.ref_key}` : null; };
    assert.strictEqual(await kept('take', ep.segments[0].id), tRef, 'the take\'s key is a random one kept for it');
    assert.strictEqual(await kept('episode', pub), eRef, 'and the episode\'s');
    assert.strictEqual(await kept('episode', ids.adult), null, 'an item never counted gets no key at all');
    assert.strictEqual(await read.viewRef('episode', pub), eRef, 'the ref is the item\'s own');
    assert.notStrictEqual(await read.viewRef('episode', ids.link), eRef, 'and every item has another');
    {
        const one = 987654000 + (Date.now() % 1000);
        const [x, y] = await Promise.all([read.viewRefsFor('take', [one]), read.viewRefsFor('take', [one])]);
        assert.ok(REF.test(x.get(one)) && x.get(one) === y.get(one), 'two reads at once make one ref for an item');
        await db.run('DELETE FROM rundown_view_refs WHERE kind = ? AND item_id = ?', ['take', one]);
    }
    assert.strictEqual(issue.episode.view_ref, eRef, 'the same on the front page');
    assert.strictEqual(found.episodes.find((x) => x.stream_id === pub).view_ref, eRef, 'and in the gathered pages');
    assert.strictEqual(found.takes.find((x) => x.stream_id === pub).view_ref, tRef, 'a take\'s too');
    assert.strictEqual(mineGoose.episodes.find((x) => x.stream_id === pub).view_ref, eRef, 'and on the streamer\'s page');
    for (const x of [...mineGoose.episodes, ...mineLink.episodes, ...found.episodes, ...found.takes]) {
        if (!x.counted) assert.strictEqual(x.view_ref, null, `an item not counted (${x.stream_id}) has no ref to hand out`);
    }
    // Made private after it was public: the read hands its refs out no more, so no page counts under them again.
    await db.run("INSERT INTO rundown_visibility (stream_id, vod_audience) VALUES (?, 'private')", [pub]);
    try {
        const narrowed = await read.episode(pub, owner(goose));
        assert.ok(narrowed.episode.view_ref === null && narrowed.segments.every((x) => x.view_ref === null && x.counted === false), 'an episode made private comes with no ref, nor do its takes');
        const gathered = await browse.browse({ streamer: NAME });
        assert.ok(!JSON.stringify(gathered).includes(eRef) && !JSON.stringify(gathered).includes(tRef), 'and no gathered page hands its refs out');
        assert.ok(!JSON.stringify(await read.streamer(NAME, owner(goose))).includes(eRef), 'nor its streamer\'s page');
    } finally { await db.run('DELETE FROM rundown_visibility WHERE stream_id = ?', [pub]); }
    assert.strictEqual((await read.episode(pub)).episode.view_ref, eRef, 'public again, it is counted under its own ref again');
    {
        // Asked again just before a card is counted (POST /api/rundown/views/check): the same rule as the read, now.
        const still = async (...refs) => [...await read.stillCounted(refs)].sort();
        assert.deepStrictEqual(await still(tRef, eRef), [eRef, tRef].sort(), 'a public take and episode are still counted');
        const tKey = tRef.split(':')[2];
        assert.deepStrictEqual(await still(`live:take:${ep.segments[0].id}`, `live:episode:${tKey}`, `live:take:${'A'.repeat(24)}`, 'media:clip:1', null, 7), [],
            'a ref made from a number, a take\'s key as an episode, a key Live never made and junk count nothing');
        await db.run("INSERT INTO rundown_visibility (stream_id, vod_audience) VALUES (?, 'private')", [pub]);
        try { assert.deepStrictEqual(await still(tRef, eRef), [], 'made private, neither is counted any more'); }
        finally { await db.run('DELETE FROM rundown_visibility WHERE stream_id = ?', [pub]); }
        await db.run("UPDATE rundown_segments SET status = 'hidden' WHERE id = ?", [ep.segments[0].id]);
        try { assert.deepStrictEqual(await still(tRef, eRef), [eRef], 'a take staff took down is not; its episode still is'); }
        finally { await db.run("UPDATE rundown_segments SET status = 'live' WHERE id = ?", [ep.segments[0].id]); }
        await db.run('INSERT INTO arena_opt_outs (user_id) VALUES (?)', [goose]);
        try { assert.deepStrictEqual(await still(tRef, eRef), [], 'nor anything of a streamer who keeps themself out'); }
        finally { await db.run('DELETE FROM arena_opt_outs WHERE user_id = ?', [goose]); }
        const all3 = db.all;
        for (const what of [/rundown_view_refs/, /rundown_segments s/, /agent_streams av/]) {
            db.all = async (sql, ...rest) => { if (what.test(sql)) throw new Error('down'); return all3.call(db, sql, ...rest); };
            try { assert.deepStrictEqual(await still(tRef, eRef), [], `a failed read (${what.source}) counts nothing`); } finally { db.all = all3; }
        }
        // The route, as a page asks it: signed out, and answered no-store.
        const express = require('express'), http = require('http');
        const app = express();
        app.use(express.json());
        app.use('/api/rundown', require('../server/rundown/routes'));
        const server = await new Promise((ok) => { const x = http.createServer(app).listen(0, '127.0.0.1', () => ok(x)); });
        try {
            const ask = (body) => fetch(`http://127.0.0.1:${server.address().port}/api/rundown/views/check`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
            const r = await ask({ refs: [tRef, `live:take:${ep.segments[0].id}`] });
            assert.strictEqual(r.status, 200);
            assert.strictEqual(r.headers.get('cache-control'), 'no-store', 'the answer is never kept');
            assert.deepStrictEqual(await r.json(), { counted: [tRef] }, 'the route answers what is still counted');
            assert.deepStrictEqual(await (await ask({ refs: 'nope' })).json(), { counted: [] }, 'and nothing for a body that is not a list');
        } finally { await new Promise((ok) => server.close(ok)); }
    }
    {
        // Live's secrets rotated (another JWT_SECRET, a production server): every ref stays, so Media's totals do too.
        const cfg = require('../server/config');
        const was = { env: process.env.NODE_ENV, jwt: process.env.JWT_SECRET, secret: cfg.jwt.secret };
        try {
            process.env.NODE_ENV = 'production';
            process.env.JWT_SECRET = cfg.jwt.secret = 'a-rotated-secret-for-this-test-' + 'r'.repeat(32);
            assert.strictEqual(await read.viewRef('episode', pub), eRef, 'rotating Live\'s secret leaves the episode\'s ref');
            const again = await read.episode(pub);
            assert.ok(again.episode.counted === true && again.episode.view_ref === eRef && again.segments[0].view_ref === tRef, 'and the read hands out the same refs, so its count goes on, never starting over');
            delete process.env.JWT_SECRET;
            assert.strictEqual((await browse.browse({ streamer: NAME })).takes.find((x) => x.stream_id === pub).view_ref, tRef, 'with no secret set at all, too');
        } finally {
            if (was.env === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = was.env;
            if (was.jwt === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = was.jwt;
            cfg.jwt.secret = was.secret;
        }
    }
    {
        // The refs could not be read or kept: nothing is counted, never a ref made some other way.
        const run = db.run, all2 = db.all;
        db.run = async (sql, ...rest) => { if (/rundown_view_refs/.test(sql)) throw new Error('down'); return run.call(db, sql, ...rest); };
        try { assert.strictEqual(await read.viewRef('take', 987653999), null, 'a key that could not be kept is no ref'); } finally { db.run = run; }
        db.all = async (sql, ...rest) => { if (/rundown_view_refs/.test(sql)) throw new Error('down'); return all2.call(db, sql, ...rest); };
        try {
            const blind = await read.episode(pub);
            assert.ok(blind.episode.counted === false && blind.episode.view_ref === null && blind.segments.every((x) => !x.counted && x.view_ref === null), 'refs that could not be read count nothing');
        } finally { db.all = all2; }
    }
    const priv = await read.episode(ids.vodprivate, owner(goose));
    assert.ok(priv && priv.episode.counted === false && priv.segments.every((s) => s.counted === false), 'a private recording\'s episode and takes are not counted, even on its owner\'s own page');
    assert.ok(priv.episode.view_ref === null && priv.segments.every((s) => s.view_ref === null), 'and come with no ref');
    const all = db.all;
    db.all = async (sql, ...rest) => { if (/agent_streams av/.test(sql)) throw new Error('down'); return all.call(db, sql, ...rest); };
    try {
        const failed = await read.episode(pub);
        assert.ok(failed.episode.counted === false && failed.segments.every((s) => s.counted === false), 'a check that failed counts nothing');
        assert.ok(failed.episode.view_ref === null && failed.segments.every((s) => s.view_ref === null), 'and hands out no ref');
    } finally { db.all = all; }
    // The page's own check (its share row read again) failed: Only me for its owner, so nothing on it is counted.
    const get = db.get;
    db.get = async (sql, ...rest) => { if (/kind = 'rundown-episode' AND resource_id = \?\) AS audience/.test(sql)) throw new Error('down'); return get.call(db, sql, ...rest); };
    try {
        const unsure = await read.episode(pub, owner(goose));
        assert.ok(unsure && unsure.episode.counted === false && unsure.segments.every((s) => s.counted === false), 'the page\'s own failed check counts nothing on it');
        assert.ok(unsure.episode.view_ref === null && unsure.segments.every((s) => s.view_ref === null), 'nor hands out its refs');
    } finally { db.get = get; }

    // ── the cards ──
    const ui = page();
    const take = ep.segments[0], episode = ep.episode;
    const off = { ...take, counted: false }, offEp = { ...episode, counted: false };
    const takeRef = take.view_ref, epRef = episode.view_ref;
    const idOf = (ref) => ref.split(':')[2];
    const viewish = /data-(?:ov|rd)-view/;
    assert.ok(!viewish.test(ui._rdTake({ ...take, view_ref: `live:take:${take.id}` })), 'a card never counts under a ref made from a number');
    assert.ok(!viewish.test(ui._rdTake({ ...take, view_ref: epRef })), 'nor under another kind\'s ref');
    assert.ok(!viewish.test(ui._rdTake({ ...take, counted: true, view_ref: null })), 'nor without one');
    const cards = [
        ['a take', ui._rdTake(take), ui._rdTake(off), takeRef],
        ['the top take', ui._rdLead(take), ui._rdLead(off), takeRef],
        ['a take in a stream', ui._rdBrief(take), ui._rdBrief(off), takeRef],
        ['a found take', ui._rdTakeResult(take), ui._rdTakeResult(off), takeRef],
        ['an episode', ui._rdEpisodeCard(episode), ui._rdEpisodeCard(offEp), epRef],
        ['a found episode', ui._rdEpisodeResult(episode), ui._rdEpisodeResult(offEp), epRef],
        ['a stream on the front page', ui._rdIssue({ ...issue, takes: [] }), ui._rdIssue({ ...issue, takes: [], episode: { ...issue.episode, counted: false } }), epRef],
    ];
    for (const [what, on, notOn, ref] of cards) {
        assert.ok(on.includes(` data-rd-view="${ref}"`), `${what} carries its ref, to be counted under once it is seen and still public`);
        assert.ok(!on.includes(' data-ov-view="'), `${what} is not drawn counting: only a check made when it is seen arms it`);
        assert.ok(on.includes(`<span class="rd-seen" data-ov-view-count="${ref}"></span>`), `${what} has the place for its number`);
        assert.ok(!viewish.test(notOn), `${what} that is not counted carries neither`);
    }
    for (const [what, on] of cards.filter(([w]) => !/in a stream/.test(w))) {
        assert.match(on, /<span class="rd-when"><time [^>]*>[^<]*<\/time>(?:[^<]*)<span class="rd-seen"/, `${what}: the number stands with its time`);
    }

    // ── the page ──
    const root = { innerHTML: '' };
    ui.api = async () => ep;
    await ui._rdEpisode(root, String(pub));
    assert.ok(root.innerHTML.startsWith(`<article class="rd-page rd-ep-page" data-ov-view-open="${epRef}">`), 'the episode page says it is open');
    assert.ok(root.innerHTML.includes(`data-ov-view-count="${epRef}"`), 'and says its number by its author and date');
    ui.api = async () => priv;
    await ui._rdEpisode(root, String(ids.vodprivate));
    const others = new Set((priv.more || []).map((x) => x.view_ref).filter(Boolean));
    const onPage = root.innerHTML.match(/live:(?:take|episode):[A-Za-z0-9_-]+/g) || [];
    assert.ok(!/data-ov-view-open/.test(root.innerHTML) && onPage.every((r) => others.has(r)), 'a private episode\'s page is not opened, nor it or its takes counted');
    assert.ok(root.innerHTML.includes(` data-rd-view="${epRef}"`), 'its owner\'s public episode under it still is');
    ui.navigator.globalPrivacyControl = true;
    ui.api = async () => ep;
    await ui._rdEpisode(root, String(pub));
    assert.ok(!/data-(?:ov|rd)-view(?:-open)?="/.test(root.innerHTML) && root.innerHTML.includes(`data-ov-view-count="${epRef}"`), 'a browser that asked not to be tracked sends nothing and still sees the numbers');
    assert.ok(!/ data-(?:ov|rd)-view="/.test(ui._rdTake(take)), 'nor are its cards counted');

    // A folded take in a found episode carries its ref and the place for its number too; one not counted neither.
    const fresh = page();
    const found1 = fresh._rdEpisodeResult({ ...episode, takes: [take], takes_total: 1 });
    const mini = found1.slice(found1.indexOf('<div class="rd-mini"'));
    assert.ok(mini.startsWith(`<div class="rd-mini" data-rd-view="${takeRef}">`) && mini.includes(`<span class="rd-seen" data-ov-view-count="${takeRef}"></span>`), 'a folded take is counted and says its number');
    assert.ok(!/live:take:/.test(fresh._rdEpisodeResult({ ...offEp, takes: [off], takes_total: 1 })), 'a folded take that is not counted carries neither');

    // ── in a page: the pinned ov-views.js draws the numbers and sends the opens ──
    const shown = (scope, sel) => { const el = scope.querySelector(sel); assert.ok(el, `${sel} is there`); const n = el.querySelector('.ov-view-num'); return n ? n.textContent : ''; };
    const unknown = { ...take, id: 987654321, view_ref: await read.viewRef('take', 987654321) };
    {
        const nav = {};
        const b = viewsPage(nav);
        const v = b.wire(page());
        v.navigator = nav;
        b.known.set(takeRef, 7);
        b.known.set(epRef, 1234);
        // Mounted after ov-views.js loaded, as the Rundown draws itself (loadRundownPage watches its root).
        const checked = [];
        v.api = live(b, async () => ep, checked);
        v._rdViewsOn(b.app);
        b.app.innerHTML = v._rdTake(take) + v._rdTake(unknown) + v._rdTake(off) + v._rdEpisodeResult({ ...episode, takes: [take], takes_total: 1 });
        await b.settle();
        assert.strictEqual(shown(b.app, `#rd-take-${take.id} .rd-seen`), '7', 'a take card mounted on the page gets its number');
        assert.strictEqual(shown(b.app, '.rd-mini .rd-seen'), '7', 'a folded take gets its number');
        assert.strictEqual(shown(b.app, `#rd-episode-${pub} .rd-card-top .rd-seen`), '1.2k', 'a found episode gets its number');
        assert.strictEqual(shown(b.app, `#rd-take-${unknown.id} .rd-seen`), '', 'a number Media does not know is left out, never shown as 0');
        assert.strictEqual(b.asked.length, 1, 'the numbers are asked for in one call');
        assert.deepStrictEqual([...new Set(b.asked[0].refs)].sort(), [epRef, unknown.view_ref, takeRef].sort(), 'only counted items are asked for');
        assert.ok(b.asked.every((a) => !a.auth && a.credentials === 'omit'), 'asked for without credentials');
        // A card drawn later (the next page of a list) gets its number too.
        const later = b.document.createElement('div');
        later.innerHTML = v._rdBrief(take);
        b.app.appendChild(later);
        await b.settle();
        assert.strictEqual(shown(later, '.rd-seen'), '7', 'a take drawn later in a stream gets its number');
        // On screen for a second: counted once.
        const card = b.app.querySelector(`#rd-take-${take.id}`);
        b.onScreen(card);
        await b.settle();
        b.onScreen(card);
        await b.settle();
        const impressions = b.posted.filter((x) => x.how === 'impression' && x.ref.kind === 'take' && x.ref.id === idOf(takeRef));
        assert.strictEqual(impressions.length, 1, 'a take card on screen is counted once');
        assert.ok(checked.flat().includes(takeRef), 'after the server was asked, when it was seen, whether it is still counted');
        assert.ok(!card.hasAttribute('data-ov-view') && !card.hasAttribute('data-rd-view'), 'its one impression sent, the card counts no further');
        assert.ok(!b.posted.some((x) => x.ref.id === idOf(unknown.view_ref) && x.how !== 'impression') && !b.posted.some((x) => x.how === 'open'), 'no card opens anything');
        assert.ok(b.posted.every((x) => x.ref.id !== String(take.id) && x.ref.id !== String(pub)), 'nothing is sent under an item\'s number');

        // ── the episode page, navigation by navigation ──
        // The shell as index.html has it: each page a section, the Rundown's drawn into #rundown-root.
        b.app.innerHTML = '<section id="page-rundown" class="page active"><div id="rundown-root"></div></section><section id="page-home" class="page"></section>';
        const rdSection = b.document.getElementById('page-rundown'), homeSection = b.document.getElementById('page-home');
        const rdRoot = b.document.getElementById('rundown-root');
        await b.settle();
        b.posted.length = 0;
        const starts = () => b.posted.filter((x) => x.how === 'open' && x.seconds === 0 && x.ref.kind === 'episode' && x.ref.id === idOf(epRef)).length;
        v.api = live(b, async () => ep);
        await v._rdEpisode(rdRoot, String(pub));
        await b.settle(2100);   // past the 2 s batch, so what was sent is posted
        assert.strictEqual(starts(), 1, 'opening the episode page sends one open');
        assert.strictEqual(shown(b.app, '.rd-by .rd-seen'), '1.2k', 'and its number by its author and date');
        assert.strictEqual(shown(b.app, `#rd-take-${take.id} .rd-seen`), '7', 'and its takes\' numbers');
        await v._rdEpisode(rdRoot, String(pub));   // drawn again in place (a reaction, a reload of the same page)
        await b.settle(2100);
        assert.strictEqual(starts(), 1, 'the same page drawn again is no second open');
        v.api = live(b, async () => priv);
        await v._rdEpisode(rdRoot, String(ids.vodprivate));   // the next page, without a load
        await b.settle(10000);
        const left = b.posted.filter((x) => x.how === 'open' && x.ref.id === idOf(epRef) && x.seconds > 0);
        assert.deepStrictEqual(left.map((x) => x.seconds), [4], 'leaving the page stops its clock at the swap: 4 s seen, no 5 s mark after');
        assert.ok(!b.posted.some((x) => x.how === 'open' && x.ref.id !== idOf(epRef)), 'a private episode\'s page is not opened');
        v.api = live(b, async () => ep);
        await v._rdEpisode(rdRoot, String(pub));
        await b.settle(2100);
        assert.strictEqual(starts(), 2, 'coming back is the next open: one per navigation');

        // To Home and back, as the app moves: its route teardown runs and the Rundown's section is only hidden, the
        // episode page still in it. The episode's clock stops at the move, two minutes on Home add nothing to it, and
        // coming back is exactly one new open.
        const teardownRoute = routeTeardown({ stopRundownPage: () => v.stopRundownPage() });
        b.posted.length = 0;
        teardownRoute('/');
        rdSection.classList.remove('active');
        homeSection.classList.add('active');
        homeSection.innerHTML = '<h1>Home</h1>';
        await b.settle(120000);
        assert.ok(rdRoot.querySelector('.rd-page') && rdSection.isConnected !== false, 'the episode page is still in the document, only hidden');
        const away = b.posted.filter((x) => x.how === 'open' && x.ref.id === idOf(epRef));
        assert.deepStrictEqual(away.map((x) => x.seconds), [2], 'leaving for Home stops the episode\'s clock at the move (2 s seen); no 5 s or 60 s mark comes from Home');
        assert.ok(!b.posted.some((x) => x.ref.id !== idOf(epRef)), 'nothing else is counted while on Home');
        b.posted.length = 0;
        teardownRoute(`/rundown/e/${pub}`);
        homeSection.classList.remove('active');
        rdSection.classList.add('active');
        await v._rdEpisode(rdRoot, String(pub));
        await b.settle(2100);
        assert.strictEqual(starts(), 1, 'coming back from Home is exactly one new open');
        assert.strictEqual(b.posted.filter((x) => x.how === 'open').length, 1, 'and nothing else');
        await v._rdEpisode(rdRoot, String(pub));   // a reaction draws it again in place: still that one open
        await b.settle(2100);
        assert.strictEqual(starts(), 1, 'a redraw after coming back is no second open');

        // Left while the episode was still loading: its answer comes on Home and mounts nothing, and no time on Home is
        // the episode's. As the router does it: teardownRoute, then loadRundownPage.
        const later2 = () => { let done; const p = new Promise((r) => { done = r; }); return { p, done }; };
        teardownRoute('/rundown');
        rdRoot.innerHTML = '<p>The list</p>';
        await b.settle(2100);
        b.posted.length = 0;
        let wait = later2();
        v.api = live(b, () => wait.p.then(() => ep));
        teardownRoute(`/rundown/e/${pub}`);
        const loading = v.loadRundownPage(['rundown', 'e', String(pub)]);
        teardownRoute('/');
        rdSection.classList.remove('active');
        homeSection.classList.add('active');
        wait.done();
        await loading;
        await b.settle(120000);
        assert.ok(!rdRoot.querySelector('[data-ov-view-open]'), 'an episode left while it loaded mounts no open marker when its answer comes');
        assert.deepStrictEqual(b.posted.filter((x) => x.how === 'open'), [], 'and nothing is opened or timed on Home');
        // Left and back while the first answer is still out, and the first comes last: the page drawn on coming back
        // stands, with its one open.
        const first = later2(), second = later2();
        const answers = [first, second];
        v.api = live(b, () => answers.shift().p.then(() => ep));
        teardownRoute(`/rundown/e/${pub}`);
        homeSection.classList.remove('active');
        rdSection.classList.add('active');
        const one = v.loadRundownPage(['rundown', 'e', String(pub)]);
        teardownRoute('/');
        teardownRoute(`/rundown/e/${pub}`);
        const two = v.loadRundownPage(['rundown', 'e', String(pub)]);
        second.done();
        await two;
        await b.settle(2100);
        first.done();
        await one;
        await b.settle(2100);
        assert.ok(rdRoot.querySelector(`[data-ov-view-open="${epRef}"]`), 'the late first answer does not draw over the page drawn on coming back');
        assert.strictEqual(starts(), 1, 'which is exactly one open');
    }
    {
        // A browser that asked not to be tracked: nothing is sent, the numbers are still drawn.
        const nav = { globalPrivacyControl: true };
        const b = viewsPage(nav);
        const v = b.wire(page());
        v.navigator = nav;
        b.known.set(takeRef, 7);
        b.known.set(epRef, 1234);
        v.api = live(b, async () => ep);
        await v._rdEpisode(b.app, String(pub));
        const more = b.document.createElement('div');
        more.innerHTML = v._rdTake(take) + v._rdEpisodeResult({ ...episode, takes: [take], takes_total: 1 });
        b.app.appendChild(more);
        await b.settle();
        for (const el of b.app.querySelectorAll('article, .rd-mini')) b.onScreen(el);
        await b.settle(70000);
        assert.deepStrictEqual(b.posted, [], 'an opted-out browser sends no open and no impression');
        assert.strictEqual(shown(b.app, '.rd-by .rd-seen'), '1.2k', 'and still sees the episode\'s number');
        assert.strictEqual(shown(more, `#rd-take-${take.id} .rd-seen`), '7', 'and a take\'s');
        assert.strictEqual(shown(more, '.rd-mini .rd-seen'), '7', 'and a folded take\'s');
        assert.ok(b.asked.length && b.asked.every((a) => !a.auth), 'asking for numbers carries no sign-in');
    }

    {
        // Made private after it was public: what Live puts in a page never names its old refs, so no page asks Media for
        // the total kept under them or adds to it, signed in or not. (What Media answers for a ref a reader kept from
        // before is the total of while it was public; Media's views API asks no service, so that is Media's to close.)
        await db.run("INSERT INTO rundown_visibility (stream_id, vod_audience) VALUES (?, 'private')", [pub]);
        try {
            const b = viewsPage({});
            const v = b.wire(page());
            v.navigator = {};
            b.known.set(takeRef, 7);
            b.known.set(epRef, 1234);
            const mineNow = await read.episode(pub, owner(goose));
            v.api = live(b, async () => mineNow);
            const host = b.document.createElement('div');
            b.app.appendChild(host);
            await v._rdEpisode(host, String(pub));
            const gathered = await browse.browse({ streamer: NAME });
            const list = b.document.createElement('div');
            list.innerHTML = gathered.takes.map((x) => v._rdTakeResult(x)).join('') + gathered.episodes.map((x) => v._rdEpisodeResult(x)).join('');
            b.app.appendChild(list);
            await b.settle();
            for (const el of b.app.querySelectorAll('article, .rd-mini')) b.onScreen(el);
            await b.settle(70000);
            const named = [...b.asked.flatMap((a) => a.refs), ...b.posted.map((x) => `${x.ref.service}:${x.ref.kind}:${x.ref.id}`)];
            assert.ok(!named.includes(epRef) && !named.includes(takeRef), 'a page showing an episode made private never asks Media for its old refs nor sends under them');
            assert.ok(!b.app.innerHTML.includes(idOf(epRef)) && !b.app.innerHTML.includes(idOf(takeRef)), 'nor carries them');
        } finally { await db.run('DELETE FROM rundown_visibility WHERE stream_id = ?', [pub]); }
    }

    {
        // Drawn while public, made private while the reader still has it open (the review of b859de3b). A folded take
        // opened later and a card scrolled to later are first seen after the change; the episode's own page stays open.
        // None of them adds to what Media keeps under the old refs.
        const b = viewsPage({});
        const v = b.wire(page());
        v.navigator = {};
        b.known.set(takeRef, 7);
        b.known.set(epRef, 1234);
        const checked = [];
        const sent = (ref, how = 'impression') => b.posted.filter((x) => x.how === how && `${x.ref.service}:${x.ref.kind}:${x.ref.id}` === ref).length;
        const before = await browse.browse({ streamer: NAME });
        const fEp = before.episodes.find((x) => x.stream_id === pub), fTake = before.takes.find((x) => x.stream_id === pub);
        assert.ok(fEp.view_ref === epRef && fTake.view_ref === takeRef, 'the results are read while it is public, with its refs');
        const filler = { ...fTake, counted: false, view_ref: null };
        v.api = live(b, async (p) => { if (p.startsWith('/rundown/e/')) return ep; throw new Error(`no ${p} here`); }, checked);
        const pageHost = b.document.createElement('div'), results = b.document.createElement('div');
        b.app.appendChild(pageHost);
        b.app.appendChild(results);
        v._rdViewsOn(b.app);
        await v._rdEpisode(pageHost, String(pub));
        results.innerHTML = v._rdEpisodeResult({ ...fEp, takes: [filler, fTake], folded: 1, takes_total: 2 }) + v._rdTakeResult(fTake);
        await b.settle(2100);
        assert.strictEqual(sent(epRef, 'open'), 1, 'its page, drawn while public, is open');
        const epCard = results.querySelector(`#rd-episode-${pub}`), takeCard = results.querySelector(`#rd-take-${fTake.id}`);
        const folded = results.querySelector('.rd-fold-more .rd-mini'), pageTake = pageHost.querySelector(`#rd-take-${take.id}`);
        assert.ok(folded.getAttribute('data-rd-view') === takeRef && !folded.hasAttribute('data-ov-view'), 'a folded take waits with its ref, not counting');
        b.onScreen(epCard);
        await b.settle();
        assert.strictEqual(sent(epRef), 1, 'while it is public, a card seen is counted');

        await db.run("INSERT INTO rundown_visibility (stream_id, vod_audience) VALUES (?, 'private')", [pub]);
        try {
            b.posted.length = 0;
            checked.length = 0;
            v._rdFold(results.querySelector('[data-rd-fold]'));
            assert.ok(!folded.closest('[hidden]'), '"More takes" is opened');
            b.onScreen(folded);
            b.onScreen(takeCard);
            b.onScreen(pageTake);
            await b.settle(70000);
            assert.ok(checked.flat().includes(takeRef), 'seen after the change, the takes were asked about first');
            assert.strictEqual(sent(takeRef), 0, 'and none is counted: not the folded take, the card scrolled to, nor the take on the open page');
            assert.ok(!b.app.querySelector('[data-ov-view]') && ![folded, takeCard, pageTake].some((el) => el.hasAttribute('data-rd-view')), 'they count no more on this page');
            assert.strictEqual(shown(results, '.rd-fold-more .rd-seen'), '7', 'and still say the number they had');
            const opens = b.posted.filter((x) => x.how === 'open').map((x) => x.seconds);
            assert.ok(!pageHost.querySelector('[data-ov-view-open]'), 'the open page, asked again, is no longer open');
            assert.ok(opens.length && opens.every((n) => n <= 21), `it stops by the next check (20 s): no 60 s mark, nothing later (${opens})`);
            assert.ok(b.posted.every((x) => x.how === 'open'), 'and nothing else is sent');
        } finally { await db.run('DELETE FROM rundown_visibility WHERE stream_id = ?', [pub]); }
    }
    {
        // The second ov-views.js needs: a card that leaves the screen, or a tab hidden, before it is over was not counted.
        // It is taken back and asked about again the next time; once counted, it counts no more.
        const b = viewsPage({});
        const v = b.wire(page());
        v.navigator = {};
        const checked = [];
        v.api = live(b, async () => ep, checked);
        v._rdViewsOn(b.app);
        b.app.innerHTML = v._rdTake(take);
        await b.settle();
        const card = b.app.querySelector(`#rd-take-${take.id}`);
        const impressions = () => b.posted.filter((x) => x.how === 'impression').length;
        b.onScreen(card);
        await b.settle(500);
        assert.strictEqual(card.getAttribute('data-ov-view'), takeRef, 'seen and still public, it is armed');
        b.offScreen(card);
        assert.ok(!card.hasAttribute('data-ov-view') && card.getAttribute('data-rd-view') === takeRef, 'off screen within the second, it is taken back');
        await b.settle(5000);
        assert.strictEqual(impressions(), 0, 'and not counted');
        checked.length = 0;
        b.onScreen(card);
        await b.settle(300);
        assert.ok(checked.flat().includes(takeRef), 'seen again, it is asked about again');
        Object.defineProperty(b.document, 'hidden', { value: true, configurable: true });
        v._rdTabChanged();
        assert.ok(!card.hasAttribute('data-ov-view'), 'the tab hidden within the second: taken back');
        await b.settle(5000);
        assert.strictEqual(impressions(), 0, 'nothing counted while hidden');
        Object.defineProperty(b.document, 'hidden', { value: false, configurable: true });
        checked.length = 0;
        v._rdTabChanged();
        await b.settle(5000);
        assert.ok(checked.flat().includes(takeRef) && impressions() === 1, 'the tab back, it is asked about again and counted once');
        b.offScreen(card);
        b.onScreen(card);
        await b.settle(5000);
        assert.strictEqual(impressions(), 1, 'and never again on this page');
        // Off screen again while the check was out: its answer arms nothing, and it is asked again when seen again.
        b.app.innerHTML = v._rdTake(take);
        await b.settle();
        const card3 = b.app.querySelector(`#rd-take-${take.id}`);
        let letGo;
        const held = new Promise((r) => { letGo = r; });
        v.api = live(b, async () => ep);
        const realApi = v.api;
        v.api = (p, o) => (p === '/rundown/views/check' ? held.then(() => realApi(p, o)) : realApi(p, o));
        b.onScreen(card3);
        await b.settle(100);
        b.offScreen(card3);
        letGo();
        await b.settle(5000);
        assert.ok(!card3.hasAttribute('data-ov-view') && card3.getAttribute('data-rd-view') === takeRef && impressions() === 1, 'an answer that comes after the card left arms nothing');
        // The check could not be made: nothing counts, and the card waits to be asked again.
        b.app.innerHTML = v._rdTake(take);
        v.api = (p, o) => (p === '/rundown/views/check' ? Promise.reject(new Error('down')) : live(b, async () => ep)(p, o));
        await b.settle();
        const card2 = b.app.querySelector(`#rd-take-${take.id}`);
        b.onScreen(card2);
        await b.settle(5000);
        assert.ok(impressions() === 1 && !card2.hasAttribute('data-ov-view') && card2.getAttribute('data-rd-view') === takeRef, 'a failed check counts nothing');
    }

    console.log('rundown-views: public takes and episodes carry their refs and numbers; private, link, adults-only and unchecked ones neither');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });

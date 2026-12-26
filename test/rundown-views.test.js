'use strict';
/**
 * The Rundown's takes and episodes say their views (the owner, 12-25: "add the views feature to everything else, like
 * pastes and posts"), in the one view store there is (openvibe-shared ov-views.js, OpenVibe.Media's counts):
 *
 *   read path   a take and an episode everyone may see are `counted`; one kept to a link, one whose recording is
 *               private, an adults-only one and one whose check failed are not (an error is never "public")
 *   cards       every take and episode card carries its ref (live:take:<id>, live:episode:<stream id>) and the place
 *               for its number beside its time; one that is not counted carries neither
 *   the page    an episode's page says it is open (data-ov-view-open), not for a private one, nor for a browser that
 *               asked not to be tracked, which still sees the numbers
 *   in a page   the pinned openvibe-shared ov-views.js itself, on a real DOM (linkedom) with Media faked: a card mounted
 *               after it loaded gets its number (a folded take too; one Media does not know stays empty, never 0), a
 *               card on screen counts once, an episode page is opened once per navigation and stops when it is left,
 *               and a browser that asked not to be tracked sends nothing and still gets the numbers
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
    class IO { constructor(cb) { this.cb = cb; this.els = new Set(); watchers.push(this); } observe(el) { this.els.add(el); } unobserve(el) { this.els.delete(el); } disconnect() { this.els.clear(); } takeRecords() { return []; } }
    const win = { document, navigator: nav, location: { hostname: 'openvibe.live' }, sessionStorage: { getItem: () => null, setItem() {} },
        fetch, IntersectionObserver: IO, MutationObserver: window.MutationObserver, addEventListener() {}, removeEventListener() {}, crypto: require('crypto').webcrypto };
    vm.runInNewContext(VIEWS_JS, { window: win, document, setTimeout: setT, clearTimeout: clearT, Date: FakeDate, console });
    assert.ok(win.OpenVibeViews, 'ov-views.js ran');
    /** Lets the page's own work run: mutation records and Media's answers, then every timer due within `ms`. */
    async function settle(ms = 3000) {
        const until = clock + ms;
        for (;;) {
            await new Promise((r) => setImmediate(r));
            let next = null;
            for (const [id, t] of timers) if (t.at <= until && (!next || t.at < next[1].at)) next = [id, t];
            if (!next) break;
            timers.delete(next[0]);
            clock = Math.max(clock, next[1].at);
            next[1].fn();
        }
        clock = until;
    }
    /** At least half the element on screen, as the browser's IntersectionObserver says it. */
    function onScreen(el) { for (const io of watchers) if (io.els.has(el)) io.cb([{ target: el, isIntersecting: true, intersectionRatio: 1 }]); }
    return { document, app: document.getElementById('app'), known, posted, asked, settle, onScreen };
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
    await db.initDb();
    const read = require('../server/rundown/read');
    const browse = require('../server/rundown/browse');
    const { ids, goose, linky } = await seed();
    const pub = ids.pub;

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
    const priv = await read.episode(ids.vodprivate, owner(goose));
    assert.ok(priv && priv.episode.counted === false && priv.segments.every((s) => s.counted === false), 'a private recording\'s episode and takes are not counted, even on its owner\'s own page');
    const all = db.all;
    db.all = async (sql, ...rest) => { if (/agent_streams av/.test(sql)) throw new Error('down'); return all.call(db, sql, ...rest); };
    try {
        const failed = await read.episode(pub);
        assert.ok(failed.episode.counted === false && failed.segments.every((s) => s.counted === false), 'a check that failed counts nothing');
    } finally { db.all = all; }
    // The page's own check (its share row read again) failed: Only me for its owner, so nothing on it is counted.
    const get = db.get;
    db.get = async (sql, ...rest) => { if (/kind = 'rundown-episode' AND resource_id = \?\) AS audience/.test(sql)) throw new Error('down'); return get.call(db, sql, ...rest); };
    try {
        const unsure = await read.episode(pub, owner(goose));
        assert.ok(unsure && unsure.episode.counted === false && unsure.segments.every((s) => s.counted === false), 'the page\'s own failed check counts nothing on it');
    } finally { db.get = get; }

    // ── the cards ──
    const ui = page();
    const take = ep.segments[0], episode = ep.episode;
    const off = { ...take, counted: false }, offEp = { ...episode, counted: false };
    const takeRef = `live:take:${take.id}`, epRef = `live:episode:${pub}`;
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
        assert.ok(on.includes(` data-ov-view="${ref}"`), `${what} carries its ref`);
        assert.ok(on.includes(`<span class="rd-seen" data-ov-view-count="${ref}"></span>`), `${what} has the place for its number`);
        assert.ok(!/data-ov-view/.test(notOn), `${what} that is not counted carries neither`);
    }
    for (const [what, on] of cards.filter(([w]) => !/in a stream/.test(w))) {
        assert.match(on, /<span class="rd-when"><time [^>]*>[^<]*<\/time>(?:[^<]*)<span class="rd-seen"/, `${what}: the number stands with its time`);
    }

    // ── the page ──
    const root = { innerHTML: '' };
    ui.api = async () => ep;
    await ui._rdEpisode(root, String(pub));
    assert.ok(root.innerHTML.startsWith(`<article class="rd-page" data-ov-view-open="${epRef}">`), 'the episode page says it is open');
    assert.ok(root.innerHTML.includes(`data-ov-view-count="${epRef}"`), 'and says its number by its author and date');
    ui.api = async () => priv;
    await ui._rdEpisode(root, String(ids.vodprivate));
    const privRefs = new RegExp(`live:(?:episode:${ids.vodprivate}|take:(?:${priv.segments.map((x) => x.id).join('|')}))"`);
    assert.ok(!/data-ov-view-open/.test(root.innerHTML) && !privRefs.test(root.innerHTML), 'a private episode\'s page is not opened, nor it or its takes counted');
    assert.ok(root.innerHTML.includes(` data-ov-view="${epRef}"`), 'its owner\'s public episode under it still is');
    ui.navigator.globalPrivacyControl = true;
    ui.api = async () => ep;
    await ui._rdEpisode(root, String(pub));
    assert.ok(!/data-ov-view(?:-open)?="/.test(root.innerHTML) && root.innerHTML.includes(`data-ov-view-count="${epRef}"`), 'a browser that asked not to be tracked sends nothing and still sees the numbers');
    assert.ok(!ui._rdTake(take).includes(' data-ov-view="'), 'nor are its cards counted');

    // A folded take in a found episode carries its ref and the place for its number too; one not counted neither.
    const fresh = page();
    const found1 = fresh._rdEpisodeResult({ ...episode, takes: [take], takes_total: 1 });
    assert.ok(/<div class="rd-mini" data-ov-view="live:take:\d+">[\s\S]*<span class="rd-seen" data-ov-view-count="live:take:\d+"><\/span>/.test(found1.replace(/ data-ov-view="live:episode:\d+"/, '')), 'a folded take is counted and says its number');
    assert.ok(!/live:take:/.test(fresh._rdEpisodeResult({ ...offEp, takes: [off], takes_total: 1 })), 'a folded take that is not counted carries neither');

    // ── in a page: the pinned ov-views.js draws the numbers and sends the opens ──
    const shown = (scope, sel) => { const el = scope.querySelector(sel); assert.ok(el, `${sel} is there`); const n = el.querySelector('.ov-view-num'); return n ? n.textContent : ''; };
    const unknown = { ...take, id: 987654321 };
    {
        const nav = {};
        const b = viewsPage(nav);
        const v = page();
        v.navigator = nav;
        b.known.set(takeRef, 7);
        b.known.set(epRef, 1234);
        // Mounted after ov-views.js loaded, as the Rundown draws itself.
        b.app.innerHTML = v._rdTake(take) + v._rdTake(unknown) + v._rdTake(off) + v._rdEpisodeResult({ ...episode, takes: [take], takes_total: 1 });
        await b.settle();
        assert.strictEqual(shown(b.app, `#rd-take-${take.id} .rd-seen`), '7', 'a take card mounted on the page gets its number');
        assert.strictEqual(shown(b.app, '.rd-mini .rd-seen'), '7', 'a folded take gets its number');
        assert.strictEqual(shown(b.app, `#rd-episode-${pub} .rd-card-top .rd-seen`), '1.2k', 'a found episode gets its number');
        assert.strictEqual(shown(b.app, `#rd-take-${unknown.id} .rd-seen`), '', 'a number Media does not know is left out, never shown as 0');
        assert.strictEqual(b.asked.length, 1, 'the numbers are asked for in one call');
        assert.deepStrictEqual([...new Set(b.asked[0].refs)].sort(), [epRef, `live:take:${unknown.id}`, takeRef].sort(), 'only counted items are asked for');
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
        const impressions = b.posted.filter((x) => x.how === 'impression' && x.ref.kind === 'take' && x.ref.id === String(take.id));
        assert.strictEqual(impressions.length, 1, 'a take card on screen is counted once');
        assert.ok(!b.posted.some((x) => x.ref.id === String(unknown.id) && x.how !== 'impression') && !b.posted.some((x) => x.how === 'open'), 'no card opens anything');

        // ── the episode page, navigation by navigation ──
        b.posted.length = 0;
        const starts = () => b.posted.filter((x) => x.how === 'open' && x.seconds === 0 && x.ref.kind === 'episode' && x.ref.id === String(pub)).length;
        v.api = async () => ep;
        await v._rdEpisode(b.app, String(pub));
        await b.settle(2100);   // past the 2 s batch, so what was sent is posted
        assert.strictEqual(starts(), 1, 'opening the episode page sends one open');
        assert.strictEqual(shown(b.app, '.rd-by .rd-seen'), '1.2k', 'and its number by its author and date');
        assert.strictEqual(shown(b.app, `#rd-take-${take.id} .rd-seen`), '7', 'and its takes\' numbers');
        await v._rdEpisode(b.app, String(pub));   // drawn again in place (a reaction, a reload of the same page)
        await b.settle(2100);
        assert.strictEqual(starts(), 1, 'the same page drawn again is no second open');
        v.api = async () => priv;
        await v._rdEpisode(b.app, String(ids.vodprivate));   // the next page, without a load
        await b.settle(10000);
        const left = b.posted.filter((x) => x.how === 'open' && x.ref.id === String(pub) && x.seconds > 0);
        assert.deepStrictEqual(left.map((x) => x.seconds), [4], 'leaving the page stops its clock at the swap: 4 s seen, no 5 s mark after');
        assert.ok(!b.posted.some((x) => x.how === 'open' && x.ref.id === String(ids.vodprivate)), 'a private episode\'s page is not opened');
        v.api = async () => ep;
        await v._rdEpisode(b.app, String(pub));
        await b.settle(2100);
        assert.strictEqual(starts(), 2, 'coming back is the next open: one per navigation');
    }
    {
        // A browser that asked not to be tracked: nothing is sent, the numbers are still drawn.
        const nav = { globalPrivacyControl: true };
        const b = viewsPage(nav);
        const v = page();
        v.navigator = nav;
        b.known.set(takeRef, 7);
        b.known.set(epRef, 1234);
        v.api = async () => ep;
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

    console.log('rundown-views: public takes and episodes carry their refs and numbers; private, link, adults-only and unchecked ones neither');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });

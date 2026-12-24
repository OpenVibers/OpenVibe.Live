/**
 * The last good copy of a server-rendered public page (server/seo/pages.js, plan card 79 OPS-06, LIVE_SEO_STALE=1).
 *
 * When a page's render throws, or its upstream stalls past config.seoStale.afterMs, a signed-out visitor gets the
 * last copy this process rendered for that page, marked stale (a <meta name="ov-stale">, a short note at the top of
 * the no-JS body, Cache-Control: no-store and an Age header), instead of the empty app page or an endless wait.
 * Checked on /recap/<id>, whose one upstream read (recap.getRecap) is stubbed here:
 *   - warm cache, upstream stalled → the copy, with its heading, body text and the site's links, in about afterMs;
 *   - the stalled render, once it finishes, refills the cache: the next visitor gets the fresh page;
 *   - warm cache, render throws → the copy;
 *   - unchanged: the switch off, a cold cache, a signed-in visitor, a copy older than maxAgeMs, and a page whose
 *     upstream now says "not found" all reach the app page, as before.
 * Review of d7546f41:
 *   - age-crossed-while-waiting: a copy young enough when the request came in but past maxAgeMs once the render
 *     failed is not sent;
 *   - invalid-age-bound: a maxAgeMs or afterMs that is not a usable number (NaN from a garbled env var, a timer
 *     past 2^31-1 ms) turns the switch off rather than sending copies of any age;
 *   - note-across-hydration-free-markup: the visible note lands in any page's first <main>, classed or not, or
 *     right after <body> when there is none;
 *   - late-result-never-replaces-newer-copy: a stalled render that finishes after a newer render was cached does
 *     not put its older page back in the cache.
 * Review of 84523ba2:
 *   - withdrawn-page-never-comes-back: once a page answers "not found" (deleted, private, banned), in time or from a
 *     render that finished late, its old copy is dropped and never sent when a later render stalls or fails.
 Review of 9288f991:
 *   - late-render-after-not-found: a render that started before a newer one answered "not found" and finishes after
 *     it never puts the deleted page back (it used to come back as a fresh page, then as the stale copy);
 *   - copy-that-says-live: a copy whose page says someone is live without the live JSON-LD (the home's Live now, a
 *     channel's byline on ?page=2) is never sent, as the live JSON-LD never is;
 *   - signed-in-render-keeps-public-copy: a signed-in visitor's render (another's channel is not found to them) does
 *     not drop the public copy the next signed-out visitor falls back on.
 Merge of main's Rundown withdrawals (invalidateRundown, #1785):
 *   - rundown-withdrawal-drops-copy: a hide, an opt-out or a stricter audience drops a Rundown page's last good copy
 *     too, so a failed render after it reaches the app page, not the withdrawn words;
 *   - rundown-late-render-after-withdrawal: a stalled Rundown render that read before a withdrawal and finishes after
 *     it is not put back in the cache by the late refill (nor sent later as a fresh page or as the copy);
 *   - a fresh Rundown page stays Cache-Control private (main's rule); its stale copy is no-store.
 Merge of main's AI training signal (#1878, LIVE_AI_TRAINING_SIGNALS):
 *   - train-changed-copy-not-sent: a page about a person whose AI training answer changed since its copy was
 *     rendered (they turned it off) is not sent as that copy, as main never sends such a kept page;
 *   - train-off-copy-says-noai: a copy rendered while the answer was already no is sent, and still says noai in its
 *     robots meta and X-Robots-Tag.
 *
 *   node test/seo-stale-copy.test.js
 */
'use strict';
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
console.warn = () => {};

const express = require('express');
const config = require('../server/config');
const recap = require('../server/recap/recap');
const assets = require('../server/web/assets');
const pages = require('../server/seo/pages');

const report = (headline) => ({
    ai: false, vod: null,
    streamer: { username: 'alice', display_name: 'Alice', avatar_url: null },
    stream: { title: 'Build night', ended_at: '2026-12-01 20:00:00', duration_seconds: 3600 },
    write: { headline, summary: 'Alice built a desk and chat picked the wood.', grade: 'A' },
});
let upstream = async () => report('Alice builds a desk');
recap.getRecap = (id) => upstream(id);

// A channel, /@carol (her account 5; the signed-in visitor below is account 3, someone else), and the home's live list.
const db = require('../server/db/database');
const media = require('../server/media-client');
const follows = require('../server/social/network-follows');
const carol = { id: 5, username: 'carol', display_name: 'Carol', bio: 'Builds desks on stream.', is_banned: 0 };
const dave = { id: 3, username: 'dave', display_name: 'Dave', is_banned: 0 };
let carolLive = [];
let homeLive = [];
db.getChannelByUsername = async (name) => (name.toLowerCase() === 'carol' ? { user_id: 5, username: 'carol', display_name: 'Carol', bio: carol.bio } : null);
db.getPublicChannelByUserId = async () => null;
db.getUserById = async (id) => (id === 5 ? carol : id === 3 ? dave : null);
db.getUserByUsername = async (name) => (name.toLowerCase() === 'carol' ? carol : null);
db.all = async () => [];
db.getStreamerOverview = async () => null;
db.getLiveStreamsByUserId = async () => carolLive;
db.getLiveStreams = async () => homeLive;
follows.followerCount = async () => 0;
media.listVods = async () => ({ vods: Array.from({ length: 12 }, (_, i) => ({ id: 500 + i, title: `Desk video ${i}`, is_public: 1 })), total: 40 });
media.listClips = async () => ({ clips: [] });

const APP_PAGE = '<!doctype html><html><head></head><body><main id="app"></main>EMPTY APP PAGE</body></html>';
const app = express();
app.use((req, res, next) => { if (req.headers['x-test-signed-in']) req.liveIdentity = { userId: 3 }; next(); });
app.use(pages.middleware);
app.use((req, res) => res.status(200).type('html').send(APP_PAGE));

const realNow = Date.now;
let shift = 0;
Date.now = () => realNow() + shift;
const MIN = 60_000;

function get(port, path, headers = {}, timeoutMs = 3000) {
    return new Promise((resolve, reject) => {
        const started = realNow();
        const req = http.get({ host: '127.0.0.1', port, path, headers }, (res) => {
            let body = '';
            res.on('data', (c) => { body += c; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body, ms: realNow() - started }));
        });
        req.setTimeout(timeoutMs, () => { req.destroy(); resolve({ timedOut: true, ms: realNow() - started }); });
        req.on('error', reject);
    });
}
const hang = () => new Promise(() => {});
// Lets queued promise callbacks run (the recap render path does no I/O once its upstream answers).
const settle = () => new Promise((r) => setImmediate(r));

(async () => {
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const { port } = server.address();
    const AFTER = 300;
    config.seoStale = { enabled: true, afterMs: AFTER, maxAgeMs: 60 * MIN };

    // Cold cache: nothing to fall back on, so a failure still reaches the app page.
    const realRoute = assets.renderRoute;
    assets.renderRoute = () => { throw new Error('render broke'); };
    let r = await get(port, '/recap/7');
    assert.ok(r.body.includes('EMPTY APP PAGE'), 'cold cache: a failed render still reaches the app page');
    assets.renderRoute = realRoute;

    // A good render fills the cache.
    r = await get(port, '/recap/7');
    assert.strictEqual(r.status, 200);
    assert.ok(r.body.includes('Alice builds a desk'), 'the fresh page has its heading');
    assert.ok(!r.body.includes('ov-stale') && !r.body.includes('data-ov-stale'), 'a fresh page is not marked stale');
    assert.match(r.headers['cache-control'], /^public, max-age=\d+/);

    // Six minutes on, the five-minute cache has run out. The upstream stalls: the copy comes in about afterMs.
    shift = 6 * MIN;
    let release;
    upstream = () => new Promise((resolve) => { release = () => resolve(report('Alice builds a second desk')); });
    r = await get(port, '/recap/7');
    assert.ok(!r.timedOut, 'a stalled upstream does not hold the page when a copy exists');
    assert.ok(r.ms >= AFTER - 20 && r.ms < AFTER + 1500, `the copy is sent after about afterMs (took ${r.ms} ms)`);
    assert.strictEqual(r.status, 200);
    assert.ok(!r.body.includes('EMPTY APP PAGE'), 'not the empty app page');
    assert.ok(r.body.includes('Alice builds a desk'), 'the copy has the page heading');
    assert.ok(r.body.includes('Alice built a desk and chat picked the wood.'), 'the copy has the body text');
    assert.ok(r.body.includes('<a href="/content">Content</a>') && r.body.includes('<a href="/moments">AI Moments</a>'), 'the copy has the site links');
    assert.match(r.body, /<meta name="ov-stale" content="\d{4}-\d\d-\d\dT[^"]+">/, 'the head says it is stale');
    assert.match(r.body, /<p role="status" data-ov-stale>This is a saved copy from \d{4}-\d\d-\d\d \d\d:\d\d UTC\. Some parts may be out of date\.<\/p>/, 'a no-JS reader is told');
    assert.strictEqual(r.headers['cache-control'], 'no-store', 'a stale copy is never cached downstream');
    assert.ok(Number(r.headers.age) >= 6 * 60, `Age says how old the copy is (${r.headers.age})`);

    // The stalled render finishes and refills the cache: the next visitor gets the fresh page.
    release();
    await settle();
    upstream = hang;
    r = await get(port, '/recap/7');
    assert.ok(!r.timedOut && r.body.includes('Alice builds a second desk'), 'the late render refilled the cache');
    assert.ok(!r.body.includes('data-ov-stale'), 'and it is not marked stale');

    // Expire it again; a render that throws also gets the copy.
    shift += 6 * MIN;
    upstream = async () => report('unused');
    assets.renderRoute = () => { throw new Error('render broke'); };
    r = await get(port, '/recap/7');
    assert.ok(r.body.includes('Alice builds a second desk') && r.body.includes('data-ov-stale'), 'a failed render gets the copy');

    // Signed-in visitors are unchanged: no shared copy, the app page as before.
    r = await get(port, '/recap/7', { 'x-test-signed-in': '1' });
    assert.ok(r.body.includes('EMPTY APP PAGE') && !r.body.includes('data-ov-stale'), 'signed in: no stale copy');

    // The switch off: unchanged.
    config.seoStale = { enabled: false, afterMs: AFTER, maxAgeMs: 60 * MIN };
    r = await get(port, '/recap/7');
    assert.ok(r.body.includes('EMPTY APP PAGE'), 'switch off: the app page, as before');
    config.seoStale = { enabled: true, afterMs: AFTER, maxAgeMs: 60 * MIN };

    // A copy older than maxAgeMs is not sent.
    shift += 61 * MIN;
    r = await get(port, '/recap/7');
    assert.ok(r.body.includes('EMPTY APP PAGE'), 'a copy past maxAgeMs is not sent');
    assets.renderRoute = realRoute;

    // A page whose upstream now says "not found" is not replaced by its copy.
    upstream = async () => report('Alice builds a third desk');
    r = await get(port, '/recap/7');
    assert.ok(r.body.includes('Alice builds a third desk'), 'fresh again');
    shift += 6 * MIN;
    upstream = async () => null;
    r = await get(port, '/recap/7');
    assert.ok(r.body.includes('EMPTY APP PAGE') && !r.body.includes('third desk'), 'not found stays not found');

    // ::age-crossed-while-waiting: the copy is 59 minutes old when the request comes in, and the clock passes the
    // 60-minute bound while the render runs and fails. The over-age copy is not sent.
    upstream = async () => report('Alice builds a fourth desk');
    r = await get(port, '/recap/8');
    assert.ok(r.body.includes('fourth desk') && !r.body.includes('data-ov-stale'), 'age-crossed: warm');
    shift += 59 * MIN;
    assets.renderRoute = () => { shift += 2 * MIN; throw new Error('render broke'); };
    r = await get(port, '/recap/8');
    assets.renderRoute = realRoute;
    assert.ok(r.body.includes('EMPTY APP PAGE') && !r.body.includes('fourth desk') && !r.body.includes('data-ov-stale'),
        'age-crossed-while-waiting: a copy that passed maxAgeMs during the wait is not sent');

    // ::invalid-age-bound: bounds that are not usable numbers turn the switch off; a day-old copy is never sent.
    for (const [label, bad] of [
        ['maxAgeMs NaN', { maxAgeMs: NaN }],
        ['maxAgeMs negative', { maxAgeMs: -1 }],
        ['maxAgeMs Infinity', { maxAgeMs: Infinity }],
        ['afterMs NaN', { afterMs: NaN }],
        ['afterMs past the timer limit', { afterMs: 2 ** 31 }],
    ]) {
        config.seoStale = { enabled: true, afterMs: AFTER, maxAgeMs: 60 * MIN };
        upstream = async () => report('Alice builds a sixth desk');
        r = await get(port, '/recap/9');
        assert.ok(r.body.includes('sixth desk'), `invalid-age-bound (${label}): warm`);
        shift += 6 * MIN;
        config.seoStale = { enabled: true, afterMs: AFTER, maxAgeMs: 60 * MIN, ...bad };
        if (label.startsWith('maxAgeMs')) shift += 24 * 60 * MIN;
        assets.renderRoute = () => { throw new Error('render broke'); };
        r = await get(port, '/recap/9');
        assets.renderRoute = realRoute;
        assert.ok(r.body.includes('EMPTY APP PAGE') && !r.body.includes('data-ov-stale'), `invalid-age-bound (${label}): the switch is off`);
    }
    config.seoStale = { enabled: true, afterMs: AFTER, maxAgeMs: 60 * MIN };

    // ::note-across-hydration-free-markup: the note a reader without JavaScript sees, whatever the page's markup.
    const NOTE = /<p role="status" data-ov-stale>This is a saved copy from 2026-12-01 10:00 UTC\. Some parts may be out of date\.<\/p>/;
    const AT = Date.UTC(2026, 11, 1, 10, 0);
    for (const [label, html, after] of [
        ['a classed <main>', '<html><head></head><body class="doc"><main class="article-body"><h1>Desk</h1></main></body></html>', '<main class="article-body">'],
        ['a <main> with an id and classes', '<html><head></head><body><header>x</header><main id="content" class="a b"><h1>Desk</h1></main></body></html>', '<main id="content" class="a b">'],
        ['a bare <main>', '<html><head></head><body><main><h1>Desk</h1></main></body></html>', '<main>'],
        ['no <main>', '<html><head></head><body class="plain"><div><h1>Desk</h1></div></body></html>', '<body class="plain">'],
    ]) {
        const out = pages._markStale(html, AT);
        assert.match(out, /<meta name="ov-stale" content="2026-12-01T10:00:00.000Z">/, `note (${label}): the head says it is stale`);
        assert.ok(new RegExp(after.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + NOTE.source).test(out), `note-across-hydration-free-markup (${label}): the visible note follows ${after}`);
        assert.strictEqual((out.match(/data-ov-stale/g) || []).length, 1, `note (${label}): one note`);
    }

    // ::late-result-never-replaces-newer-copy: request A's render stalls (A gets the copy); request B renders the
    // newest page, which is cached; then A's render finishes with what it read before B. The cache keeps B's page.
    upstream = async () => report('Alice builds a seventh desk');
    r = await get(port, '/recap/10');
    assert.ok(r.body.includes('seventh desk'), 'late result: warm');
    shift += 6 * MIN;
    let releaseA;
    upstream = () => new Promise((resolve) => { releaseA = () => resolve(report('Alice builds an older desk')); });
    r = await get(port, '/recap/10');
    assert.ok(r.body.includes('seventh desk') && r.body.includes('data-ov-stale'), 'late result: A gets the copy');
    upstream = async () => report('Alice builds the newest desk');
    r = await get(port, '/recap/10');
    assert.ok(r.body.includes('newest desk') && !r.body.includes('data-ov-stale'), 'late result: B renders the newest page');
    releaseA();
    await settle();
    upstream = hang;
    r = await get(port, '/recap/10');
    assert.ok(!r.timedOut && r.body.includes('newest desk') && !r.body.includes('older desk'),
        'late-result-never-replaces-newer-copy: the newest page stays in the cache');

    // ::withdrawn-page-never-comes-back: a page that answered "not found" (deleted, made private, banned) has no copy
    // any more. Its old copy is not sent when the upstream later stalls or the render fails, whether the "not found"
    // came in time or from a render that finished after its request had been sent the copy.
    upstream = async () => report('Alice builds a withdrawn desk');
    r = await get(port, '/recap/11');
    assert.ok(r.body.includes('withdrawn desk'), 'withdrawn: warm');
    shift += 6 * MIN;
    upstream = async () => null;
    r = await get(port, '/recap/11');
    assert.ok(r.body.includes('EMPTY APP PAGE'), 'withdrawn: the page says not found');
    let releaseW;
    upstream = () => new Promise((resolve) => { releaseW = resolve; });
    r = await get(port, '/recap/11', {}, AFTER + 700);
    assert.ok(r.timedOut || !r.body.includes('withdrawn desk'), 'withdrawn-page-never-comes-back: a stall after "not found" does not send the old copy');
    releaseW(null);
    await settle();
    assets.renderRoute = () => { throw new Error('render broke'); };
    upstream = async () => report('Alice builds a withdrawn desk');
    r = await get(port, '/recap/11');
    assets.renderRoute = realRoute;
    assert.ok(!r.body.includes('data-ov-stale'), 'withdrawn-page-never-comes-back: a failed render after "not found" does not send the old copy');
    // The "not found" arrives late: the first stalled request got the copy (nothing said otherwise yet), its render
    // then answers "not found", and the next stalled request gets no copy.
    upstream = async () => report('Alice builds a late-withdrawn desk');
    r = await get(port, '/recap/12');
    assert.ok(r.body.includes('late-withdrawn desk'), 'late withdrawn: warm');
    shift += 6 * MIN;
    let releaseL;
    upstream = () => new Promise((resolve) => { releaseL = resolve; });
    r = await get(port, '/recap/12');
    assert.ok(r.body.includes('late-withdrawn desk') && r.body.includes('data-ov-stale'), 'late withdrawn: the first stall gets the copy');
    releaseL(null);
    await settle();
    upstream = () => new Promise((resolve) => { releaseL = resolve; });
    r = await get(port, '/recap/12', {}, AFTER + 700);
    assert.ok(r.timedOut || !r.body.includes('late-withdrawn desk'), 'withdrawn-page-never-comes-back: a late "not found" drops the copy');
    releaseL(null);
    await settle();

    // ::late-result-after-not-found: request A's render stalls (A gets the copy). The recap is deleted; request B's
    // render answers "not found". Then A's render finishes with the page it read before the deletion: it must not
    // come back, neither as a fresh page nor later as the stale copy.
    upstream = async () => report('Alice builds a deleted desk');
    r = await get(port, '/recap/13');
    assert.ok(r.body.includes('deleted desk'), 'late after not found: warm');
    shift += 6 * MIN;
    let releaseD;
    upstream = () => new Promise((resolve) => { releaseD = () => resolve(report('Alice builds a deleted desk')); });
    r = await get(port, '/recap/13');
    assert.ok(r.body.includes('deleted desk') && r.body.includes('data-ov-stale'), 'late after not found: A gets the copy');
    upstream = async () => null;
    r = await get(port, '/recap/13');
    assert.ok(r.body.includes('EMPTY APP PAGE'), 'late after not found: B says not found');
    releaseD();
    await settle();
    r = await get(port, '/recap/13');
    assert.ok(r.body.includes('EMPTY APP PAGE') && !r.body.includes('deleted desk'),
        'late-render-after-not-found: the late render does not bring the deleted page back');
    upstream = () => new Promise(() => {});
    r = await get(port, '/recap/13', {}, AFTER + 700);
    assert.ok(r.timedOut || !r.body.includes('deleted desk'), 'late-render-after-not-found: nor as the stale copy');
    // A render that starts after the "not found" (the recap is back) is cached again.
    upstream = async () => report('Alice builds a restored desk');
    r = await get(port, '/recap/13');
    shift += 1000;
    upstream = hang;
    r = await get(port, '/recap/13');
    assert.ok(!r.timedOut && r.body.includes('restored desk') && !r.body.includes('data-ov-stale'), 'a later render is cached as before');

    // ::copy-that-says-live: Carol is live when her channel's second page is rendered (its byline and description say
    // so; only page 1 carries the live JSON-LD). Her stream ends; the next render fails: the copy is not sent.
    carolLive = [{ id: 77, title: 'Desk build stream', started_at: '2026-12-23 10:00:00' }];
    r = await get(port, '/@carol?page=2');
    assert.ok(r.body.includes('Live now: Desk build stream') && !r.body.includes('"isLiveBroadcast":true'), 'says live: warm, live without the JSON-LD');
    carolLive = [];
    shift += 2 * MIN;
    assets.renderRoute = () => { throw new Error('render broke'); };
    r = await get(port, '/@carol?page=2');
    assets.renderRoute = realRoute;
    assert.ok(r.body.includes('EMPTY APP PAGE') && !r.body.includes('Live now'), 'copy-that-says-live: a channel copy that says live is not sent');
    // Offline, the same page's copy is sent as before.
    r = await get(port, '/@carol?page=2');
    assert.ok(r.body.includes('Desk video 0') && !r.body.includes('Live now'), 'offline channel page: warm');
    shift += 2 * MIN;
    assets.renderRoute = () => { throw new Error('render broke'); };
    r = await get(port, '/@carol?page=2');
    assets.renderRoute = realRoute;
    assert.ok(r.body.includes('Desk video 0') && r.body.includes('data-ov-stale'), 'an offline channel copy is still sent');
    // The home page lists who is live in its Live now section, without the live JSON-LD.
    homeLive = [{ id: 78, user_id: 5, username: 'carol', display_name: 'Carol', title: 'Home desk stream', category: 'Making' }];
    r = await get(port, '/', {}, 15000);
    assert.ok(!r.timedOut && r.body.includes('Home desk stream') && !r.body.includes('"isLiveBroadcast":true'), 'home: warm, says who is live');
    homeLive = [];
    shift += 6 * MIN;
    assets.renderRoute = () => { throw new Error('render broke'); };
    r = await get(port, '/', {}, 15000);
    assets.renderRoute = realRoute;
    assert.ok(!r.timedOut && !r.body.includes('Home desk stream') && !r.body.includes('data-ov-stale'), 'copy-that-says-live: a home copy that says who is live is not sent');

    // ::signed-in-render-keeps-public-copy: Dave (signed in, account 3) opens Carol's channel; to him it is not found
    // (the page is rendered for its owner only). Carol's public copy stays for the next signed-out visitor.
    shift += 2 * MIN;
    r = await get(port, '/@carol?page=2');
    assert.ok(r.body.includes('Desk video 0') && !r.body.includes('data-ov-stale'), 'signed in: warm');
    shift += 2 * MIN;
    r = await get(port, '/@carol?page=2', { 'x-test-signed-in': '1' });
    assert.ok(r.body.includes('EMPTY APP PAGE'), 'signed in: another account sees the app page');
    assets.renderRoute = () => { throw new Error('render broke'); };
    r = await get(port, '/@carol?page=2');
    assets.renderRoute = realRoute;
    assert.ok(r.body.includes('Desk video 0') && r.body.includes('data-ov-stale'), 'signed-in-render-keeps-public-copy: the public copy is still sent');

    // ::rundown-withdrawal-drops-copy / ::rundown-late-render-after-withdrawal: a Rundown topic page, whose summary is
    // its description. A withdrawal (invalidateRundown) drops its copy, and a render that read before one is never kept.
    const rundownRead = require('../server/rundown/read');
    const topic = (summary) => ({ topic: { slug: 'desks', title: 'Desks', summary, headline: null, streamers: 1 } });
    let topicRead = async () => topic('Alice says oak beats pine.');
    rundownRead.topic = () => topicRead();
    shift += 2 * MIN;
    r = await get(port, '/rundown/t/desks');
    assert.ok(r.body.includes('oak beats pine') && !r.body.includes('data-ov-stale'), 'rundown: warm');
    assert.ok(/^private,/.test(r.headers['cache-control']), 'rundown: a fresh page stays private: ' + r.headers['cache-control']);
    shift += 6 * MIN;
    pages.invalidateRundown();
    assets.renderRoute = () => { throw new Error('render broke'); };
    r = await get(port, '/rundown/t/desks');
    assets.renderRoute = realRoute;
    assert.ok(r.body.includes('EMPTY APP PAGE') && !r.body.includes('oak beats pine'), 'rundown-withdrawal-drops-copy: the withdrawn copy is not sent');

    topicRead = async () => topic('Alice says oak beats pine.');
    r = await get(port, '/rundown/t/desks');
    assert.ok(r.body.includes('oak beats pine'), 'rundown late: warm again');
    shift += 6 * MIN;
    // The render's read stalls and a withdrawal lands during it, so the render reads again (main's rule); a second
    // withdrawal lands during that read too, so its page is raced: the late refill must not keep it.
    const reads = [];
    topicRead = () => new Promise((resolve) => { reads.push(() => resolve(topic('Alice says oak beats pine.'))); });
    r = await get(port, '/rundown/t/desks');
    assert.ok(r.body.includes('oak beats pine') && r.body.includes('data-ov-stale'), 'rundown late: the stalled render gets the copy');
    assert.strictEqual(r.headers['cache-control'], 'no-store', 'rundown late: the copy is no-store');
    pages.invalidateRundown();   // Alice's take is hidden while the render is out
    reads.shift()();
    await settle();
    assert.strictEqual(reads.length, 1, 'rundown late: a read raced by a withdrawal is read again');
    pages.invalidateRundown();   // and her streamer opts out during the second read
    reads.shift()();
    await settle();
    topicRead = async () => topic('Bob says pine is fine.');
    r = await get(port, '/rundown/t/desks');
    assert.ok(r.body.includes('pine is fine') && !r.body.includes('oak beats pine'),
        'rundown-late-render-after-withdrawal: the late render read before the withdrawal is not kept');

    // ::train-changed-copy-not-sent / ::train-off-copy-says-noai: the recap is about Alice, whose Network switch
    // (server/auth/ai-training.js, stubbed here) is read on every request, the kept page and its copy included.
    const aiTraining = require('../server/auth/ai-training');
    const realTraining = { enabled: aiTraining.enabled, subjectOf: aiTraining.subjectOf, trainNow: aiTraining.trainNow };
    let aliceTrains = true;
    aiTraining.enabled = () => true;
    aiTraining.subjectOf = async () => 'usr_01JALICE000000000000000000';
    aiTraining.trainNow = () => aliceTrains;
    const robotsMeta = (html) => [...html.slice(0, html.search(/<\/head>/i)).matchAll(/<meta name="robots" content="([^"]+)">/g)].map((m) => m[1]).join(' | ');
    shift += 2 * MIN;
    upstream = async () => report('Alice builds a training desk');
    r = await get(port, '/recap/20');
    assert.ok(r.body.includes('training desk') && !/noai/.test(robotsMeta(r.body)), 'train: warm, owner on, no noai');
    aliceTrains = false;   // Alice turns it off; the cache then runs out and the next render fails
    shift += 6 * MIN;
    assets.renderRoute = () => { throw new Error('render broke'); };
    r = await get(port, '/recap/20');
    assets.renderRoute = realRoute;
    assert.ok(!r.body.includes('training desk') || /noai, noimageai/.test(robotsMeta(r.body)),
        'train-changed-copy-not-sent: a copy that still says yes to AI training is not sent');
    assert.ok(r.body.includes('EMPTY APP PAGE'), 'train-changed-copy-not-sent: the app page, as with no copy');
    // Rendered while she is off: the copy is sent, and still says no.
    upstream = async () => report('Alice builds a private desk');
    r = await get(port, '/recap/21');
    assert.ok(r.body.includes('private desk') && /noai, noimageai/.test(robotsMeta(r.body)), 'train: warm, owner off says noai');
    shift += 6 * MIN;
    assets.renderRoute = () => { throw new Error('render broke'); };
    r = await get(port, '/recap/21');
    assets.renderRoute = realRoute;
    assert.ok(r.body.includes('private desk') && r.body.includes('data-ov-stale'), 'train-off-copy-says-noai: the copy is sent');
    assert.match(robotsMeta(r.body), /noai, noimageai/, 'train-off-copy-says-noai: its robots meta says noai');
    assert.match(String(r.headers['x-robots-tag']), /noai, noimageai/, 'train-off-copy-says-noai: its X-Robots-Tag says noai');
    Object.assign(aiTraining, realTraining);

    server.close();
    Date.now = realNow;
    console.log('seo-stale-copy: ok');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });

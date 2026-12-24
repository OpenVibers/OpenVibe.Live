'use strict';
/**
 * OPS-06: /content, /moments, /rundown and /@user still answer with their navigation, real text and links while the
 * upstreams behind them hang (the same check test/home-ssr-stalled-db.test.js makes for the home).
 *
 * The pages' no-JS snapshot (heading, what the page is, where to go) needs none of these reads, but each page waited
 * on them with no bound: the Content and Moments feeds up to their 4 s source deadline, The Rundown's reads and a
 * channel's overview, followers, live state and links for as long as they hung. Here those reads never answer: each
 * page must still come back fast, with its text and links, its Markdown twin, and a short cache so it fills in soon.
 *
 * Then three cases the review asked for, each by name:
 *   list-unavailable-vs-empty                  a list that failed or came back incomplete says so, apart from a list
 *                                              that is really empty ("No content yet.");
 *   unconfirmed-live-is-not-offline            a channel whose live state did not answer is not drawn offline;
 *   independent-sections-keep-partial-status   The Rundown with its feed but without a sibling read is partial.
 *
 *   node test/public-ssr-stalled-upstream.test.js
 */
const assert = require('node:assert/strict');
const crawl = require('./security-crawl');

const hang = () => new Promise(() => {});
const LIMIT_MS = 3000;

const SEED = `(async () => {
    const db = require('./server/db/database');
    await db.initDb();
    await db.createUser({ username: 'stallcaster', display_name: 'Stall Caster', stream_key: 'stallcaster'.padEnd(32, '0') });
    const u = await db.get('SELECT id FROM users WHERE username = ?', ['stallcaster']);
    await db.run('UPDATE users SET bio = ? WHERE id = ?', ['Slow builds and long talks about engines.', u.id]);
    await db.ensureChannel(u.id);
    // An offline picture: the page draws it only for a channel known to be offline.
    await db.run("UPDATE channels SET offline_screen_type = 'image', offline_screen_url = '/data/offline/stallcaster.webp' WHERE user_id = ?", [u.id]);
    return { id: Number(u.id) };
})()`;

async function run() {
    const temp = crawl.tempEnv('public-ssr-stalled');
    try {
        const seeded = await crawl.seed(temp, SEED, { NODE_ENV: 'test' });
        assert.ok(seeded && seeded.id, 'seeded a channel');
        const server = await crawl.boot(temp, crawl.networkKeys(temp).env);
        const db = require('../server/db/database');
        const media = require('../server/media-client');
        // The feeds behind /content and /moments (Media, Community and Live's own rows).
        require('../server/content/feed').page = hang;
        // The Rundown's reads (all Live's database).
        require('../server/rundown/read').home = hang;
        require('../server/rundown/browse').browse = hang;
        require('../server/rundown/today').get = hang;
        // A channel's extras: the account itself still answers (without it there is no page to show).
        for (const name of ['getStreamerOverview', 'getLiveStreamsByUserId', 'getFollowerCount']) db[name] = hang;
        require('../server/social/network-follows').followerCount = hang;
        require('../server/social/links').channelSocialLinks = hang;
        for (const name of ['listVods', 'listClips']) media[name] = hang;
        require('../server/media-proxy/lookups').userPastes = hang;
        const pages = require('../server/seo/pages');
        pages._clearCache();

        const checks = [
            ['/content', /<h[12]>Content on OpenVibe\.Live<\/h[12]>/, /Watch VODs, clips and pastes from OpenVibe\.Live streams/, /We could not load the latest content just now\. <a href="https:\/\/[^"]+\/content">Try again<\/a>/],
            ['/moments', /<h[12]>AI Moments on OpenVibe\.Live<\/h[12]>/, /free AI-picked highlights from live streams/, /We could not load the latest AI Moments just now\. <a href="https:\/\/[^"]+\/moments">Try again<\/a>/],
            ['/rundown', /<h[12] class="rd-title">The Rundown<\/h[12]>/, /Topics, takes and episodes from OpenVibe\.Live streams/, /<a href="https:\/\/[^"]+\/rundown">Try again<\/a> in a minute, or read <a href="https:\/\/[^"]+\/docs\/rundown">how The Rundown works<\/a>/],
            ['/@stallcaster', /<h[12]>Stall Caster \(@stallcaster\)<\/h[12]>/, /Slow builds and long talks about engines\./, /href="[^"]*\/@stallcaster">Visit Stall Caster(?:'|&#39;)s channel<\/a>/],
        ];
        for (const [path, heading, text, link] of checks) {
            const started = Date.now();
            const r = await server.request('GET', path, { headers: { Accept: 'text/html' }, timeoutMs: 6000 });
            const took = Date.now() - started;
            assert.ok(!r.timedOut, `${path} answered while its upstream hangs`);
            assert.equal(r.status, 200, path);
            assert.ok(took < LIMIT_MS, `${path} waited ${took} ms on stalled reads`);
            const snapshot = /<div id="seo-prerender"[^>]*>([\s\S]*?)<\/main><\/div>/.exec(r.text);
            assert.ok(snapshot, `${path}: the no-JS snapshot is in the page`);
            assert.match(snapshot[1], /<nav aria-label="OpenVibe\.Live"><a href="\/">OpenVibe\.Live<\/a> · <a href="\/content">Content<\/a>[\s\S]*<a href="\/documentation">/, `${path}: its navigation`);
            assert.match(snapshot[1], heading, `${path}: its heading`);
            assert.match(snapshot[1], text, `${path}: its body text`);
            assert.match(snapshot[1], link, `${path}: a link onward`);
            assert.match(r.text, new RegExp(`<link rel="canonical" href="[^"]*${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`), `${path}: its canonical`);

            // Its Markdown twin, rendered from the same page meta.
            const md = await server.request('GET', `${path}.md`, { timeoutMs: 6000 });
            assert.ok(!md.timedOut, `${path}.md answered while its upstream hangs`);
            assert.equal(md.status, 200, `${path}.md`);
            assert.match(md.headers['content-type'], /text\/markdown/, `${path}.md`);
            assert.match(md.text, /^#{1,2} /m, `${path}.md has its heading`);

            // A page drawn without its upstream is kept briefly, so the real list fills in soon.
            const meta = await pages._pageMeta(path, {});
            assert.equal(meta.cacheTtlMs, 30_000, `${path}: a partial page is cached 30 s`);
        }

        const UNAVAILABLE = /We could not load the latest content just now/;
        const EMPTY = /<p>No content yet\.<\/p>/;

        // list-unavailable-vs-empty: a feed whose sources failed, a feed that threw, and a list Media refused are
        // unavailable (the note, kept 30 s); a feed every source answered with nothing is empty (its own label, kept
        // as long as usual). The two never read the same.
        {
            const feed = require('../server/content/feed');
            const cases = [
                ['sources failed', async () => ({ items: [], next: null, sources: { vods: 'error', clips: 'timeout', pastes: 'unavailable' }, partial: true })],
                ['a source not answering', async () => ({ items: [], next: null, sources: { vods: 'ok', clips: 'unavailable', pastes: 'ok' }, partial: false })],
                ['the feed threw', async () => { throw new Error('feed down'); }],
            ];
            for (const [why, fn] of cases) {
                feed.page = fn;
                const meta = await pages._pageMeta('/content', {});
                assert.match(meta.snapshot, UNAVAILABLE, `list-unavailable-vs-empty (${why}): the page says it could not load the list`);
                assert.doesNotMatch(meta.snapshot, EMPTY, `list-unavailable-vs-empty (${why}): not "No content yet."`);
                assert.equal(meta.cacheTtlMs, 30_000, `list-unavailable-vs-empty (${why}): kept 30 s`);
                assert.equal(meta.partial, true, `list-unavailable-vs-empty (${why}): partial`);
            }
            media.listVods = async () => { throw Object.assign(new Error('Media down'), { status: 503 }); };
            const vods = await pages._pageMeta('/vods', {});
            assert.match(vods.snapshot, /We could not load the latest VODs just now/, 'list-unavailable-vs-empty: a VOD list Media refused is unavailable');
            assert.doesNotMatch(vods.snapshot, /No VODs yet/, 'list-unavailable-vs-empty: not "No VODs yet."');
            media.listVods = async () => ({ vods: [], total: 0 });
            const noVods = await pages._pageMeta('/vods', {});
            assert.match(noVods.snapshot, /<p>No VODs yet\.<\/p>/, 'list-unavailable-vs-empty: an empty VOD list says so');

            feed.page = async () => ({ items: [], next: null, sources: { vods: 'ok', clips: 'ok', pastes: 'ok' }, partial: false });
            const empty = await pages._pageMeta('/content', {});
            assert.match(empty.snapshot, EMPTY, 'list-unavailable-vs-empty: a confirmed empty list says "No content yet."');
            assert.doesNotMatch(empty.snapshot, UNAVAILABLE, 'list-unavailable-vs-empty: a confirmed empty list is not unavailable');
            assert.equal(empty.cacheTtlMs, undefined, 'list-unavailable-vs-empty: a confirmed list keeps the usual cache');
            assert.notEqual(empty.partial, true, 'list-unavailable-vs-empty: a confirmed list is not partial');
            feed.page = hang;
        }

        // unconfirmed-live-is-not-offline: the live read hung or failed, so the channel's state is unknown: no offline
        // picture (alt="Offline"), and the page says it does not know. A read that answered "not live" is offline.
        {
            for (const [why, fn] of [['hung', hang], ['failed', async () => { throw new Error('db down'); }]]) {
                db.getLiveStreamsByUserId = fn;
                pages._clearCache();
                const meta = await pages._pageMeta('/@stallcaster', {});
                assert.equal(meta.heroImage, null, `unconfirmed-live-is-not-offline (${why}): no offline picture`);
                assert.equal(meta.liveStatus, 'unknown', `unconfirmed-live-is-not-offline (${why}): the live state is unknown`);
                assert.match(meta.snapshot, /Live status unknown just now/, `unconfirmed-live-is-not-offline (${why}): the page says so`);
                assert.equal(meta.cacheTtlMs, 30_000, `unconfirmed-live-is-not-offline (${why}): kept 30 s`);
                const r = await server.request('GET', '/@stallcaster', { headers: { Accept: 'text/html' }, timeoutMs: 6000 });
                assert.equal(r.status, 200);
                assert.doesNotMatch(r.text, /alt="Offline"|ch-offline-early/, `unconfirmed-live-is-not-offline (${why}): the HTML draws no offline screen`);
            }
            db.getLiveStreamsByUserId = async () => [];
            pages._clearCache();
            const offline = await pages._pageMeta('/@stallcaster', {});
            assert.equal(offline.liveStatus, 'offline', 'unconfirmed-live-is-not-offline: a confirmed "not live" is offline');
            assert.equal(offline.heroImage, '/data/offline/stallcaster.webp', 'unconfirmed-live-is-not-offline: an offline channel keeps its picture');
            assert.doesNotMatch(offline.snapshot, /Live status unknown/);
            // The bounded live read keeps main's unlisted rule (#1884): a stream on an unlisted slot is shown only at
            // its own address, so the channel page counts it as offline and never names it.
            db.getLiveStreamsByUserId = async () => [{ id: 91, user_id: seeded.id, username: 'stallcaster', title: 'Robot feed only', managed_stream_id: 7, managed_stream_slug: 'robot', unlisted: true }];
            pages._clearCache();
            const unlisted = await pages._pageMeta('/@stallcaster', {});
            assert.equal(unlisted.liveStatus, 'offline', 'unlisted-live-stays-off-the-channel-page: an unlisted stream is not the channel\'s live state');
            assert.doesNotMatch(unlisted.snapshot, /Robot feed only|Live now/, 'unlisted-live-stays-off-the-channel-page: the snapshot does not name it');
            assert.equal(unlisted.heroImage, '/data/offline/stallcaster.webp', 'unlisted-live-stays-off-the-channel-page: the offline picture shows');
            db.getLiveStreamsByUserId = hang;
        }

        // independent-sections-keep-partial-status: The Rundown's feed answered but its home read (trending, episodes)
        // or its Today card did not: the page is partial and kept 30 s, not claimed fresh for five minutes.
        {
            const read = require('../server/rundown/read');
            const browse = require('../server/rundown/browse');
            const today = require('../server/rundown/today');
            browse.browse = async () => ({ takes: [{ id: 1, stream_id: 7, title: 'Engines are back', what: 'Why', user: { username: 'stallcaster' }, topic: { title: 'Engines' } }], episodes: [], next_page: null });
            const cases = [
                ['home hung', hang, async () => null],
                ['home failed', async () => { throw new Error('db down'); }, async () => null],
                ['Today hung', async () => ({ trending: [], streams: [] }), hang],
            ];
            for (const [why, home, card] of cases) {
                read.home = home;
                today.get = card;
                const meta = await pages._pageMeta('/rundown', {});
                assert.match(meta.rundownBody, /Engines are back/, `independent-sections-keep-partial-status (${why}): the healthy feed is drawn`);
                assert.equal(meta.cacheTtlMs, 30_000, `independent-sections-keep-partial-status (${why}): kept 30 s`);
                assert.equal(meta.partial, true, `independent-sections-keep-partial-status (${why}): partial`);
            }
            read.home = async () => ({ trending: [], streams: [] });
            today.get = async () => null;
            const whole = await pages._pageMeta('/rundown', {});
            assert.notEqual(whole.partial, true, 'independent-sections-keep-partial-status: every read answered, not partial');
            assert.equal(whole.cacheTtlMs, undefined, 'independent-sections-keep-partial-status: every read answered, the usual cache');
        }

        // A channel that does not exist is still not a page, nor a twin.
        const absent = await server.request('GET', '/@nobodyhere.md', { timeoutMs: 6000 });
        assert.ok(!absent.timedOut);
        assert.equal(absent.status, 404, 'an unknown channel has no twin');

        // A channel page stays out of shared caches, as before.
        const ch = await server.request('GET', '/@stallcaster', { headers: { Accept: 'text/html' }, timeoutMs: 6000 });
        assert.match(String(ch.headers['cache-control']), /no-store/, 'the channel page is not stored');
        console.log('public SSR with stalled upstreams: checks passed');
    } finally {
        temp.cleanup();
    }
}

run().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });

'use strict';
/**
 * OPS-06: the server-rendered home and docs answer while Live's database and Media hang.
 *
 * The home's no-JS snapshot (heading, go-live steps, docs links, navigation) needs no upstream, but the home waited
 * on each database read in turn with no bound (live streams, home stats, the hero moments), so a stalled pool held
 * the page's first byte for every read. Here those reads, Media's lists and Community's pastes never answer: the
 * home must still come back fast with its real text and links, marked partial so it fills in soon, and the docs
 * pages and their Markdown twins (files on disk) must answer as well.
 *
 *   node test/home-ssr-stalled-db.test.js
 */
const assert = require('node:assert/strict');
const crawl = require('./security-crawl');

const hang = () => new Promise(() => {});

async function run() {
    const temp = crawl.tempEnv('home-ssr-stalled-db');
    try {
        const server = await crawl.boot(temp, crawl.networkKeys(temp).env);
        const db = require('../server/db/database');
        const media = require('../server/media-client');
        const pastes = require('../server/pastes-client');
        for (const name of ['getLiveStreams', 'getHomeStats', 'getState']) db[name] = hang;
        for (const name of ['listVods', 'listClips']) media[name] = hang;
        pastes.listPastes = hang;
        require('../server/seo/pages')._clearCache();

        const started = Date.now();
        const home = await server.request('GET', '/', { timeoutMs: 6000 });
        const took = Date.now() - started;
        assert.ok(!home.timedOut, 'the home answered while the database hangs');
        assert.equal(home.status, 200);
        assert.ok(took < 4000, `the home waited ${took} ms on stalled reads`);
        const snapshot = /<div id="seo-prerender"[^>]*>([\s\S]*?)<\/main><\/div>/.exec(home.text);
        assert.ok(snapshot, 'the no-JS snapshot is in the page');
        assert.match(snapshot[1], /<nav aria-label="OpenVibe\.Live"><a href="\/">OpenVibe\.Live<\/a>[\s\S]*<a href="\/documentation">/, 'its navigation');
        assert.match(snapshot[1], /<main><h2>OpenVibe\.Live — go live from your browser, no OBS needed<\/h2>/, 'its real heading');
        assert.match(home.text, /Press Go Live and allow your camera and microphone/, 'the go-live steps');
        assert.match(home.text, /href="[^"]*\/docs\/go-live-in-your-browser"/, 'the docs link');
        assert.doesNotMatch(snapshot[1], /No one is streaming right now/, 'a stalled live read is unknown, not "no one is streaming"');
        assert.match(home.text, /<link rel="canonical" href="[^"]*\/"/, 'the home keeps its canonical');
        assert.equal(home.headers['cache-control'], 'no-store', 'guest caching is unchanged');

        for (const [path, type, text] of [
            ['/docs/whip', /text\/html/, /<h1 id="[^"]+">/],
            ['/docs/whip.md', /text\/markdown/, /^# /m],
            ['/docs/not-a-doc.md', /text\/markdown/, /# Not found/],
        ]) {
            const r = await server.request('GET', path, { timeoutMs: 6000 });
            assert.ok(!r.timedOut, `${path} answered while the database hangs`);
            assert.equal(r.status, path.includes('not-a-doc') ? 404 : 200, path);
            assert.match(r.headers['content-type'], type, path);
            assert.match(r.text, text, path);
        }
        console.log('home SSR with a stalled database: checks passed');
    } finally {
        temp.cleanup();
    }
}

run().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });

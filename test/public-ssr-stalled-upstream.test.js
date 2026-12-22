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

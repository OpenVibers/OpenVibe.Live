'use strict';
// Plan card 79 OPS-06: a channel whose database read fails is not "no such channel". _channelAccount used to swallow
// every failed read as null, so during a database outage /@name/feed.xml answered 404 (feed readers drop it), the
// /@name.md twin was not a "try again", and a channel row read without its owner's row showed a banned channel as not
// banned. Now a failed read throws main's ChannelAccountTimeout (#1832, the rule this PR was fitted to): the feed
// answers 503, the twin and the HTML page 503 "try again" (never a 500, never the app page), and a channel that is
// really missing is still not found. The page whose read failed once is not drawn again by the agent layer for shared
// caches, the account behind a name without a channel row is read once, and the popout and embed say 503, not 404.
const assert = require('assert');
const http = require('http');
const express = require('express');

console.warn = () => {};
console.error = () => {};

const db = require('../server/db/database');
const media = require('../server/media-client');
const lookups = require('../server/media-proxy/lookups');
const follows = require('../server/social/network-follows');
const links = require('../server/social/links');
const egress = require('../server/net/egress');

const CH = { id: 9, user_id: 7, username: 'alice', display_name: 'Alice', bio: 'Builds things.' };
const USER = { id: 7, username: 'alice', display_name: 'Alice', is_banned: 0 };
let down = new Set();   // the db reads that fail now
let flaky = 0;          // how many of the next reads fail, whichever they are (a database that blinks)
const SLOT = { id: 265, slug: 'cam', title: 'Cam' };
let rows = { ch: CH, user: USER, slot: SLOT };
const answer = (name, value) => async () => {
    if (down.has(name) || (flaky > 0 && flaky-- > 0)) throw new Error(`${name}: connection terminated`);
    return value();
};
db.getChannelByUsername = answer('channel', () => rows.ch);
db.getPublicChannelByUserId = answer('channel', () => rows.ch);
let userReads = 0;      // how many account reads one lookup made
const counted = (fn) => async (...a) => { userReads++; return fn(...a); };
db.getUserByUsername = counted(answer('user', () => rows.user));
db.getUserById = counted(answer('user', () => rows.user));
db.get = answer('slot', () => (rows.slot === undefined ? SLOT : rows.slot));
db.getStreamerOverview = async () => null;
db.getLiveStreamsByUserId = async () => [];
follows.followerCount = async () => 0;
links.channelSocialLinks = async () => ({ links: [] });
media.listVods = async () => ({ vods: [], total: 0 });
media.listClips = async () => ({ clips: [], total: 0 });
lookups.userPastes = async () => ({ pastes: [], total: 0 });
egress.fetchText = async () => { throw new Error('no network in this test'); };   // the embed's frame list: its fallback

const pages = require('../server/seo/pages');
const feeds = require('../server/seo/feeds');

async function serve(app, fn) {
    const server = await new Promise((ok) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => ok(s)); });
    try { return await fn(`http://127.0.0.1:${server.address().port}`); } finally { server.close(); }
}
const outage = async (names, fn) => { down = new Set(names); try { return await fn(); } finally { down = new Set(); } };

(async () => {
    // 1. The account lookup: a failed read rejects, an empty answer is null.
    assert.strictEqual((await pages._channelAccount('alice')).userId, 7, 'the channel answers');
    for (const names of [['channel'], ['user'], ['channel', 'user']]) {
        await outage(names, async () => {
            await assert.rejects(pages._channelAccount('alice'), (e) => e instanceof pages.ChannelAccountTimeout && e.status === 503, `${names} read failed: not "not found"`);
            await assert.rejects(pages._channelAccount('alice', { userId: 7, username: 'alice' }), pages.ChannelAccountTimeout, `${names} failed for the guarded identity too`);
        });
    }
    // The channel row came back but its owner's row did not: the page must not be drawn as "not banned".
    rows = { ch: CH, user: { ...USER, is_banned: 1 } };
    assert.strictEqual((await pages._channelAccount('alice')).banned, true);
    await outage(['user'], () => assert.rejects(pages._channelAccount('alice'), pages.ChannelAccountTimeout));
    const banned = await pages._pageMeta('/@alice');
    assert.ok(/suspended/.test(banned.snapshot) && banned.robots === 'noindex,follow', 'a banned channel says so and is not indexed');
    await outage(['user'], () => assert.rejects(pages._pageMeta('/@alice'), pages.ChannelAccountTimeout, 'never drawn as not banned while its ban cannot be read'));
    // Missing for real: still null (no channel, no account), and an account without a channel still has a page.
    rows = { ch: null, user: null };
    assert.strictEqual(await pages._channelAccount('nobody'), null);
    rows = { ch: null, user: USER };
    userReads = 0;
    assert.strictEqual((await pages._channelAccount('alice')).username, 'alice');
    assert.strictEqual(userReads, 1, 'no channel row: the account is read once, by its name, not again by its id');
    rows = { ch: CH, user: USER };

    // 2. The channel feed: 503 with Retry-After while the database fails, 404 only when there is no channel.
    const feedApp = express();
    feeds.register(feedApp);
    await serve(feedApp, async (base) => {
        assert.strictEqual((await fetch(`${base}/@alice/feed.xml`)).status, 200);
        await outage(['channel'], async () => {
            for (const path of ['/@alice/feed.xml', '/@alice/feed.atom?section=clips']) {
                const r = await fetch(base + path);
                assert.deepStrictEqual([r.status, r.headers.get('retry-after'), r.headers.get('cache-control')], [503, '60', 'no-store'], `${path} during an outage`);
            }
        });
        rows = { ch: null, user: null };
        assert.strictEqual((await fetch(`${base}/@alice/feed.xml`)).status, 404, 'no channel: not found');
        rows = { ch: CH, user: USER };
    });

    // 3. Mounted in server/index.js's order: the SEO renderer, the agent layer, the app page, the error handler.
    const app = express();
    app.use(pages.middleware);
    require('../server/agent-pages').mount(app);
    app.get('*', (req, res) => res.status(200).type('html').send('<!doctype html><title>app page</title>'));
    app.use((err, req, res, _next) => res.status(500).json({ error: 'Internal server error' }));
    await serve(app, async (base) => {
        const twin = await fetch(`${base}/@alice.md`);
        assert.strictEqual(twin.status, 200, 'the twin answers');
        assert.match(await twin.text(), /Alice/);
        await outage(['channel'], async () => {
            for (const path of ['/@alice.md', '/@alice?format=markdown']) {
                const r = await fetch(base + path);
                const text = await r.text();
                assert.deepStrictEqual([r.status, r.headers.get('retry-after'), r.headers.get('cache-control')], [503, '30', 'no-store'], `${path} during an outage`);
                assert.match(r.headers.get('content-type'), /^text\/markdown/);
                assert.match(text, /could not be loaded just now/);
            }
            // Main's rule (#1832): the HTML page is the "Try again" page, 503, never the app page and never a 500.
            const page = await fetch(`${base}/@alice`, { headers: { accept: 'text/html' } });
            const html = await page.text();
            assert.deepStrictEqual([page.status, page.headers.get('retry-after'), page.headers.get('cache-control'), /app page/.test(html)], [503, '30', 'no-store', false], 'the HTML page during an outage');
            assert.match(html, /Try again in a moment/);
            const negotiated = await fetch(`${base}/@alice`, { headers: { accept: 'text/markdown' } });
            assert.strictEqual(negotiated.status, 503, 'a twin asked for by Accept is a 503 too');
        });
    });
    // 4. One failed read, then the database answers again: the SEO renderer's read failed, so the page is the 503
    // "try again". The agent layer must not read it again and send the channel page itself as `public, max-age=300` (a
    // shared cache would keep a page the renderer makes no-store: rename and revocation safety).
    const guarded = express();
    guarded.use((req, res, next) => { req.liveLocalProfile = true; next(); });   // what channelGuard sets for /@name
    guarded.use(pages.middleware);
    require('../server/agent-pages').mount(guarded);
    guarded.get('*', (req, res) => res.status(200).set('Cache-Control', 'no-cache').type('html').send('<!doctype html><title>app page</title>'));
    guarded.use((err, req, res, _next) => res.status(500).json({ error: 'Internal server error' }));
    await serve(guarded, async (base) => {
        const healthy = await fetch(`${base}/@alice`);
        assert.deepStrictEqual([healthy.status, healthy.headers.get('cache-control')], [200, 'no-store'], 'the renderer\'s page is no-store');
        for (const path of ['/@alice', '/@alice?section=clips']) {
            flaky = 1;
            const r = await fetch(base + path);
            const text = await r.text();
            flaky = 0;
            assert.deepStrictEqual([r.status, r.headers.get('cache-control'), /Try again in a moment/.test(text)], [503, 'no-store', true], `${path} after one failed read: "try again", not a page drawn again for shared caches`);
        }
    });

    // 5. The popout and the embed decide the same thing (does this channel exist): a failed read is 503, not 404.
    const embed = express();
    const channelEmbed = require('../server/streaming/channel-embed');
    embed.get('/embed/:username', channelEmbed.page);
    embed.get(['/@:username/popout', '/@:username/:slot/popout'], channelEmbed.popout);
    await serve(embed, async (base) => {
        const paths = ['/@alice/popout', '/@alice/cam/popout', '/@alice/265/popout', '/embed/alice'];
        for (const path of paths) assert.strictEqual((await fetch(base + path)).status, 200, `${path} answers`);
        const unavailable = async (path, why) => {
            const r = await fetch(base + path);
            assert.deepStrictEqual([r.status, r.headers.get('retry-after'), r.headers.get('cache-control')], [503, '30', 'no-store'], `${path}: ${why}`);
            assert.match(await r.text(), /could not be read just now/);
        };
        await outage(['user'], async () => {
            for (const path of paths.filter((x) => x.endsWith('/popout'))) await unavailable(path, 'the account read failed');
            assert.strictEqual((await fetch(`${base}/embed/alice`)).status, 200, 'the embed\'s channel read answered');
        });
        await outage(['channel', 'user'], () => unavailable('/embed/alice', 'both reads failed'));
        rows = { ch: null, user: USER };
        await outage(['user'], () => unavailable('/embed/alice', 'no channel row yet and the account read failed'));
        rows = { ch: CH, user: USER };
        await outage(['slot'], async () => {
            await unavailable('/@alice/cam/popout', 'the slot read failed');
            assert.strictEqual((await fetch(`${base}/@alice/popout`)).status, 200, 'the channel popout reads no slot');
        });
        // The channel read alone failed but the account answered: the embed still has its channel.
        await outage(['channel'], async () => assert.strictEqual((await fetch(`${base}/embed/alice`)).status, 200));
        // Missing for real is still 404: no account, no slot, and no account behind a failed channel read.
        rows = { ch: null, user: null, slot: null };
        for (const path of paths) assert.strictEqual((await fetch(base + path)).status, 404, `${path}: no such channel`);
        await outage(['channel'], async () => assert.strictEqual((await fetch(`${base}/embed/alice`)).status, 404, 'the account read answered: not found'));
        rows = { ch: CH, user: USER, slot: null };
        assert.strictEqual((await fetch(`${base}/@alice/nope/popout`)).status, 404, 'no such slot');
        // Main's rule (#1888) still holds with this one: a named unlisted slot opens by its name only, and its number
        // (it counts up) is "not found"; a failed slot read is 503 whichever way it was asked, so it tells nothing.
        rows = { ch: CH, user: USER, slot: { ...SLOT, unlisted: true } };
        assert.strictEqual((await fetch(`${base}/@alice/cam/popout`)).status, 200, 'an unlisted slot opens by its name');
        assert.strictEqual((await fetch(`${base}/@alice/265/popout`)).status, 404, 'a named unlisted slot never opens by its number');
        await outage(['slot'], async () => {
            await unavailable('/@alice/cam/popout', 'the unlisted slot read failed');
            await unavailable('/@alice/265/popout', 'the slot read failed, asked by number');
        });
        rows = { ch: CH, user: USER, slot: SLOT };
    });
    console.log('channel read failure: ok');
})().catch((e) => { console.error = process.stderr.write.bind(process.stderr); console.error(e && e.stack || e); process.exit(1); });

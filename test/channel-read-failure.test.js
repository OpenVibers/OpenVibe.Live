'use strict';
// Plan card 79 OPS-06: a channel whose database read fails is not "no such channel". _channelAccount used to swallow
// every failed read as null, so during a database outage /@name/feed.xml answered 404 (feed readers drop it), the
// /@name.md twin was not a "try again", and a channel row read without its owner's row showed a banned channel as not
// banned. Now a failed read throws ChannelReadError: the feed answers 503, the named twin 503, the HTML page still
// goes on to the app page (never a 500), and a channel that is really missing is still not found.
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

const CH = { id: 9, user_id: 7, username: 'alice', display_name: 'Alice', bio: 'Builds things.' };
const USER = { id: 7, username: 'alice', display_name: 'Alice', is_banned: 0 };
let down = new Set();   // the db reads that fail now
let rows = { ch: CH, user: USER };
const answer = (name, value) => async () => { if (down.has(name)) throw new Error(`${name}: connection terminated`); return value(); };
db.getChannelByUsername = answer('channel', () => rows.ch);
db.getPublicChannelByUserId = answer('channel', () => rows.ch);
db.getUserByUsername = answer('user', () => rows.user);
db.getUserById = answer('user', () => rows.user);
db.getStreamerOverview = async () => null;
db.getLiveStreamsByUserId = async () => [];
follows.followerCount = async () => 0;
links.channelSocialLinks = async () => ({ links: [] });
media.listVods = async () => ({ vods: [], total: 0 });
media.listClips = async () => ({ clips: [], total: 0 });
lookups.userPastes = async () => ({ pastes: [], total: 0 });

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
            await assert.rejects(pages._channelAccount('alice'), (e) => e instanceof pages.ChannelReadError && e.status === 503, `${names} read failed: not "not found"`);
            await assert.rejects(pages._channelAccount('alice', { userId: 7, username: 'alice' }), pages.ChannelReadError, `${names} failed for the guarded identity too`);
        });
    }
    // The channel row came back but its owner's row did not: the page must not be drawn as "not banned".
    rows = { ch: CH, user: { ...USER, is_banned: 1 } };
    assert.strictEqual((await pages._channelAccount('alice')).banned, true);
    await outage(['user'], () => assert.rejects(pages._channelAccount('alice'), pages.ChannelReadError));
    const banned = await pages._pageMeta('/@alice');
    assert.ok(/suspended/.test(banned.snapshot) && banned.robots === 'noindex,follow', 'a banned channel says so and is not indexed');
    await outage(['user'], () => assert.rejects(pages._pageMeta('/@alice'), pages.ChannelReadError, 'never drawn as not banned while its ban cannot be read'));
    // Missing for real: still null (no channel, no account), and an account without a channel still has a page.
    rows = { ch: null, user: null };
    assert.strictEqual(await pages._channelAccount('nobody'), null);
    rows = { ch: null, user: USER };
    assert.strictEqual((await pages._channelAccount('alice')).username, 'alice');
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
                assert.match(text, /could not be read just now/);
            }
            const page = await fetch(`${base}/@alice`, { headers: { accept: 'text/html' } });
            assert.deepStrictEqual([page.status, /app page/.test(await page.text())], [200, true], 'the HTML page goes on to the app page, never a 500');
            const negotiated = await fetch(`${base}/@alice`, { headers: { accept: 'text/markdown' } });
            assert.strictEqual(negotiated.status, 200, 'a page asked for by Accept alone stays the page');
        });
    });
    console.log('channel read failure: ok');
})().catch((e) => { console.error = process.stderr.write.bind(process.stderr); console.error(e && e.stack || e); process.exit(1); });

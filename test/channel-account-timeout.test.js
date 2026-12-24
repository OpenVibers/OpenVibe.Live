/**
 * Plan 79 OPS-06: a stalled database gets a fast 503 on /@user, not a held page.
 *
 * The routes are mounted in server/index.js order (the identity guard, the channel feeds, the SEO renderer, the agent
 * layer and the SPA fallback) with the database reads stubbed so each one can be made to hang. Checked:
 *   - the channel row (db.getChannelByUsername) or the account (db.getUserById) hanging: the page, its section pages,
 *     two requests at once, its Markdown twins, a HEAD and its feed all answer 503 within the account time limit, with
 *     Retry-After and no-store; the page keeps the navigation and a "Try again" link to the same address, noindex;
 *   - the guard's own read of the account hanging: the guard's 503 within its limit, no identity, no redirect;
 *   - the account read failing with an error is the same 503 (page, section, twin, feed), never "not found", and a
 *     banned account whose read failed never shows its feed or sections;
 *   - a channel slot page (/@alice/<slot>, the SPA fallback): the same 503 in time; its canonical read hanging costs
 *     only the canonical;
 *   - with LIVE_AI_TRAINING_SIGNALS on, the owner's Network subject read (#1878) hanging: the page, its twin and a slot
 *     page answer in time and say noai, as a failed read does;
 *   - a late answer after the 503 changes nothing and is not cached; a working database, and a channel that does
 *     not exist, answer as before (200 page, 404).
 *
 *   node test/channel-account-timeout.test.js
 */
'use strict';
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
delete process.env.LIVE_NETWORK_HANDLES;
delete process.env.LIVE_LEGACY_PROFILE_STRICT;
delete process.env.NETWORK_USERNAME_ENABLED;
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};
console.error = () => {};
const crashes = [];
process.on('unhandledRejection', (e) => crashes.push(e));
process.on('uncaughtException', (e) => crashes.push(e));

const express = require('express');
const db = require('../server/db/database');
const auth = require('../server/auth/auth');
auth.optionalAuth = (req, res, next) => next();

// The database: Alice exists. `stall` names the read that never answers on its own; `held` keeps them to answer late.
const ALICE_CH = { user_id: 7, username: 'alice', display_name: 'Alice', bio: 'Paints live.' };
const ALICE = { id: 7, username: 'alice', display_name: 'Alice', is_banned: 0 };
const LOCAL_ROW = { is_banned: 0, deleted_at: null, subject_id: null, service_user_id: null, banned: null, projected: null,
    projected_id: null, other_owner: false, other_link: false, unlinked_projection: false };
let stall = null;
let fail = null;      // names the read that answers with an error (a database that refuses, not one that stalls)
let banned = false;   // Alice's account is banned
const held = [];
const reads = { channel: 0, user: 0 };
const answer = (name, value) => (fail === name ? Promise.reject(new Error('connect ECONNREFUSED'))
    : stall === name ? new Promise((resolve) => held.push(() => resolve(value))) : Promise.resolve(value));
db.getChannelByUsername = async (u) => { reads.channel++; return answer('channel', u.toLowerCase() === 'alice' ? ALICE_CH : null); };
db.getUserByUsername = async (u) => answer('byName', u.toLowerCase() === 'alice' ? ALICE : null);
db.getUserById = async (id) => { reads.user++; return answer('user', id === 7 ? { ...ALICE, is_banned: banned ? 1 : 0 } : null); };
db.getPublicChannelByUserId = async () => null;
db.getStreamerOverview = async () => null;
db.getLiveStreamsByUserId = async () => [];
db.all = async (sql, [key]) => answer('guard', key === 'alice' ? [LOCAL_ROW] : []);
db.get = async () => null;
const late = async () => { stall = null; fail = null; banned = false; held.splice(0).forEach((go) => go()); await new Promise((r) => setTimeout(r, 50)); };

// Upstreams other than the database answer at once (empty).
require('../server/net/network-json')._setNetwork({ async json() { throw Object.assign(new Error('not found'), { status: 404 }); } });
const media = require('../server/media-client');
media.listVods = async () => ({ vods: [], total: 0 });
media.listClips = async () => ({ clips: [], total: 0 });
require('../server/media-proxy/lookups').userPastes = async () => ({ pastes: [], total: 0 });
require('../server/social/network-follows').followerCount = async () => 0;
require('../server/social/links').channelSocialLinks = async () => ({ links: [] });

const pages = require('../server/seo/pages');
const app = express();
app.use(require('../server/auth/usernames').channelGuard);
require('../server/seo/feeds').register(app);
app.use(pages.middleware);
require('../server/agent-pages').mount(app);
const sendShell = require('../server/web/shell').createSendShell({ shellHtml: pages.shellHtml, sendDocument: () => false, assets: require('../server/web/assets') });
app.get('*', require('../server/web/page-status').spaFallback((res, urlPath) => sendShell(res, urlPath)));
app.use((err, req, res, _next) => res.status(500).json({ error: 'Internal server error' }));

let base;
async function get(path, { method = 'GET', accept = 'text/html' } = {}) {
    const t = Date.now();
    // A request the server holds fails here after 8 s instead of hanging the test.
    const r = await fetch(base + path, { method, redirect: 'manual', headers: { accept }, signal: AbortSignal.timeout(8000) });
    return { status: r.status, headers: r.headers, body: await r.text(), ms: Date.now() - t };
}
function unavailable(r, what, { limit = 2500, type = /text\/html/ } = {}) {
    assert.strictEqual(r.status, 503, `${what}: status ${r.status}`);
    assert(r.ms < limit, `${what}: answered in ${r.ms} ms`);
    assert.strictEqual(r.headers.get('cache-control'), 'no-store', what);
    assert(Number(r.headers.get('retry-after')) > 0, `${what}: Retry-After`);
    assert.match(r.headers.get('content-type') || '', type, what);
}

let passed = 0;
async function check(name, fn) {
    pages._clearCache();
    require('../server/web/page-status').clearCache();
    try { await fn(); } finally { await late(); }
    passed++;
    quiet('  ok -', name);
}

(async () => {
    const srv = http.createServer(app);
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${srv.address().port}`;
    try {
        await check('a working database: the channel page as before', async () => {
            const r = await get('/@alice');
            assert.strictEqual(r.status, 200);
            assert.match(r.body, /<title>Alice \(@alice\) — OpenVibe\.Live<\/title>/);
            assert.match(r.body, /Paints live/);
        });

        await check('the channel row hangs: the page is a 503 in time, with the navigation and "Try again"', async () => {
            stall = 'channel';
            const r = await get('/@alice?section=clips&page=2');
            unavailable(r, '/@alice?section=clips');
            assert.match(r.body, /<title>Try again in a moment — OpenVibe\.Live<\/title>/);
            assert.match(r.body, /<meta name="robots" content="noindex">/);
            assert.match(r.body, /<nav aria-label="OpenVibe\.Live"><a href="\/">OpenVibe\.Live<\/a>/);
            assert.match(r.body, /<h1 id="ch-display-name-offline">Try again in a moment<\/h1>/);
            assert.match(r.body, /<main><h2>Try again in a moment<\/h2><p>This page could not be loaded just now\.<\/p>/);
            assert.match(r.body, /<a href="\/@alice\?section=clips&amp;page=2">Try again<\/a>/);
            assert.doesNotMatch(r.body, /rel="canonical"/);
            assert.doesNotMatch(r.body, /Paints live/);
        });

        await check('two requests at once while the account hangs: both 503 in time', async () => {
            stall = 'user';
            const [a, b] = await Promise.all([get('/@alice'), get('/@alice')]);
            unavailable(a, 'first');
            unavailable(b, 'second');
        });

        await check('the late answer after the 503 is not cached: the next request reads again', async () => {
            stall = 'channel';
            unavailable(await get('/@alice'), '/@alice');
            await late();
            assert.strictEqual(crashes.length, 0, String(crashes[0]));
            const before = reads.channel;
            const r = await get('/@alice');
            assert.strictEqual(r.status, 200);
            assert.match(r.body, /Paints live/);
            assert(reads.channel > before, 'read again');
        });

        await check('the twins, a HEAD and the feed: 503 in time, never a 404, a 500 or a held request', async () => {
            stall = 'channel';
            unavailable(await get('/@alice.md'), '/@alice.md', { type: /text\/markdown/ });
            const fmt = await get('/@alice?format=markdown');
            unavailable(fmt, '?format=markdown', { type: /text\/markdown/ });
            assert.match(fmt.body, /^# Try again in a moment/);
            unavailable(await get('/@alice', { accept: 'text/markdown' }), 'Accept: text/markdown', { type: /text\/markdown/ });
            unavailable(await get('/@alice', { method: 'HEAD' }), 'HEAD /@alice');
            unavailable(await get('/@alice/feed.xml'), '/@alice/feed.xml', { type: /text\/plain/ });
        });

        await check("the guard's own account read hangs: its 503 in time, no identity and no redirect", async () => {
            stall = 'guard';
            const r = await get('/@alice');
            unavailable(r, 'guard', { limit: 4000, type: /text\/plain/ });
            assert(r.ms >= 2500, `waited ${r.ms} ms, the guard's limit is 3 s`);
            assert.strictEqual(r.body, 'Channel temporarily unavailable');
            assert.strictEqual(r.headers.get('location'), null);
        });

        await check('the account read fails (an error, not a stall): 503 "try again", never "not found"', async () => {
            fail = 'channel';
            const page = await get('/@alice');
            unavailable(page, 'page');
            assert.match(page.body, /<title>Try again in a moment — OpenVibe\.Live<\/title>/);
            unavailable(await get('/@alice?section=videos'), 'section');
            unavailable(await get('/@alice.md'), 'twin', { type: /text\/markdown/ });
            unavailable(await get('/@alice/feed.xml'), 'feed', { type: /text\/plain/ });
        });

        await check("a banned account's read fails while its channel row answers: never its feed or sections", async () => {
            banned = true;
            fail = 'user';
            unavailable(await get('/@alice/feed.xml'), 'feed', { type: /text\/plain/ });
            const section = await get('/@alice?section=videos');
            unavailable(section, 'section');
            assert.doesNotMatch(section.body, /Alice · Videos/);
        });

        await check('a channel slot page (/@alice/<slot>): a hanging or failing account read is a 503 in time', async () => {
            stall = 'channel';
            const r = await get('/@alice/main');
            unavailable(r, '/@alice/main', { limit: 4000 });
            assert.match(r.body, /<title>Try again in a moment — OpenVibe\.Live<\/title>/);
            assert.match(r.body, /<a href="\/@alice\/main">Try again<\/a>/);
            await late();
            fail = 'channel';
            unavailable(await get('/@alice/main'), 'failing', { limit: 4000 });
        });

        await check("a channel slot page: its canonical read hangs, the page answers in time without one", async () => {
            stall = 'byName';
            const r = await get('/@alice/main');
            assert.strictEqual(r.status, 200);
            assert(r.ms < 2500, `answered in ${r.ms} ms`);
            assert.doesNotMatch(r.body, /rel="canonical"/);
            await late();
            assert.match((await get('/@alice/main')).body, /<link rel="canonical" href="[^"]*\/@alice">/);
        });

        await check("the AI training switch on: its owner read hangs, the page, its twin and a slot page answer in time and say no", async () => {
            // main's #1878 reads the owner's Network subject (linked_accounts) after the account; that read is a database
            // read too. One that does not answer in ACCOUNT_WAIT_MS counts as failed: the page answers and says noai.
            const sync = require('../server/auth/identity-sync');
            const real = sync.subjectOf;
            sync.subjectOf = async () => answer('subject', 'usr_01HZZZZZZZZZZZZZZZZZZZZZZZ');
            process.env.LIVE_AI_TRAINING_SIGNALS = 'on';
            try {
                stall = 'subject';
                const page = await get('/@alice');
                assert.strictEqual(page.status, 200, `/@alice: status ${page.status}`);
                assert(page.ms < 2500, `/@alice: answered in ${page.ms} ms`);
                assert.match(page.body, /Paints live/);
                assert.match(page.body, /<meta name="robots" content="[^"]*noai, noimageai/);
                assert.match(page.headers.get('x-robots-tag') || '', /noai/);
                pages._clearCache();
                const twin = await get('/@alice.md');
                assert.strictEqual(twin.status, 200, `/@alice.md: status ${twin.status}`);
                assert(twin.ms < 2500, `/@alice.md: answered in ${twin.ms} ms`);
                const slot = await get('/@alice/main');
                assert.strictEqual(slot.status, 200, `/@alice/main: status ${slot.status}`);
                assert(slot.ms < 2500, `/@alice/main: answered in ${slot.ms} ms`);
                assert.match(slot.body, /<link rel="canonical" href="[^"]*\/@alice">/);
                assert.match(slot.body, /noai, noimageai/);
            } finally {
                delete process.env.LIVE_AI_TRAINING_SIGNALS;
                sync.subjectOf = real;
            }
        });

        await check('a channel that does not exist is still a 404', async () => {
            const r = await get('/@nobodyhere');
            assert.strictEqual(r.status, 404);
            assert.strictEqual(r.body, 'Channel not found');   // the guard's answer, as before
        });

        assert.strictEqual(crashes.length, 0, String(crashes[0]));
        quiet(`channel-account-timeout: ${passed} checks passed`);
    } finally {
        srv.close();
    }
    process.exit(0);
})().catch((e) => { quiet(e); process.exit(1); });

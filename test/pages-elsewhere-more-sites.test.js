'use strict';
/**
 * The title kept on Twitch, YouTube and Kick (server/profiles-elsewhere/twitch.js, youtube.js, kick.js;
 * docs/restreaming.md#the-title-on-twitch-youtube-and-kick).
 *
 * Against stubs of the three APIs that answer as their documentation says (never a real site): Twitch PATCH
 * /helix/channels (title at most 140, 400 past it) and PUT /helix/users (user:edit), YouTube liveBroadcasts.list and
 * .update (update needs scheduledStartTime; 400 invalidTitle on < or >), Kick PATCH /public/v1/channels (channel:write).
 *
 *  - Off to begin with: a saved title reaches no site until Keep title is on for that destination.
 *  - Keep title on a link without the scope saves the switch, answers relink_url and puts Link again on the row;
 *    the next sign-in asks for that scope and keeps those already given; no write is tried without it.
 *  - Each site alone: one failing leaves the others written, and each row says its own site's answer.
 *  - YouTube: an expired token is refreshed (once) before the call; the live broadcast is changed with its
 *    scheduledStartTime sent back; no broadcast is not an error; < or > is refused in our words before any write.
 *  - Twitch: a title past 140 is cut; a category is looked up by name; the description needs user:edit (403 with
 *    needs_scope and relink_url) and is written once given.
 *  - Another person's slot is 403 with no call; no token is in a log line, an answer or a row.
 *  - Only the owner's own title goes there: one staff set on the slot reaches no site (keepTitle by).
 *  - A save with one field refused changes nothing there (an unknown category sends no title with it); one that
 *    changed a field before another was refused keeps what stood there, and Take back puts it back.
 *  - YouTube: versions are kept per broadcast, and a save or take-back names the broadcast it was shown (page_ref):
 *    without it, or once that broadcast is gone, it is 409 page-moved and the next broadcast is not written.
 *  - The page's answer names the fields the link lacks a permission for (missing, relink_url) and what the site has
 *    no API for (no_api); each linked destination says it has a page to open (page_there).
 *
 * Fails on main (no twitch.js, youtube.js, kick.js, no keep_title); on 946a1bda: a staff title went out, a title with an
 * unknown category was sent, the changed title was not kept, and a YouTube save wrote over the next broadcast.
 *   ov test test/pages-elsewhere-more-sites.test.js
 */
process.env.NODE_ENV = 'test';
const assert = require('assert');
const http = require('http');
const express = require('express');

const quiet = console.log;
const logged = [];
for (const k of ['log', 'warn', 'error', 'info']) console[k] = (...a) => { logged.push(a.map(String).join(' ')); };

const TW = 'tw-access-SECRET-1', YT_OLD = 'yt-access-OLD-2', YT_NEW = 'yt-access-NEW-3', YT_REFRESH = 'yt-refresh-SECRET-4', KICK = 'kick-access-SECRET-5';
const SECRETS = [TW, YT_OLD, YT_NEW, YT_REFRESH, KICK];

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
auth.requireAuth = async (req, res, next) => {
    const id = Number(req.headers['x-test-user'] || 0);
    const u = id ? await db.getUserById(id) : null;
    if (!u) return res.status(401).json({ error: 'Authentication required' });
    req.user = u; next();
};
auth.optionalAuth = async (req, res, next) => { next(); };

// ── The stubs ──────────────────────────────────────────────────────────────────────
const site = {
    twitch: { title: 'Old twitch', game: { id: '509658', name: 'Just Chatting' }, description: 'Old bio' },
    youtube: { broadcasts: { active: [{ id: 'b1', snippet: { title: 'Old yt', description: 'Old desc', scheduledStartTime: '2026-12-28T20:00:00Z' } }], upcoming: [] } },
    kick: { stream_title: 'Old kick', category: { id: 15, name: 'Just Chatting' } },
};
const calls = [];
let twitchDown = false;
const res = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, statusText: String(status), text: async () => (body == null ? '' : JSON.stringify(body)), json: async () => body });
const bearer = (o) => String(o.headers?.Authorization || '').replace(/^Bearer /, '');
global.fetch = async (url, opts = {}) => {
    const u = new URL(String(url));
    const method = String(opts.method || 'GET').toUpperCase();
    const body = opts.body && typeof opts.body === 'string' && opts.body.startsWith('{') ? JSON.parse(opts.body) : opts.body;
    calls.push({ method, url: String(url), body, token: bearer(opts) });
    if (u.host === 'oauth2.googleapis.com') {
        assert.strictEqual(new URLSearchParams(opts.body).get('refresh_token'), YT_REFRESH);
        return res({ access_token: YT_NEW, expires_in: 3600, scope: 'https://www.googleapis.com/auth/youtube' });
    }
    if (u.host === 'api.twitch.tv') {
        if (bearer(opts) !== TW || opts.headers['Client-Id'] !== 'tw-client') return res({ message: 'Invalid OAuth token' }, 401);
        if (twitchDown) return res({ message: 'Internal Server Error' }, 500);
        if (u.pathname === '/helix/channels' && method === 'GET') return res({ data: [{ broadcaster_id: '777', title: site.twitch.title, game_id: site.twitch.game.id, game_name: site.twitch.game.name }] });
        if (u.pathname === '/helix/channels' && method === 'PATCH') {
            assert.strictEqual(u.searchParams.get('broadcaster_id'), '777');
            if (body.title !== undefined && [...body.title].length > 140) return res({ message: 'Title exceeds the 140 character limit.' }, 400);
            if (body.title !== undefined) site.twitch.title = body.title;
            if (body.game_id !== undefined) site.twitch.game = { id: body.game_id, name: 'Just Chatting' };
            return res(null, 204);
        }
        if (u.pathname === '/helix/games') return res({ data: /^just chatting$/i.test(u.searchParams.get('name')) ? [{ id: '509658', name: 'Just Chatting' }] : [] });
        if (u.pathname === '/helix/users' && method === 'GET') return res({ data: [{ id: '777', description: site.twitch.description }] });
        if (u.pathname === '/helix/users' && method === 'PUT' && /REFUSE/.test(u.searchParams.get('description'))) return res({ message: 'description is not allowed' }, 400);
        if (u.pathname === '/helix/users' && method === 'PUT') { site.twitch.description = u.searchParams.get('description'); return res({ data: [{ id: '777', description: site.twitch.description }] }); }
    }
    if (u.host === 'youtube.googleapis.com') {
        if (bearer(opts) !== YT_NEW) return res({ error: { message: 'Invalid Credentials' } }, 401);
        if (method === 'GET') return res({ items: site.youtube.broadcasts[u.searchParams.get('broadcastStatus')] || [] });
        if (method === 'PUT') {
            const b = Object.values(site.youtube.broadcasts).flat().find(x => x.id === body.id);
            if (!body.snippet.scheduledStartTime) return res({ error: { message: 'scheduledStartTime is required', errors: [{ reason: 'invalidScheduledStartTime' }] } }, 400);
            if (/[<>]/.test(body.snippet.title || '')) return res({ error: { message: 'Invalid title', errors: [{ reason: 'invalidTitle' }] } }, 400);
            Object.assign(b.snippet, body.snippet);
            return res(b);
        }
    }
    if (u.host === 'api.kick.com') {
        if (bearer(opts) !== KICK) return res({ message: 'Unauthorized' }, 401);
        if (u.pathname === '/public/v1/channels' && method === 'GET') return res({ data: [{ slug: 'alex', stream_title: site.kick.stream_title, category: site.kick.category }] });
        if (u.pathname === '/public/v1/channels' && method === 'PATCH') {
            if (body.stream_title !== undefined && /BANNED/.test(body.stream_title)) return res({ message: 'stream title is not allowed' }, 400);
            if (body.stream_title !== undefined) site.kick.stream_title = body.stream_title;
            if (body.category_id !== undefined) site.kick.category = { id: body.category_id, name: 'Just Chatting' };
            return res(null, 204);
        }
        if (u.pathname === '/public/v2/categories') return res({ data: [{ id: 15, name: 'Just Chatting' }], pagination: { next_cursor: '' } });
    }
    throw new Error(`unexpected fetch ${method} ${url}`);
};
const sent = (host, method) => calls.filter(c => c.url.includes(host) && c.method === method);

(async () => {
await db.initDb();
const raw = db.getDb();
await db.setSetting('twitch_client_id', 'tw-client'); await db.setSetting('twitch_client_secret', 'tw-secret');
await db.setSetting('google_client_id', 'g-client'); await db.setSetting('google_client_secret', 'g-secret');
await db.setSetting('kick_client_id', 'k-client'); await db.setSetting('kick_client_secret', 'k-secret');
const pages = require('../server/profiles-elsewhere');
const oauth = require('../server/integrations/platform-oauth');
let now = 1e12;
pages._setClock(() => now);
const later = () => { now += pages.GAP_MS + 1; };   // one save a minute per account (the title mirror is outside it)

const addUser = async (id, name) => await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, 'x', 'streamer')`).run(id, name, name, `${name}@x`);
await addUser(1, 'alex');
await addUser(2, 'sam');
const slotId = Number((await raw.prepare('INSERT INTO managed_streams (user_id, slug, title, stream_key) VALUES (1, ?, ?, ?) RETURNING id').run('show', 'show', 'k-1')).lastInsertRowid);
const slot = await db.getManagedStreamById(slotId);
const far = Date.now() + 3600e3;
const link = async (platform, fields) => db.upsertPlatformConnection(1, platform, { platform_user_id: '777', platform_username: 'alex', channel_url: null, ...fields });
const tw = await link('twitch', { access_token: TW, refresh_token: null, token_expires_at: far, scope: 'channel:read:stream_key channel:manage:broadcast' });
const yt = await link('youtube', { access_token: YT_OLD, refresh_token: YT_REFRESH, token_expires_at: Date.now() - 1000, scope: 'https://www.googleapis.com/auth/youtube' });
const kk = await link('kick', { access_token: KICK, refresh_token: null, token_expires_at: far, scope: 'user:read channel:read streamkey:read' });
const dest = {};
for (const [platform, conn] of [['twitch', tw], ['youtube', yt], ['kick', kk]]) {
    dest[platform] = (await db.createRestreamDestination(1, { managed_stream_id: slotId, platform, name: platform, server_url: 'rtmps://x.example/app', stream_key: 'sk', connection_id: conn.id })).id;
}
const row = async (platform) => db.getRestreamDestinationById(dest[platform]);
const own = { by: 1 };   // the slot's owner set the title (routes.js PUT /managed/:id, Auto title)

// ── Off to begin with ──────────────────────────────────────────────────────────────
assert.deepStrictEqual(await pages.keepTitle(slot, 'First title', own), [], 'no site is sent a title until Keep title is on');
assert.strictEqual(calls.length, 0, 'not one call to any site');
for (const p of ['twitch', 'youtube', 'kick']) assert.strictEqual(Number((await row(p)).keep_title), 0);

// ── The routes ─────────────────────────────────────────────────────────────────────
process.env.LIVE_PAGES_ELSEWHERE = '1';
const app = express();
app.use(express.json());
app.use('/api/restream', require('../server/streaming/restream-routes'));
app.use('/api/streams', require('../server/profiles-elsewhere/routes'));
const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const base = `http://127.0.0.1:${server.address().port}`;
const answers = [];
const call = (method, path, user, body) => new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : '';
    const req = http.request(`${base}${path}`, { method, headers: { 'content-type': 'application/json', 'x-test-user': String(user), 'content-length': Buffer.byteLength(data) } }, (r) => {
        let text = '';
        r.on('data', c => { text += c; });
        r.on('end', () => { answers.push(text); let json = {}; try { json = JSON.parse(text || '{}'); } catch { /* a redirect */ } resolve({ status: r.statusCode, json, location: r.headers.location }); });
    });
    req.on('error', reject);
    req.end(data);
});

let r = await call('PUT', `/api/restream/destinations/${dest.twitch}`, 1, { keep_title: true });
assert.strictEqual(r.status, 200);
assert.strictEqual(r.json.destination.keep_title, true);
assert.strictEqual(r.json.relink_url, undefined, 'Twitch already has channel:manage:broadcast: nothing to ask');
r = await call('PUT', `/api/restream/destinations/${dest.youtube}`, 1, { keep_title: true });
assert.strictEqual(r.json.relink_url, undefined, 'every YouTube link has the youtube scope');
r = await call('PUT', `/api/restream/destinations/${dest.kick}`, 1, { keep_title: true });
assert.strictEqual(r.json.destination.keep_title, true, 'the switch is saved without the scope');
assert.ok(/\/api\/restream\/oauth\/kick\/start\?managed_stream_id=\d+&scope=channel%3Awrite$/.test(r.json.relink_url), r.json.relink_url);
assert.strictEqual(r.json.destination.page_relink_scope, 'channel:write', 'the row offers Link again');
assert.ok(/Kick needs one more permission/.test(r.json.destination.page_error));
assert.strictEqual(calls.length, 0, 'switching on calls no site');
r = await call('PUT', `/api/restream/destinations/${dest.twitch}`, 2, { keep_title: true });
assert.strictEqual(r.status, 404, "another person's destination");

// The next sign-in asks for the scope and keeps the ones given (Twitch: user:edit asked, channel:manage:broadcast kept).
r = await call('GET', `/api/restream/oauth/twitch/start?managed_stream_id=${slotId}&scope=user:edit,channel:moderate`, 1);
assert.strictEqual(r.status, 302);
const scope = new URL(r.location).searchParams.get('scope').split(' ');
assert.deepStrictEqual(scope.sort(), ['channel:manage:broadcast', 'channel:read:stream_key', 'user:edit'], 'only our extra scopes, the given ones kept');
r = await call('GET', `/api/restream/oauth/kick/start?managed_stream_id=${slotId}`, 1);
assert.ok(!new URL(r.location).searchParams.get('scope').includes('channel:write'), 'a plain link asks for nothing more');

// ── Staff's title: OpenVibe only ───────────────────────────────────────────────────
assert.deepStrictEqual(await pages.keepTitle(slot, 'Set by staff', { by: 2 }), [], 'a title someone else set goes to no site');
assert.deepStrictEqual(await pages.keepTitle(slot, 'No one named'), [], 'nor one whose setter is not named');
assert.strictEqual(calls.length, 0, 'not one call to any site');

// ── A title saved: each site alone ─────────────────────────────────────────────────
let out = await pages.keepTitle(slot, 'Building a robot tonight', own);
assert.deepStrictEqual(out.map(o => [o.platform, o.error == null]).sort(), [['kick', false], ['twitch', true], ['youtube', true]]);
assert.strictEqual(site.twitch.title, 'Building a robot tonight');
assert.deepStrictEqual(sent('api.twitch.tv', 'PATCH')[0].body, { title: 'Building a robot tonight' }, 'Twitch is sent the title only');
assert.strictEqual(site.youtube.broadcasts.active[0].snippet.title, 'Building a robot tonight');
const ytPut = sent('youtube.googleapis.com', 'PUT')[0];
assert.deepStrictEqual(ytPut.body, { id: 'b1', snippet: { scheduledStartTime: '2026-12-28T20:00:00Z', title: 'Building a robot tonight' } }, 'the update sends scheduledStartTime back and leaves the description out');
assert.strictEqual(calls.filter(c => c.url.includes('oauth2.googleapis.com')).length, 1, 'the expired YouTube token is refreshed once');
assert.strictEqual((await db.getPlatformConnectionById(yt.id)).access_token, YT_NEW, 'and saved, as platform-oauth.js does');
assert.strictEqual(sent('api.kick.com', 'PATCH').length, 0, 'no write is tried without channel:write');
assert.strictEqual((await row('twitch')).page_error, null);
assert.strictEqual((await row('youtube')).page_error, null);
assert.ok(/Kick needs one more permission for your stream title/.test((await row('kick')).page_error), 'the Kick row says it');
assert.strictEqual(site.kick.stream_title, 'Old kick');

// Given the scope: Kick takes it. Twitch down: its row says so, the others are written.
await raw.prepare('UPDATE platform_connections SET scope = ? WHERE id = ?').run('user:read channel:read streamkey:read channel:write', kk.id);
twitchDown = true;
out = await pages.keepTitle(slot, 'Second title', own);
twitchDown = false;
assert.strictEqual(site.kick.stream_title, 'Second title');
assert.deepStrictEqual(sent('api.kick.com', 'PATCH')[0].body, { stream_title: 'Second title' });
assert.strictEqual(site.youtube.broadcasts.active[0].snippet.title, 'Second title');
assert.ok((await row('twitch')).page_error, 'the Twitch row has its failure');
assert.strictEqual((await row('kick')).page_error, null);
assert.strictEqual((await row('youtube')).page_error, null);

// Two titles saved at once: the newer one is what every site ends with.
await Promise.all([pages.keepTitle(slot, 'Race one', own), pages.keepTitle(slot, 'Race two', own)]);
assert.strictEqual(site.twitch.title, 'Race two');
assert.strictEqual(site.kick.stream_title, 'Race two');
assert.strictEqual(site.youtube.broadcasts.active[0].snippet.title, 'Race two');

// Kick refuses: its words on its row.
await pages.keepTitle(slot, 'BANNED words', own);
assert.strictEqual((await row('kick')).page_error, 'Kick refused it: stream title is not allowed');
assert.strictEqual(site.kick.stream_title, 'Race two');

// Longer than Twitch takes: cut to 140. YouTube refuses < > in our words, before any write.
const long = 'x'.repeat(150);
let ytPuts = sent('youtube.googleapis.com', 'PUT').length;
await pages.keepTitle(slot, long, own);
assert.strictEqual(site.twitch.title, 'x'.repeat(140));
assert.strictEqual(site.youtube.broadcasts.active[0].snippet.title, 'x'.repeat(100), 'and to 100 on YouTube');
assert.strictEqual((await row('twitch')).page_error, null);
ytPuts = sent('youtube.googleapis.com', 'PUT').length;
await pages.keepTitle(slot, 'I <3 robots', own);
assert.strictEqual(site.twitch.title, 'I <3 robots', 'Twitch takes it');
assert.strictEqual((await row('youtube')).page_error, 'YouTube does not take < or > in the title. Leave them out.');
assert.strictEqual(sent('youtube.googleapis.com', 'PUT').length, ytPuts, 'nothing sent to YouTube');

// The same title again: read, nothing written.
let patches = sent('api.twitch.tv', 'PATCH').length;
await pages.keepTitle(slot, 'I <3 robots', own);
assert.strictEqual(sent('api.twitch.tv', 'PATCH').length, patches, 'nothing written when the title is the same');

// No YouTube broadcast: nothing to change, and not an error.
site.youtube.broadcasts.active = [];
ytPuts = sent('youtube.googleapis.com', 'PUT').length;
await pages.keepTitle(slot, 'Offline title', own);
assert.strictEqual(sent('youtube.googleapis.com', 'PUT').length, ytPuts);
assert.strictEqual((await row('youtube')).page_error, null, 'the row stays quiet');
site.youtube.broadcasts.upcoming = [{ id: 'b2', snippet: { title: 'Soon', description: '', scheduledStartTime: '2026-12-29T18:00:00Z' } }];
await pages.keepTitle(slot, 'Tomorrow', own);
assert.strictEqual(site.youtube.broadcasts.upcoming[0].snippet.title, 'Tomorrow', 'the next upcoming broadcast');

// Switched off: that site is sent nothing more, its row is cleared.
r = await call('PUT', `/api/restream/destinations/${dest.kick}`, 1, { keep_title: false });
assert.strictEqual(r.json.destination.keep_title, false);
assert.strictEqual(r.json.destination.page_error, null);
patches = sent('api.kick.com', 'PATCH').length;
await pages.keepTitle(slot, 'After off', own);
assert.strictEqual(sent('api.kick.com', 'PATCH').length, patches);
assert.strictEqual(site.kick.stream_title, 'Tomorrow', 'the last title before it was switched off');

// ── Your page there: category, description, another person ───────────────────────
r = await call('GET', `/api/streams/managed/${slotId}/elsewhere/twitch`, 1);
assert.strictEqual(r.status, 200);
assert.deepStrictEqual(r.json.page, { name: 'After off', category: 'Just Chatting', description: 'Old bio' });
assert.strictEqual(r.json.fields.description.scope, 'user:edit');
// The screen says Link again before anything is typed: the fields the link lacks a permission for, and one link for them.
assert.deepStrictEqual(r.json.missing, [{ field: 'description', scope: 'user:edit' }]);
assert.strictEqual(r.json.relink_url, `/api/restream/oauth/twitch/start?managed_stream_id=${slotId}&scope=user%3Aedit`);
assert.strictEqual(r.json.no_api, 'Twitch has no way to edit panels from outside.');
r = await call('GET', `/api/streams/managed/${slotId}/elsewhere/kick`, 1);
assert.deepStrictEqual([r.json.missing, r.json.relink_url, Object.keys(r.json.page)], [[], undefined, ['name', 'category']], 'Kick: only its fields, nothing missing');
assert.strictEqual(r.json.no_api, 'Kick has no way to edit your channel description from outside.');
// Each linked card opens its sheet ("Your Twitch page"); a destination typed in by hand has none.
r = await call('GET', `/api/restream/destinations?managed_stream_id=${slotId}`, 1);
assert.deepStrictEqual(r.json.destinations.map(d => [d.platform, d.page_there]).sort(), [['kick', true], ['twitch', true], ['youtube', true]]);
r = await call('PUT', `/api/streams/managed/${slotId}/elsewhere/twitch`, 1, { category: 'just chatting' });
assert.strictEqual(r.status, 200, JSON.stringify(r.json));
assert.strictEqual(r.json.changed, false, 'a category of the same name, other case, is the same');
r = await call('PUT', `/api/streams/managed/${slotId}/elsewhere/twitch`, 1, { category: 'Not a game' });
assert.strictEqual(r.status, 422);
assert.ok(/Twitch has no category named Not a game/.test(r.json.error));
// A title with an unknown category: refused before anything there changes, so nothing is left that cannot be taken back.
patches = sent('api.twitch.tv', 'PATCH').length;
later();
r = await call('PUT', `/api/streams/managed/${slotId}/elsewhere/twitch`, 1, { name: 'Title with a bad category', category: 'Not a game' });
assert.strictEqual(r.status, 422, JSON.stringify(r.json));
assert.strictEqual(sent('api.twitch.tv', 'PATCH').length, patches, 'Twitch is sent no title with a category it does not have');
assert.strictEqual(site.twitch.title, 'After off');
const kickPatches = sent('api.kick.com', 'PATCH').length;
r = await call('PUT', `/api/streams/managed/${slotId}/elsewhere/kick`, 1, { name: 'Kick title with a bad category', category: 'Not a game' });
assert.strictEqual(r.status, 422, JSON.stringify(r.json));
assert.ok(/Kick has no category named Not a game/.test(r.json.error));
assert.strictEqual(sent('api.kick.com', 'PATCH').length, kickPatches, 'Kick is sent no title with a category it does not have');
assert.strictEqual(site.kick.stream_title, 'Tomorrow');
const puts = sent('/helix/users', 'PUT').length;
r = await call('PUT', `/api/streams/managed/${slotId}/elsewhere/twitch`, 1, { description: 'Robots, every night' });
assert.strictEqual(r.status, 403);
assert.strictEqual(r.json.needs_scope, 'user:edit');
assert.strictEqual(r.json.relink_url, `/api/restream/oauth/twitch/start?managed_stream_id=${slotId}&scope=user%3Aedit`);
assert.strictEqual(sent('/helix/users', 'PUT').length, puts, 'not sent without user:edit');
r = await call('PUT', `/api/streams/managed/${slotId}/elsewhere/twitch`, 1, { description: 'Line one\nline two <b>' });
assert.strictEqual(r.status, 400);
assert.deepStrictEqual(r.json.problems.map(p => p.words), ['Twitch takes the description as one line. Take out the line break.', 'Twitch does not take < or > in the description. Leave them out.']);
await raw.prepare('UPDATE platform_connections SET scope = ? WHERE id = ?').run('channel:read:stream_key channel:manage:broadcast user:edit', tw.id);
later();
r = await call('PUT', `/api/streams/managed/${slotId}/elsewhere/twitch`, 1, { description: 'Robots, every night' });
assert.strictEqual(r.status, 200, JSON.stringify(r.json));
assert.strictEqual(site.twitch.description, 'Robots, every night');
// What stood there before is kept under the slot's owner, and comes back.
r = await call('GET', `/api/streams/managed/${slotId}/elsewhere/twitch`, 1);
assert.strictEqual(r.json.versions.description, 1, 'one version is kept');
later();
r = await call('POST', `/api/streams/managed/${slotId}/elsewhere/twitch/take-back`, 1, { field: 'description' });
assert.strictEqual(r.status, 200, JSON.stringify(r.json));
assert.notStrictEqual(site.twitch.description, 'Robots, every night', 'the description from before is back');
later();
r = await call('PUT', `/api/streams/managed/${slotId}/elsewhere/twitch`, 1, { description: 'Robots, every night' });
assert.strictEqual(r.status, 200, JSON.stringify(r.json));
// Title and description at once, and Twitch refuses the description after it took the title: people see the new
// title, so what stood there before is kept and Take back puts it back.
later();
r = await call('PUT', `/api/streams/managed/${slotId}/elsewhere/twitch`, 1, { name: 'Half saved title', description: 'REFUSE this' });
assert.strictEqual(r.status, 422, JSON.stringify(r.json));
assert.deepStrictEqual(r.json.refused.map(x => x.field), ['description']);
assert.strictEqual(site.twitch.title, 'Half saved title', 'Twitch took the title before it refused the description');
const newestName = await raw.prepare("SELECT value FROM page_elsewhere_versions WHERE user_id = 1 AND site = 'twitch' AND field = 'name' ORDER BY id DESC LIMIT 1").get();
assert.strictEqual(JSON.parse(newestName.value), 'After off', 'the title from before the failed save is kept');
later();
r = await call('POST', `/api/streams/managed/${slotId}/elsewhere/twitch/take-back`, 1, { field: 'name' });
assert.strictEqual(r.status, 200, JSON.stringify(r.json));
assert.strictEqual(site.twitch.title, 'After off', 'and taken back');

// YouTube: the page is the live or next broadcast, so a save names the one it was shown.
later();
let ytWrites = sent('youtube.googleapis.com', 'PUT').length;
r = await call('PUT', `/api/streams/managed/${slotId}/elsewhere/youtube`, 1, { description: 'Robots on YouTube' });
assert.deepStrictEqual([r.status, r.json.code], [409, 'page-moved'], 'without page_ref: refused, nothing read or written');
assert.strictEqual(sent('youtube.googleapis.com', 'PUT').length, ytWrites);
r = await call('GET', `/api/streams/managed/${slotId}/elsewhere/youtube`, 1);
const b2 = r.json.page_ref;
assert.strictEqual(b2, `youtube:${yt.id}/b2`, 'the broadcast shown');
r = await call('PUT', `/api/streams/managed/${slotId}/elsewhere/youtube`, 1, { description: 'Robots on YouTube', page_ref: b2 });
assert.strictEqual(r.status, 200, JSON.stringify(r.json));
assert.strictEqual(site.youtube.broadcasts.upcoming[0].snippet.description, 'Robots on YouTube');
// That broadcast ends and the next is there before Save or Take back: neither goes over the next one.
site.youtube.broadcasts.upcoming = [{ id: 'b3', snippet: { title: 'Third', description: 'Third desc', scheduledStartTime: '2026-12-30T18:00:00Z' } }];
later();
ytWrites = sent('youtube.googleapis.com', 'PUT').length;
r = await call('PUT', `/api/streams/managed/${slotId}/elsewhere/youtube`, 1, { description: 'Meant for b2', page_ref: b2 });
assert.deepStrictEqual([r.status, r.json.code], [409, 'page-moved'], JSON.stringify(r.json));
r = await call('POST', `/api/streams/managed/${slotId}/elsewhere/youtube/take-back`, 1, { field: 'description', page_ref: b2 });
assert.deepStrictEqual([r.status, r.json.code], [409, 'page-moved'], JSON.stringify(r.json));
assert.strictEqual(sent('youtube.googleapis.com', 'PUT').length, ytWrites, 'nothing written to the next broadcast');
assert.deepStrictEqual(site.youtube.broadcasts.upcoming[0].snippet, { title: 'Third', description: 'Third desc', scheduledStartTime: '2026-12-30T18:00:00Z' });
// The next broadcast has its own versions: none yet, and nothing of b2's to take back over it.
r = await call('GET', `/api/streams/managed/${slotId}/elsewhere/youtube`, 1);
assert.strictEqual(r.json.page_ref, `youtube:${yt.id}/b3`);
assert.deepStrictEqual(r.json.versions, { name: 0, description: 0 }, "b2's versions are not b3's");
r = await call('POST', `/api/streams/managed/${slotId}/elsewhere/youtube/take-back`, 1, { field: 'description', page_ref: r.json.page_ref });
assert.deepStrictEqual([r.status, r.json.error], [409, 'There is nothing to take back.']);
assert.strictEqual(site.youtube.broadcasts.upcoming[0].snippet.description, 'Third desc');

const before = calls.length;
for (const s of ['twitch', 'youtube', 'kick']) {
    r = await call('GET', `/api/streams/managed/${slotId}/elsewhere/${s}`, 2);
    assert.strictEqual(r.status, 403, `${s}: another person's slot`);
    r = await call('PUT', `/api/streams/managed/${slotId}/elsewhere/${s}`, 2, { name: 'mine now' });
    assert.strictEqual(r.status, 403);
}
assert.strictEqual(calls.length, before, "another person's slot calls no site");

// ── No token anywhere ──────────────────────────────────────────────────────────────
const rows = await raw.prepare('SELECT page_error FROM restream_destinations').all();
for (const text of [...logged, ...answers, ...rows.map(x => String(x.page_error))]) {
    for (const secret of SECRETS) assert.ok(!text.includes(secret), `a token in: ${text.slice(0, 120)}`);
}
assert.ok(!JSON.stringify(await require('../server/profiles-elsewhere/twitch').connection(1, slotId)).includes(TW), 'the token is not in the connection as JSON');
assert.ok(oauth.EXTRA_SCOPES.twitch.includes('user:edit'));

server.close();
quiet('pages-elsewhere-more-sites: ok');
process.exit(0);
})().catch((err) => { quiet(err); process.exit(1); });

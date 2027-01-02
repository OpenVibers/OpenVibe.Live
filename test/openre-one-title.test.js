'use strict';
/**
 * One title everywhere (server/openre/one-title.js, GET/PUT /api/restream/one-title): the title and category a streamer
 * gives a slot also go to their Twitch and Kick through OpenRestream's PUT /api/v1/streams/:id/channel-info, faked here.
 *  - absent while OpenRestream has it off (its /api/v1/categories answers 404), and off for each person until they
 *    switch it on: until then Keep title writes Kick as before and nothing goes to OpenRestream;
 *  - on: the owner's change goes once, as they wrote it (nothing added), in their name; Keep title rests on Kick;
 *  - the same title saved again sends nothing; going live sends again only what did not reach every platform;
 *  - staff's edit, and a slot that is not on air while another one is, send nothing;
 *  - what each platform said is kept for the panel, with a connect link only of OpenRestream's own connect address;
 *  - a refusal of the whole call is in plain words for each platform;
 *  - unsure of a category: each platform's up to 5 of its own are kept, and the one the person picks goes to that
 *    platform alone as category_ids (PUT /api/restream/one-title/category).
 *   ov test test/openre-one-title.test.js
 */
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
process.env.AI_SERVICE = 'off';
process.env.OPENRE_URL = 'http://127.0.0.1:9';
process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';
process.env.LIVE_RESTREAM_BY = 'person';
delete process.env.LIVE_AUTO_TITLE_V2;
const quiet = console.log;
for (const k of ['log', 'warn', 'info']) console[k] = () => {};

// Kick's own API, for Live's Keep title (server/profiles-elsewhere/kick.js).
const KICK = 'kick-access-one-title';
const kickTitles = [];
const realFetch = global.fetch;
global.fetch = async (url, opts = {}) => {
    const u = new URL(String(url));
    if (u.hostname === '127.0.0.1') return realFetch(url, opts);   // this test's own server
    const method = String(opts.method || 'GET').toUpperCase();
    const res = (body, status = 200) => ({ ok: status < 300, status, statusText: String(status), text: async () => (body == null ? '' : JSON.stringify(body)), json: async () => body });
    if (u.host === 'api.kick.com' && u.pathname === '/public/v1/channels') {
        if (method === 'GET') return res({ data: [{ slug: 'moved', stream_title: kickTitles[kickTitles.length - 1] || 'Old', category: { id: 15, name: 'Just Chatting' } }] });
        if (method === 'PATCH') { kickTitles.push(JSON.parse(opts.body).stream_title); return res(null, 204); }
    }
    throw new Error(`unexpected fetch ${method} ${url}`);
};

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
const signIn = async (req) => { const u = await db.getUserById(Number(req.headers['x-test-user'] || 0)); if (u) req.user = u; return u; };
auth.requireAuth = async (req, res, next) => ((await signIn(req)) ? next() : res.status(401).json({ error: 'Authentication required' }));
auth.optionalAuth = async (req, res, next) => { await signIn(req); next(); };
require('../server/integrations/chat-relay-service').startForStream = async () => {};
require('../server/streaming/live-events').announceGoLive = () => {};
const fake = require('./helpers/openre-destinations-fake');
const client = require('../server/openre/openre-client');
const oneTitle = require('../server/openre/one-title');
const pages = require('../server/profiles-elsewhere');

(async () => {
    await db.initDb();
    const ore = fake.install();
    const { userId, slotId } = await fake.person();
    await db.run("UPDATE users SET restream_by = 'openre' WHERE id = ?", [userId]);
    await ore.move(slotId);
    await db.run("INSERT INTO users (id, username, display_name, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (902, 'staffer', 'Staffer', 'x', 'admin')");
    const chan = await db.getChannelByUserId(userId);
    const other = Number((await db.createManagedStream({ user_id: userId, channel_id: chan.id, title: 'Second', slug: 'second', protocol: 'webrtc', stream_key: 'slotkey902'.padEnd(32, 'k') })).lastInsertRowid);
    await ore.move(other);

    // Keep title on the person's Kick place (their store on OpenRestream, reduced to that one row).
    await db.setSetting('kick_client_id', 'k-client'); await db.setSetting('kick_client_secret', 'k-secret');
    const kick = await db.upsertPlatformConnection(userId, 'kick', { platform_user_id: '9', platform_username: 'moved', channel_url: null, access_token: KICK,
        refresh_token: null, token_expires_at: Date.now() + 3600e3, scope: 'user:read channel:read streamkey:read channel:write' });
    const kickRow = { id: 'dst_kick', platform: 'kick', keep_title: 1, connection_id: kick.id };
    require('../server/openre/destinations').forUser = async () => ({ forSlot: async () => [kickRow], setPageError: async () => {} });

    // OpenRestream: its switch (categories 404 while off) and channel-info, answered by the test.
    let open = false;    // true, false (404), or 'away' (no answer)
    let answer = null;   // channel-info's answer, or an error to throw
    const puts = [];
    client.request = async (method, path, opts = {}) => {
        if (method === 'GET' && path === '/api/v1/categories?q=') {
            if (open === 'away') throw Object.assign(new Error('OpenRe.Stream unreachable'), { status: 0 });
            if (!open) throw Object.assign(new Error('off'), { status: 404, code: 'openre.not_found' });
            return { categories: [] };
        }
        const m = /^\/api\/v1\/streams\/([^/]+)\/channel-info$/.exec(path);
        assert.ok(method === 'PUT' && m, `unexpected ${method} ${path}`);
        puts.push({ stream: decodeURIComponent(m[1]), body: opts.body, subject: opts.subject });
        if (answer instanceof Error) throw answer;
        return answer;
    };

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/restream', require('../server/streaming/restream-routes'));
    app.use('/api/streams', require('../server/streaming/routes'));
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const call = async (method, path, body, user = userId) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, { method, headers: { 'content-type': 'application/json', 'x-test-user': String(user) },
            body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json().catch(() => null) };
    };
    // A title's sends start after the answer: wait for the person's queue, and for Keep title's write.
    const settle = async () => { await oneTitle.send({ id: slotId, user_id: userId }, {}, { by: userId }); await new Promise((r) => setTimeout(r, 30)); };
    const save = async (body, slot = slotId, user = userId) => { const r = await call('PUT', `/streams/managed/${slot}`, body, user); assert.strictEqual(r.status, 200, JSON.stringify(r.body)); await settle(); };

    try {
        // ── OpenRestream has it off: no switch, none can be switched on, Keep title writes Kick ─────────
        assert.deepStrictEqual(await call('GET', '/restream/one-title'), { status: 200, body: { one_title: null } });
        let r = await call('PUT', '/restream/one-title', { on: true });
        assert.deepStrictEqual([r.status, r.body.code], [503, 'one_title.off']);
        await save({ title: 'Off there' });
        assert.deepStrictEqual([puts.length, kickTitles], [0, ['Off there']], 'off there: Keep title as before, nothing to OpenRestream');

        // ── On there, off for the person until they switch it on ───────────────────────────────────
        open = true;
        oneTitle._reset();
        r = await call('GET', '/restream/one-title');
        assert.deepStrictEqual(r.body.one_title, { on: false, platforms: ['Twitch', 'Kick'], last: null, away: false }, 'the switch, off to begin with');
        await save({ title: 'Still mine only' });
        assert.deepStrictEqual([puts.length, kickTitles.length], [0, 2], 'off for them: nothing goes to OpenRestream');
        assert.deepStrictEqual((await call('PUT', '/restream/one-title', { on: 'yes' })).status, 400);

        r = await call('PUT', '/restream/one-title', { on: true });
        assert.deepStrictEqual([r.status, r.body.one_title.on], [200, true]);
        assert.strictEqual((await db.get('SELECT one_title FROM users WHERE id = ?', [userId])).one_title, true);

        // ── The owner's change: once, as written, in their name; Keep title rests on Kick ────────────
        answer = { platforms: [
            { platform: 'twitch', name: 'Twitch', state: 'set', message: 'Twitch has the new title and category.', connect_url: null },
            { platform: 'kick', name: 'Kick', state: 'no_right', message: 'Kick is connected without the right to change the channel. Connect Kick again and allow it.',
                connect_url: 'https://openre.stream/accounts/kick/connect?for=channel' },
        ] };
        const title = 'Speedrun night: any% glitchless';
        await save({ title, category: 'Minecraft' });
        assert.deepStrictEqual(puts, [{ stream: `str_${slotId}`, body: { title, category: 'Minecraft' }, subject: fake.SUBJECT }],
            'one call, the title exactly as written, nothing added');
        assert.strictEqual(kickTitles.length, 2, 'Keep title rests on Kick while One title is on');
        r = await call('GET', '/restream/one-title');
        assert.deepStrictEqual(r.body.one_title.last.platforms, [
            { platform: 'twitch', name: 'Twitch', state: 'set', message: 'Twitch has the new title and category.', connect_url: null },
            { platform: 'kick', name: 'Kick', state: 'no_right', message: answer.platforms[1].message, connect_url: 'https://openre.stream/accounts/kick/connect' },
        ], 'what each platform said, with OpenRestream\'s own connect address');
        assert.strictEqual(r.body.one_title.last.slot_id, slotId);

        // The page saves the title with every setting: the same one goes nowhere again.
        await save({ title, category: 'Minecraft', description: 'changed' });
        assert.strictEqual(puts.length, 1, 'the same title and category: not sent again');
        // Staff may edit the slot; their title stays on OpenVibe.
        await save({ title: 'Staff words' }, slotId, 902);
        assert.strictEqual(puts.length, 1, 'staff\'s title never goes there');

        // Going live: Kick did not take the last one, so the title and category go once more, and only once.
        const live = await call('POST', '/streams', { managed_stream_id: slotId, title });
        assert.strictEqual(live.status, 201, JSON.stringify(live.body));
        await settle();
        assert.deepStrictEqual(puts.slice(1).map((p) => p.body), [{ title, category: 'Minecraft' }], 'going live tries again what did not reach every platform');
        answer.platforms[1] = { platform: 'kick', name: 'Kick', state: 'set', message: 'Kick has the new title.', connect_url: 'javascript:alert(1)' };
        await save({ title: 'Boss fight' });
        assert.deepStrictEqual(puts.slice(2).map((p) => p.body), [{ title: 'Boss fight' }], 'only what changed goes');
        assert.strictEqual((await call('GET', '/restream/one-title')).body.one_title.last.platforms[1].connect_url, null, 'no link but OpenRestream\'s connect address');

        // A slot that is not on air while another one is does not change the live one's channel.
        await save({ title: 'Later show' }, other);
        assert.strictEqual(puts.length, 3, 'the other slot waits while this one is live');
        // The live stream's own title (PUT /api/streams/:id) is a change too.
        r = await call('PUT', `/streams/${live.body.stream.id}`, { title: 'Final boss' });
        assert.strictEqual(r.status, 200);
        await settle();
        assert.deepStrictEqual(puts[3].body, { title: 'Final boss' });

        // ── Unsure of the category: each platform's own 5 under its row; the one picked goes there alone ──
        const six = [1, 2, 3, 4, 5, 6].map((n) => ({ id: String(500 + n), name: `Minecraft ${n}` }));
        answer = { platforms: [
            { platform: 'twitch', name: 'Twitch', state: 'unsure', message: 'Twitch has no category called "Mincraft". Pick one of its own; nothing changed there.',
                unsure: { asked: 'Mincraft', choices: [{ id: 'x1', name: 'Bad id' }, { id: '27471', name: 'Minecraft' }, ...six] } },
            { platform: 'kick', name: 'Kick', state: 'unsure', message: 'Kick has no category called "Mincraft". Pick one of its own; nothing changed there.',
                unsure: { asked: 'Mincraft', choices: [{ id: '9', name: 'Minecraft' }] } },
        ] };
        await save({ title: 'Final boss', category: 'Mincraft' });
        assert.deepStrictEqual(puts[4].body, { category: 'Mincraft' }, 'the category as written');
        let rows = (await call('GET', '/restream/one-title')).body.one_title.last.platforms;
        assert.deepStrictEqual(rows[0].choices, [{ id: '27471', name: 'Minecraft' }, ...six.slice(0, 4)], 'up to 5 of its own, with a platform id each');
        assert.deepStrictEqual([rows[0].asked, rows[1].choices], ['Mincraft', [{ id: '9', name: 'Minecraft' }]]);
        assert.deepStrictEqual([(await call('PUT', '/restream/one-title/category', { platform: 'twitch', id: '999' })).status, puts.length], [409, 5], 'only one it offered');
        assert.strictEqual((await call('PUT', '/restream/one-title/category', { platform: 'youtube', id: '9' })).status, 400);
        assert.strictEqual((await call('PUT', '/restream/one-title/category', { platform: 'kick', id: '9' }, 902)).status, 409, 'staff have no choices of theirs');
        answer = { platforms: [
            { platform: 'twitch', name: 'Twitch', state: 'set', message: 'Twitch has the new category.', category: { id: '27471', name: null } },
            { platform: 'kick', name: 'Kick', state: 'unchanged', message: 'Nothing to change on Kick.' },
        ] };
        r = await call('PUT', '/restream/one-title/category', { platform: 'twitch', id: '27471' });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.deepStrictEqual(puts[5], { stream: `str_${slotId}`, body: { category_ids: { twitch: '27471' } }, subject: fake.SUBJECT }, 'the picked id, for Twitch alone');
        rows = r.body.one_title.last.platforms;
        assert.deepStrictEqual(rows[0], { platform: 'twitch', name: 'Twitch', state: 'set', message: 'Twitch has the category Minecraft.', connect_url: null });
        assert.strictEqual(rows[1].state, 'unsure', 'Kick still waits for its pick');
        answer = { platforms: [{ platform: 'twitch', name: 'Twitch', state: 'unchanged', message: 'Nothing to change on Twitch.' }, { platform: 'kick', name: 'Kick', state: 'set', message: 'Kick has the new category.' }] };
        r = await call('PUT', '/restream/one-title/category', { platform: 'kick', id: '9' });
        assert.deepStrictEqual([puts[6].body, r.body.one_title.last.platforms.map((p) => p.state)], [{ category_ids: { kick: '9' } }, ['set', 'set']]);
        assert.strictEqual((await call('PUT', '/restream/one-title/category', { platform: 'kick', id: '9' })).status, 409, 'picked: its choices are gone');
        await oneTitle.send({ id: slotId, user_id: userId }, { title: 'Final boss', category: 'Mincraft' }, { by: userId, again: true });
        assert.strictEqual(puts.length, 7, 'both picked: going live does not ask again');

        // ── missed-title-after-picks: a pick settles that platform's category only, never a title it missed ─────
        const slot = { id: slotId, user_id: userId };
        const row = (platform, state, message, unsure) => ({ platform, name: platform === 'twitch' ? 'Twitch' : 'Kick', state, message, ...(unsure ? { unsure } : {}) });
        answer = { platforms: [row('twitch', 'set', 'Twitch has the new title.'), row('kick', 'no_right', 'Kick is connected without the right to change the channel.')] };
        await save({ title: 'Round one' });
        assert.deepStrictEqual(puts[7].body, { title: 'Round one' });
        // Kick is connected again; only the category changes, and both are unsure of it.
        answer = { platforms: [row('twitch', 'unsure', 'Twitch has no category called "Minecraf".', { asked: 'Minecraf', choices: [{ id: '27471', name: 'Minecraft' }] }),
            row('kick', 'unsure', 'Kick has no category called "Minecraf".', { asked: 'Minecraf', choices: [{ id: '9', name: 'Minecraft' }] })] };
        await save({ category: 'Minecraf' });
        assert.deepStrictEqual(puts[8].body, { category: 'Minecraf' }, 'the category alone');
        answer = { platforms: [row('twitch', 'set', 'Twitch has the new category.'), row('kick', 'unchanged', 'Nothing to change on Kick.')] };
        assert.strictEqual((await call('PUT', '/restream/one-title/category', { platform: 'twitch', id: '27471' })).status, 200);
        answer = { platforms: [row('twitch', 'unchanged', 'Nothing to change on Twitch.'), row('kick', 'set', 'Kick has the new category.')] };
        assert.strictEqual((await call('PUT', '/restream/one-title/category', { platform: 'kick', id: '9' })).status, 200);
        answer = { platforms: [row('twitch', 'set', 'Twitch has the new title.'), row('kick', 'set', 'Kick has the new title.')] };
        await oneTitle.send(slot, { title: 'Round one', category: 'Minecraf' }, { by: userId, again: true });
        assert.deepStrictEqual(puts.slice(11).map((p) => p.body), [{ title: 'Round one' }], 'going live: the title Kick missed goes again, alone; the picked category does not');
        await oneTitle.send(slot, { title: 'Round one', category: 'Minecraf' }, { by: userId, again: true });
        assert.strictEqual(puts.length, 12, 'and then nothing is left to send');

        // ── title-between-picks: a title-only change keeps Kick's offer until its category changes ─────────────
        const offer = (platform, id) => row(platform, 'set', `${platform === 'twitch' ? 'Twitch' : 'Kick'} has the new title. It has no category called "Mine craft": pick one of its own.`,
            { asked: 'Mine craft', choices: [{ id, name: 'Minecraft' }] });
        answer = { platforms: [offer('twitch', '27471'), offer('kick', '9')] };
        await save({ title: 'Round two', category: 'Mine craft' });
        assert.deepStrictEqual(puts[12].body, { title: 'Round two', category: 'Mine craft' });
        answer = { platforms: [row('twitch', 'set', 'Twitch has the new category.'), row('kick', 'unchanged', 'Nothing to change on Kick.')] };
        assert.strictEqual((await call('PUT', '/restream/one-title/category', { platform: 'twitch', id: '27471' })).status, 200);
        answer = { platforms: [row('twitch', 'set', 'Twitch has the new title.'), row('kick', 'set', 'Kick has the new title.')] };
        await save({ title: 'Round three' });
        assert.deepStrictEqual(puts[14].body, { title: 'Round three' }, 'the title alone');
        rows = (await call('GET', '/restream/one-title')).body.one_title.last.platforms;
        assert.deepStrictEqual([rows[0].choices, rows[1].choices, rows[1].asked], [undefined, [{ id: '9', name: 'Minecraft' }], 'Mine craft'], 'Kick\'s offer stays; Twitch has its pick');
        assert.strictEqual(rows[1].message, 'Kick has the new title. It has no category called "Mine craft": pick one of its own.');
        // Going live before Kick's pick: the category again, with Twitch's pick by its id; the title is not sent again.
        answer = { platforms: [row('twitch', 'set', 'Twitch has the new category.'), row('kick', 'unsure', 'Kick has no category called "Mine craft".', { asked: 'Mine craft', choices: [{ id: '9', name: 'Minecraft' }] })] };
        await oneTitle.send(slot, { title: 'Round three', category: 'Mine craft' }, { by: userId, again: true });
        assert.deepStrictEqual(puts[15].body, { category: 'Mine craft', category_ids: { twitch: '27471' } }, 'Twitch keeps the one picked');
        answer = { platforms: [row('twitch', 'unchanged', 'Nothing to change on Twitch.'), row('kick', 'set', 'Kick has the new category.')] };
        r = await call('PUT', '/restream/one-title/category', { platform: 'kick', id: '9' });
        assert.deepStrictEqual([r.status, puts[16].body], [200, { category_ids: { kick: '9' } }], 'Kick\'s pick goes, straight from its row');
        await oneTitle.send(slot, { title: 'Round three', category: 'Mine craft' }, { by: userId, again: true });
        assert.strictEqual(puts.length, 17, 'both picked: going live sends nothing');

        // ── a long title (140) and category (60), uninterrupted: both picks, then going live sends nothing ─────────
        const longTitle = 'T'.repeat(140);
        const longCategory = `Mincraft ${'x'.repeat(51)}`;
        assert.strictEqual(longCategory.length, 60);
        const offerFor = (asked) => [offer('twitch', '27471'), offer('kick', '9')].map((p) => ({ ...p, message: `${p.name} has the new title. It has no category called "${asked}".`, unsure: { asked, choices: p.unsure.choices } }));
        answer = { platforms: offerFor(longCategory) };
        await save({ title: longTitle, category: longCategory });
        assert.deepStrictEqual(puts[17].body, { title: longTitle, category: longCategory }, 'both at their longest, as written');
        answer = { platforms: [row('twitch', 'set', 'Twitch has the new category.'), row('kick', 'unchanged', 'Nothing to change on Kick.')] };
        assert.strictEqual((await call('PUT', '/restream/one-title/category', { platform: 'twitch', id: '27471' })).status, 200);
        answer = { platforms: [row('twitch', 'unchanged', 'Nothing to change on Twitch.'), row('kick', 'set', 'Kick has the new category.')] };
        assert.strictEqual((await call('PUT', '/restream/one-title/category', { platform: 'kick', id: '9' })).status, 200);
        await oneTitle.send(slot, { title: longTitle, category: longCategory }, { by: userId, again: true });
        assert.strictEqual(puts.length, 20, 'uninterrupted: both picked, going live sends nothing');

        // ── off-on-before-picks: switched off and on again between the offer and the picks: the picks count ──────
        const longTitle2 = 'U'.repeat(140);
        const longCategory2 = `Mincraft ${'y'.repeat(51)}`;
        answer = { platforms: offerFor(longCategory2) };
        await save({ title: longTitle2, category: longCategory2 });
        assert.deepStrictEqual(puts[20].body, { title: longTitle2, category: longCategory2 });
        assert.strictEqual((await call('PUT', '/restream/one-title', { on: false })).status, 200);
        assert.strictEqual((await call('PUT', '/restream/one-title', { on: true })).status, 200);
        rows = (await call('GET', '/restream/one-title')).body.one_title.last.platforms;
        assert.deepStrictEqual(rows.map((p) => p.choices && p.choices[0].id), ['27471', '9'], 'both offers are still under their rows');
        answer = { platforms: [row('twitch', 'set', 'Twitch has the new category.'), row('kick', 'unchanged', 'Nothing to change on Kick.')] };
        assert.strictEqual((await call('PUT', '/restream/one-title/category', { platform: 'twitch', id: '27471' })).status, 200);
        answer = { platforms: [row('twitch', 'unchanged', 'Nothing to change on Twitch.'), row('kick', 'set', 'Kick has the new category.')] };
        assert.strictEqual((await call('PUT', '/restream/one-title/category', { platform: 'kick', id: '9' })).status, 200);
        assert.deepStrictEqual(puts.slice(21).map((p) => p.body), [{ category_ids: { twitch: '27471' } }, { category_ids: { kick: '9' } }]);
        // Going live: on again, so the title goes once more (Keep title may have written Kick while it was off); the
        // category both picked for does not, and no offer comes back.
        answer = { platforms: [row('twitch', 'set', 'Twitch has the new title.'), row('kick', 'set', 'Kick has the new title.')] };
        await oneTitle.send(slot, { title: longTitle2, category: longCategory2 }, { by: userId, again: true });
        assert.deepStrictEqual(puts.slice(23).map((p) => p.body), [{ title: longTitle2 }], 'after off and on: the title again, never the picked category');
        rows = (await call('GET', '/restream/one-title')).body.one_title.last.platforms;
        assert.deepStrictEqual(rows.map((p) => [p.state, p.choices]), [['set', undefined], ['set', undefined]], 'no offer comes back');
        await oneTitle.send(slot, { title: longTitle2, category: longCategory2 }, { by: userId, again: true });
        assert.strictEqual(puts.length, 24, 'and then nothing is left to send');
        // Picked before switching off, the other not yet: going live after on again sends the category with that pick.
        const longCategory3 = `Mincraft ${'z'.repeat(51)}`;
        answer = { platforms: offerFor(longCategory3) };
        await save({ title: longTitle2, category: longCategory3 });
        assert.deepStrictEqual(puts[24].body, { category: longCategory3 });
        answer = { platforms: [row('twitch', 'set', 'Twitch has the new category.'), row('kick', 'unchanged', 'Nothing to change on Kick.')] };
        assert.strictEqual((await call('PUT', '/restream/one-title/category', { platform: 'twitch', id: '27471' })).status, 200);
        assert.strictEqual((await call('PUT', '/restream/one-title', { on: false })).status, 200);
        assert.strictEqual((await call('PUT', '/restream/one-title', { on: true })).status, 200);
        answer = { platforms: [row('twitch', 'set', 'Twitch has the new title and category.'), row('kick', 'set', 'Kick has the new title.', { asked: longCategory3, choices: [{ id: '9', name: 'Minecraft' }] })] };
        await oneTitle.send(slot, { title: longTitle2, category: longCategory3 }, { by: userId, again: true });
        assert.deepStrictEqual(puts[26].body, { title: longTitle2, category: longCategory3, category_ids: { twitch: '27471' } }, 'Twitch keeps the one it picked before the switch');

        // ── OpenRestream away (no answer): not the same as off. The switch stays, Keep title keeps resting ─
        open = 'away';
        oneTitle._reset();
        r = await call('GET', '/restream/one-title');
        assert.deepStrictEqual([r.body.one_title.on, r.body.one_title.away], [true, true], 'away: still on, and the page says so');
        const kicked = kickTitles.length;
        answer = Object.assign(new Error('OpenRe.Stream unreachable (PUT)'), { status: 0 });
        await save({ title: 'While away' });
        assert.strictEqual(kickTitles.length, kicked, 'away is not off: Keep title still rests on Kick');
        assert.match((await call('GET', '/restream/one-title')).body.one_title.last.platforms[0].message, /^Twitch: It could not be reached just now\. Nothing changed there/);
        open = true;
        oneTitle._reset();

        // ── A refusal of the whole call, in plain words for each platform ───────────────────────────
        answer = Object.assign(new Error('a title is 1 to 140 characters'), { status: 400, code: 'validation.title' });
        await save({ title: 'One more' });
        const said = (await call('GET', '/restream/one-title')).body.one_title.last.platforms;
        assert.deepStrictEqual(said.map((p) => [p.platform, p.state, p.message]), [
            ['twitch', 'failed', 'Twitch: It takes a title of 1 to 140 characters. Nothing changed there.'],
            ['kick', 'failed', 'Kick: It takes a title of 1 to 140 characters. Nothing changed there.'],
        ]);
        for (const p of said) assert.doesNotMatch(p.message, /guest|token|secret/i);

        // ── Switched off: Keep title writes Kick again, nothing to OpenRestream ──────────────────────
        r = await call('PUT', '/restream/one-title', { on: false });
        assert.strictEqual(r.body.one_title.on, false);
        const before = puts.length;
        await save({ title: 'Back to Keep title' });
        assert.deepStrictEqual([puts.length, kickTitles[kickTitles.length - 1]], [before, 'Back to Keep title']);
        assert.deepStrictEqual(await pages.keepTitle({ id: slotId, user_id: userId }, 'Auto words', { by: 902 }), [], 'keepTitle still takes only the owner\'s');

        quiet('openre-one-title: ok');
    } finally {
        server.close();
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });

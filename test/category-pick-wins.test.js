'use strict';
// Your category wins (the owner, 12-23): wherever a stream, recording or channel shows its category, the one the
// streamer picked comes before the AI's read. Empty, Auto, "unset" and "other" are no pick, so the AI's read shows;
// so is the old 'irl' default every row made before the Auto choice (2026-08-29) got without anyone choosing it.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const http = require('http');
process.env.NODE_ENV = 'test';

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    // Go Live through the real route (as test/golive-single-stream.test.js): the user rides in x-test-user, and no
    // outside integration starts.
    const auth = require('../server/auth/auth');
    const signIn = async (req) => { const u = await db.getUserById(Number(req.headers['x-test-user'] || 0)); if (u) req.user = u; return u; };
    auth.requireAuth = async (req, res, next) => ((await signIn(req)) ? next() : res.status(401).json({ error: 'Authentication required' }));
    auth.optionalAuth = async (req, res, next) => { await signIn(req); next(); };
    require('../server/integrations/robotstreamer-service').startForStream = async () => {};
    require('../server/integrations/chat-relay-service').startForStream = async () => {};
    require('../server/streaming/live-events').announceGoLive = () => {};
    const rule = require('../server/streaming/category');
    const raw = db.getDb();
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE
        VALUES (9301, 'pickpat', 'pickpat', 'pickpat@x', 'x', 'streamer')`).run();
    const ch = await db.ensureChannel(9301);
    const live = async (category) => Number((await db.createStream({ user_id: 9301, channel_id: ch.id, title: 'S', category, protocol: 'webrtc' })).lastInsertRowid);
    const shown = async (id) => { const s = await db.getStreamById(id); return [s.category, !!s.category_inferred]; };

    // Picked, and the AI's read that comes in later does not take it over.
    const picked = await live('gaming');
    await db.setStreamAiCategory(picked, 'music', ['guitar']);
    assert.deepStrictEqual(await shown(picked), ['gaming', false], 'the pick wins over a later AI read');
    assert.strictEqual((await db.getStreamById(picked)).chosen_category, 'gaming');
    const listed = (await db.getLiveStreams()).find((s) => Number(s.id) === picked);
    assert.deepStrictEqual([listed.category, !!listed.category_inferred], ['gaming', false], 'the live list shows the pick');
    const mine = (await db.getLiveStreamsByUserId(9301)).find((s) => Number(s.id) === picked);
    assert.strictEqual(mine.category, 'gaming', 'the channel page list shows the pick');

    // Not picked: Auto (NULL), "other", "unset", "auto" let the AI's read show; with no read, nothing is made up.
    for (const none of [null, 'other', 'Other', 'unset', 'auto', ' ']) {
        const id = await live(none);
        assert.deepStrictEqual(await shown(id), [none == null ? null : none, false], `no AI read yet: ${JSON.stringify(none)} stays`);
        await db.setStreamAiCategory(id, 'travel', []);
        assert.deepStrictEqual(await shown(id), ['travel', true], `${JSON.stringify(none)} is no pick: the AI's read shows`);
    }

    // Changed later: a pick made after the AI's read wins at once; picking Auto again gives the AI's read back.
    const later = await live(null);
    await db.setStreamAiCategory(later, 'outdoors', []);
    assert.deepStrictEqual(await shown(later), ['outdoors', true]);
    await db.run('UPDATE streams SET category = ? WHERE id = ?', ['building', later]);
    assert.deepStrictEqual(await shown(later), ['building', false], 'a later pick wins');
    await db.run('UPDATE streams SET category = ? WHERE id = ?', ['auto', later]);
    assert.deepStrictEqual(await shown(later), ['outdoors', true], 'back to Auto: the AI read shows again');

    // Born before the Auto choice: 'irl' was everyone's default then, so it is no pick; an 'irl' picked today is one.
    const old = await live('irl');
    await db.setStreamAiCategory(old, 'robot', []);
    assert.deepStrictEqual(await shown(old), ['irl', false], "an 'irl' picked today wins");
    await db.run("UPDATE streams SET created_at = '2026-07-01 10:00:00' WHERE id = ?", [old]);
    assert.deepStrictEqual(await shown(old), ['robot', true], "the old 'irl' default lets the AI's read show");
    // Streams that went live since then from an old slot or channel carry that copied default, with a new date.
    const copiedFrom = async ({ slotCategory, slotBorn, channelCategory, channelBorn }) => {
        const slot = await db.createManagedStream({ user_id: 9301, channel_id: ch.id, title: 'Old', category: slotCategory, protocol: 'webrtc', stream_key: `k${Math.random()}`.padEnd(32, 'k') });
        const slotId = Number(slot.lastInsertRowid || slot.id);
        await db.run('UPDATE managed_streams SET created_at = ? WHERE id = ?', [slotBorn, slotId]);
        await db.run('UPDATE channels SET category = ?, created_at = ? WHERE id = ?', [channelCategory, channelBorn, ch.id]);
        const id = Number((await db.createStream({ user_id: 9301, channel_id: ch.id, managed_stream_id: slotId, title: 'S', category: 'irl', protocol: 'webrtc' })).lastInsertRowid);
        await db.setStreamAiCategory(id, 'robot', []);
        return shown(id);
    };
    assert.deepStrictEqual(await copiedFrom({ slotCategory: 'irl', slotBorn: '2026-06-01 00:00:00', channelCategory: null, channelBorn: '2026-12-01 00:00:00' }), ['robot', true],
        "an old slot's copied default lets the AI's read show");
    assert.deepStrictEqual(await copiedFrom({ slotCategory: null, slotBorn: '2026-12-01 00:00:00', channelCategory: 'irl', channelBorn: '2026-06-01 00:00:00' }), ['robot', true],
        "an Auto slot on an old channel: the channel's copied default lets the AI's read show");
    assert.deepStrictEqual(await copiedFrom({ slotCategory: 'irl', slotBorn: '2026-12-01 00:00:00', channelCategory: 'irl', channelBorn: '2026-06-01 00:00:00' }), ['irl', false],
        "a new slot's 'irl' is a pick, whatever the old channel says");
    await db.run('UPDATE channels SET category = NULL, created_at = ov_now() WHERE id = ?', [ch.id]);

    // The stream report reads the same answer: a finished stream with an old slot's copied 'irl' reports the AI's
    // read, as the lists do, and not the copied default (its raw streams row knows nothing of the slot).
    {
        const recap = require('../server/recap/recap');
        const chatReads = require('../server/chat/chat-reads');
        chatReads.streamStats = async () => ({ messages: 0, chatters: 0, sounds: 0 });
        chatReads.topChatters = async () => [];
        const media = require('../server/media-client');
        media.listVods = async () => ({ vods: [] });
        media.listClips = async () => ({ clips: [] });
        const slot = await db.createManagedStream({ user_id: 9301, channel_id: ch.id, title: 'Old', category: 'irl', protocol: 'webrtc', stream_key: 'r'.repeat(32) });
        const slotId = Number(slot.lastInsertRowid || slot.id);
        await db.run("UPDATE managed_streams SET created_at = '2026-06-01 00:00:00' WHERE id = ?", [slotId]);
        const ended = Number((await db.createStream({ user_id: 9301, channel_id: ch.id, managed_stream_id: slotId, title: 'S', category: 'irl', protocol: 'webrtc' })).lastInsertRowid);
        await db.setStreamAiCategory(ended, 'robot', []);
        await db.run("UPDATE streams SET is_live = 0, ended_at = ov_now(), duration_seconds = 600 WHERE id = ?", [ended]);
        assert.deepStrictEqual(await shown(ended), ['robot', true]);
        assert.strictEqual((await recap.gather(ended)).stream.category, 'robot', "the report of a stream with an old slot's copied 'irl' shows the AI's read, as the lists do");
        // A resumed broadcast reports its terminal part, which is a raw row of the chain: the same rule holds.
        const resumed = Number((await db.createStream({ user_id: 9301, channel_id: ch.id, managed_stream_id: slotId, title: 'S', category: 'irl', protocol: 'webrtc' })).lastInsertRowid);
        await db.setStreamAiCategory(resumed, 'music', []);
        await db.run("UPDATE streams SET is_live = 0, broadcast_id = ?, started_at = datetime('now', '+1 second'), ended_at = datetime('now', '+2 seconds'), duration_seconds = 1 WHERE id = ?", [ended, resumed]);
        assert.strictEqual((await recap.gather(ended)).stream.category, 'music', "the terminal part's report follows the rule too");
        await db.run('UPDATE streams SET category = ? WHERE id = ?', ['building', resumed]);
        assert.strictEqual((await recap.gather(ended)).stream.category, 'building', "a pick on the terminal part wins in the report");
    }

    // The go-live paths copy a slot's or channel's pick into the new stream, and never an untouched one.
    assert.strictEqual(rule.pickedCategory({ category: 'music', created_at: '2026-12-01 00:00:00' }), 'music');
    assert.strictEqual(rule.pickedCategory({ category: 'irl', created_at: '2026-06-01 00:00:00' }), null, 'an old slot\'s default is not copied');
    assert.strictEqual(rule.pickedCategory({ category: 'irl', created_at: '2026-09-02 00:00:00' }), 'irl');
    assert.strictEqual(rule.pickedCategory({ category: 'other' }), null);
    assert.strictEqual(rule.pickedCategory(null), null);
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/streams', require('../server/streaming/routes'));
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const goLive = async (userId, { slotCategory, channelCategory, born }) => {
        await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE
            VALUES (?, ?, ?, ?, 'x', 'streamer')`).run(userId, `golive${userId}`, `golive${userId}`, `golive${userId}@x`);
        const c = await db.ensureChannel(userId);
        const slot = await db.createManagedStream({ user_id: userId, channel_id: c.id, title: 'Main', category: slotCategory, protocol: 'webrtc', stream_key: String(userId).repeat(32).slice(0, 32) });
        const slotId = Number(slot.lastInsertRowid || slot.id);
        await db.run('UPDATE channels SET category = ? WHERE id = ?', [channelCategory, c.id]);
        if (born) { await db.run('UPDATE channels SET created_at = ? WHERE id = ?', [born, c.id]); await db.run('UPDATE managed_streams SET created_at = ? WHERE id = ?', [born, slotId]); }
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api/streams`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-test-user': String(userId) },
            body: JSON.stringify({ managed_stream_id: slotId, title: 'Go' }) });
        assert.strictEqual(r.status, 201, await r.clone().text());
        const id = Number((await r.json()).stream.id);
        await db.setStreamAiCategory(id, 'desktop', []);
        return [(await db.get('SELECT category FROM streams WHERE id = ?', [id])).category, ...(await shown(id))];
    };
    try {
        assert.deepStrictEqual(await goLive(9311, { slotCategory: 'music', channelCategory: 'irl', born: null }), ['music', 'music', false], "the slot's pick carries over");
        assert.deepStrictEqual(await goLive(9312, { slotCategory: null, channelCategory: 'gaming', born: null }), ['gaming', 'gaming', false], "an Auto slot takes the channel's pick");
        assert.deepStrictEqual(await goLive(9313, { slotCategory: 'irl', channelCategory: 'irl', born: '2026-05-01 12:00:00' }), [null, 'desktop', true],
            "an old slot's and channel's untouched 'irl' is not copied: the AI's read shows");
        assert.deepStrictEqual(await goLive(9314, { slotCategory: 'other', channelCategory: null, born: null }), [null, 'desktop', true], 'Other is not copied either');
    } finally { server.close(); }
    assert.match(fs.readFileSync(path.join(__dirname, '..', 'server', 'streaming', 'whip-handler.js'), 'utf8'), /category: require\('\.\/category'\)\.pickedCategory\(managedStream\)/, 'WHIP copies only a pick');
    assert.match(fs.readFileSync(path.join(__dirname, '..', 'server', 'openre', 'mirror.js'), 'utf8'), /category: require\('\.\.\/streaming\/category'\)\.pickedCategory\(slot\)/, 'the OpenRe mirror copies only a pick');

    // A recording's stream row and a channel row (home, star, prompts) read the same rule as the SQL lists.
    const row = await db.getStreamById(picked);
    assert.deepStrictEqual(rule.shownCategory(row), { category: 'gaming', inferred: false }, 'recordings read the pick off a listing row');
    assert.deepStrictEqual(rule.shownCategory(await db.getStreamById(later)), { category: 'outdoors', inferred: true });
    assert.strictEqual(db.effectiveCategory(row), 'gaming');
    await db.run('UPDATE channels SET category = ?, ai_category = ? WHERE id = ?', ['music', 'irl', ch.id]);
    const chRow = await db.get(`SELECT ${rule.categorySql('c')} AS shown, ${rule.inferredSql('c')} AS inferred FROM channels c WHERE c.id = ?`, [ch.id]);
    assert.deepStrictEqual([chRow.shown, !!chRow.inferred], ['music', false], "a channel's pick beats its AI read");
    assert.deepStrictEqual(rule.shownCategory(await db.getChannelByUserId(9301)), { category: 'music', inferred: false });

    // SQL and JS make the same decision on every kind of row.
    const cases = [[null, null], [null, 'gaming'], ['', 'gaming'], ['other', 'gaming'], ['OTHER', null], ['unset', 'music'], ['travel', 'music'],
        ['irl', 'music'], ['irl', null], [' Gaming ', 'music']];
    for (const [category, ai] of cases) for (const created of ['2026-07-01 00:00:00', '2026-12-23 00:00:00']) {
        const r = await db.get(`SELECT ${rule.categorySql('t')} AS shown, ${rule.inferredSql('t')} AS inferred
            FROM (SELECT ?::text AS category, ?::text AS ai_category, ?::text AS created_at) t`, [category, ai, created]);
        const js = rule.shownCategory({ category, ai_category: ai, created_at: created });
        assert.strictEqual(!!r.inferred, js.inferred, `inferred agrees for ${JSON.stringify([category, ai, created])}`);
        if (js.inferred) assert.strictEqual(r.shown, js.category);
        else assert.strictEqual(String(r.shown ?? '').trim() || null, js.category, `shown agrees for ${JSON.stringify([category, ai, created])}`);
    }

    // The channel page's pill: a picked category that matches the AI's read is not called "inferred".
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-channel.js'), 'utf8');
    const start = src.indexOf('function _isInferredCategory(');
    const end = src.indexOf('\n', src.indexOf('function _channelCategory(')) + 1;
    const ctx = {};
    vm.createContext(ctx);
    vm.runInContext(`${src.slice(start, end)}\nthis.inferred = _isInferredCategory; this.channel = _channelCategory;`, ctx);
    assert.strictEqual(ctx.inferred({ category: 'gaming', ai_category: 'gaming', category_inferred: false }), false, 'picked gaming, AI also said gaming');
    assert.strictEqual(ctx.inferred({ category: 'gaming', ai_category: 'gaming', category_inferred: true }), true);
    assert.deepStrictEqual({ ...ctx.channel({ category: 'music', ai_category: 'irl', shown_category: 'music', category_inferred: false }) }, { value: 'music', inferred: false });
    const appChannel = src.slice(src.indexOf('function _setChannelPresence('));
    assert.ok(!/ch\.ai_category \|\| ch\.category/.test(appChannel), 'the live and offline pills read the server\'s shown_category');
    assert.match(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'home-featured.js'), 'utf8'), /const inferred = s\.category_inferred != null \? !!s\.category_inferred/);

    console.log('category-pick-wins: the streamer\'s category comes before the AI\'s; no pick, Other and the old default let the AI\'s show');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });

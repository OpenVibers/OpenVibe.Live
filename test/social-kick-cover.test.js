'use strict';
/**
 * The Kick card's fallback cover (M3-1220-A, review round 3, 12-21), through the real preview route on a migrated
 * database: GET /api/social/preview/:username/:index for a Kick link Kick reports live with no picture.
 *
 *   1. Only the live-acked restream session of that very stream to that very enabled Kick destination of its own
 *      slot, running that row as it stands, proves output. An OpenRestream viewer row (a platform, no channel), a
 *      destination of another slot, a re-keyed or disabled destination, or a session not yet live prove nothing.
 *   2. A stop, edit, reassignment or disable that lands during ANY database read of the lookup takes the cover away,
 *      and a frame that rotates meanwhile keeps it (the current frame).
 *   3. The cover asks the thumbnail route for a live frame only (?live=1), and a live Kick card with no cover is
 *      cached 30 s, not five minutes, so an open card that asks again can get its cover.
 *   4. The channel's OpenVibe card beside it is never cached anywhere (no-store, review #1624 (2)): a profile can go
 *      private at any moment, and the Kick rules above do not reach it.
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

process.env.NODE_ENV = 'test';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-kick-cover-'));
if (!process.env.DATABASE_URL) process.env.DATA_DIR = tmp;
console.warn = () => {};

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const egress = require('../server/net/egress');
    egress.fetchText = async (url) => (String(url).includes('kick.com/api/v2/channels/alex')
        ? { status: 200, url, headers: {}, text: JSON.stringify({ user: { username: 'alex' }, followers_count: 10, livestream: { is_live: true, session_title: 'Hi there', viewer_count: 5, thumbnail: null } }) }
        : { status: 503, url, headers: {}, text: '' });
    // OpenRestream's per-destination viewer read, as it answers: a platform and a count, no channel and no destination.
    const dv = require('../server/openre/destination-viewers');
    let openreKick = false;
    dv.destinationsForSlot = async () => ({ destinations: openreKick ? [{ platform: 'kick', viewers: 5, at: new Date(Date.now() + 1000).toISOString() }] : [], complete: true });
    const manager = require('../server/streaming/restream-manager');
    const { cleanSocialLinks } = require('../server/social/links');

    await db.createUser({ username: 'alex', display_name: 'Alex', stream_key: 'alex'.padEnd(32, '0') });
    const user = await db.get('SELECT id FROM users WHERE username = ?', ['alex']);
    const uid = Number(user.id);
    const ch = await db.ensureChannel(uid);
    await db.run('UPDATE channels SET social_links = ? WHERE id = ?', [cleanSocialLinks({ links: [{ kind: 'kick', handle: 'alex' }, { kind: 'openvibe', handle: 'alex' }] }), ch.id]);
    const slot = async (slug) => {
        await db.createManagedStream({ user_id: uid, channel_id: ch.id, slug, title: slug.toUpperCase(), stream_key: `slot-${slug}`.padEnd(32, '0') });
        return Number((await db.get('SELECT id FROM managed_streams WHERE slug = ? AND user_id = ?', [slug, uid])).id);
    };
    const slotA = await slot('a');
    const slotB = await slot('b');

    const app = require('express')();
    app.use('/api/social', require('../server/social/routes').router);
    // Network's public profile API, as the OpenVibe adapter reads it (OV_NETWORK_INTERNAL_URL), on this same server.
    app.get('/net/api/v1/profiles/:name', (req, res) => res.json({ profile: { username: req.params.name, display_name: 'Alex', private: false, items: { count: 1, more: false }, showcase: [{ instance_id: 'inv_1', definition_id: 'itd_1', name: 'Void Crown', rarity: 'legendary', kind_name: 'Hat', art: { emoji: '🕳️' } }] } }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    process.env.OV_NETWORK_INTERNAL_URL = `http://127.0.0.1:${server.address().port}/net`;
    const ask = async (index = 0) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api/social/preview/alex/${index}`);
        assert.strictEqual(r.status, 200);
        return { body: await r.json(), cache: r.headers.get('cache-control') };
    };

    // Each check starts from a clean broadcast: stream S live on slot A, Kick destination D of slot A, the session S:D.
    let S; let D;
    const KEY = 'sk_test_kick_one';
    const fresh = async ({ sessionStatus = 'live', destSlot = slotA, streamSlot = slotA } = {}) => {
        manager.sessions.clear();
        openreKick = false;
        await db.run('UPDATE streams SET is_live = 0 WHERE user_id = ?', [uid]);
        await db.run('DELETE FROM restream_destinations WHERE user_id = ?', [uid]);
        await db.run('UPDATE users SET is_banned = 0 WHERE id = ?', [uid]);
        await db.createStream({ user_id: uid, channel_id: ch.id, managed_stream_id: streamSlot, title: 'Live', protocol: 'rtmp' });
        S = Number((await db.get('SELECT id FROM streams WHERE user_id = ? AND is_live = 1 ORDER BY id DESC LIMIT 1', [uid])).id);
        await db.run('UPDATE streams SET thumbnail_url = ? WHERE id = ?', [`/api/thumbnails/stream-${S}-111.jpg`, S]);
        await db.createRestreamDestination(uid, { platform: 'kick', managed_stream_id: destSlot, server_url: 'rtmps://ingest.kick.example/app', stream_key: KEY, channel_url: 'https://kick.com/alex', enabled: 1 });
        const row = await db.get('SELECT * FROM restream_destinations WHERE user_id = ? ORDER BY id DESC LIMIT 1', [uid]);
        D = Number(row.id);
        if (sessionStatus) manager.sessions.set(`${S}:${D}`, { key: `${S}:${D}`, streamId: S, destId: D, destination: { ...row }, status: sessionStatus });
    };
    const cover = (n = 111) => `/api/thumbnails/stream-${S}-${n}.jpg?live=1`;

    // Every database read the cover lookup makes (not the link list's), numbered; `land` runs just before read `at`.
    const realAll = db.all;
    let reads = 0; let land = null;
    db.all = async (sql, params) => {
        if (/restream_destinations|FROM streams/.test(sql)) {
            reads++;
            if (land && land.at === reads) { await land.change(); land.landed = true; }
        }
        return await realAll(sql, params);
    };
    const withLanding = async (at, change) => {
        reads = 0; land = { at, change, landed: false };
        try { const r = await ask(); return { ...r, landed: land.landed, reads }; } finally { land = null; }
    };

    let passed = 0;
    const check = async (name, fn) => { await fn(); passed++; console.log(`  ✓ ${name}`); };
    try {
        await check('a live-acked session of this stream to this enabled destination of its slot: the live frame, private 30 s', async () => {
            await fresh();
            const r = await ask();
            assert.deepStrictEqual([r.body.live.live, r.body.live.title, r.body.live.viewers], [true, 'Hi there', 5]);
            assert.strictEqual(r.body.live.thumbnail, cover(), 'the stream\'s own live frame, asked for as a live frame only');
            assert.strictEqual(r.cache, 'private, max-age=30');
        });
        await check('(1) an OpenRestream platform-level viewer row proves nothing: no cover', async () => {
            await fresh({ sessionStatus: null });
            openreKick = true;
            const r = await ask();
            assert.strictEqual(r.body.live.thumbnail, null, 'a Kick viewer row names no channel and no destination');
            assert.strictEqual(r.cache, 'public, max-age=30', 'a live Kick card with no cover is asked again soon, not in five minutes');
        });
        await check('(1) a destination of another slot, or of no slot, proves nothing for this stream', async () => {
            await fresh({ destSlot: slotB });
            assert.strictEqual((await ask()).body.live.thumbnail, null, 'reassigned to slot B while the session of slot A\'s stream runs');
            await fresh({ destSlot: null });
            assert.strictEqual((await ask()).body.live.thumbnail, null, 'an account-wide destination is not slot A\'s');
            await fresh({ destSlot: null, streamSlot: null });
            assert.strictEqual((await ask()).body.live.thumbnail, cover(), 'no slot to no slot: as the manager picks them');
        });
        await check('(1) the session must be current, live and running the row as it stands', async () => {
            await fresh({ sessionStatus: 'starting' });
            assert.strictEqual((await ask()).body.live.thumbnail, null, 'not yet live-acked');
            await fresh();
            manager.sessions.get(`${S}:${D}`).destination.stream_key = 'sk_old_key';
            assert.strictEqual((await ask()).body.live.thumbnail, null, 'the destination was re-keyed after the session started');
            await fresh();
            manager.sessions.get(`${S}:${D}`).destination.channel_url = 'https://kick.com/someone';
            assert.strictEqual((await ask()).body.live.thumbnail, null, 'the session runs another channel');
            await fresh();
            const s = manager.sessions.get(`${S}:${D}`); manager.sessions.delete(`${S}:${D}`); manager.sessions.set(`${S + 1000}:${D}`, { ...s, key: `${S + 1000}:${D}`, streamId: S + 1000 });
            assert.strictEqual((await ask()).body.live.thumbnail, null, 'a session of another stream');
            await fresh();
            await db.run('UPDATE restream_destinations SET enabled = 0 WHERE id = ?', [D]);
            assert.strictEqual((await ask()).body.live.thumbnail, null, 'a disabled destination');
            await fresh();
            await db.run('UPDATE users SET is_banned = 1 WHERE id = ?', [uid]);
            assert.strictEqual((await ask()).body.live.thumbnail, null, 'the live cards\' gate still applies');
        });
        await check('(1) a stream whose pictures only its streamer and staff may see gives the public card no cover', async () => {
            await fresh();
            await db.run('UPDATE managed_streams SET unlisted = true WHERE id = ?', [slotA]);
            try {
                const r = await ask();
                assert.strictEqual(r.body.live.thumbnail, null, 'an unlisted slot\'s stream: its number never reaches the page');
                assert.strictEqual(r.cache, 'public, max-age=30');
            } finally { await db.run('UPDATE managed_streams SET unlisted = false WHERE id = ?', [slotA]); }
            await fresh();
            await db.run('UPDATE streams SET kept_unlisted = true WHERE id = ?', [S]);
            assert.strictEqual((await ask()).body.live.thumbnail, null, 'a session kept unlisted');
            await db.run('UPDATE streams SET kept_unlisted = false WHERE id = ?', [S]);
            await fresh();
            await db.run("UPDATE managed_streams SET kind = 'agent' WHERE id = ?", [slotA]);
            try {
                assert.strictEqual((await ask()).body.live.thumbnail, null, 'an agent slot with no agent row reads as private');
            } finally { await db.run("UPDATE managed_streams SET kind = 'normal' WHERE id = ?", [slotA]); }
        });
        const changes = {
            stop: async () => { const s = manager.sessions.get(`${S}:${D}`); if (s) s.status = 'stopped'; manager.sessions.delete(`${S}:${D}`); },
            edit: async () => { await db.run("UPDATE restream_destinations SET channel_url = 'https://kick.com/someone' WHERE id = ?", [D]); },
            reassign: async () => { await db.run('UPDATE restream_destinations SET managed_stream_id = ? WHERE id = ?', [slotB, D]); },
            disable: async () => { await db.run('UPDATE restream_destinations SET enabled = 0 WHERE id = ?', [D]); },
            rekey: async () => { await db.run("UPDATE restream_destinations SET stream_key = 'sk_new_key' WHERE id = ?", [D]); },
            'stream end': async () => { await db.run('UPDATE streams SET is_live = 0 WHERE id = ?', [S]); },
        };
        for (const [name, change] of Object.entries(changes)) {
            await check(`(2) ${/^[aeiou]/.test(name) ? 'an' : 'a'} ${name} that lands during any read of the lookup takes the cover away`, async () => {
                let landedSomewhere = false;
                for (let at = 1; at <= 4; at++) {
                    await fresh();
                    const r = await withLanding(at, change);
                    if (r.landed) { landedSomewhere = true; assert.strictEqual(r.body.live.thumbnail, null, `${name} during read ${at} of ${r.reads}`); }
                    else assert.strictEqual(r.body.live.thumbnail, cover(), `no ${name}: the cover stands (${r.reads} reads)`);
                }
                assert.ok(landedSomewhere);
            });
        }
        await check('(2) a frame that rotates during the lookup keeps the cover: the current frame', async () => {
            for (let at = 1; at <= 4; at++) {
                await fresh();
                const r = await withLanding(at, async () => { await db.run('UPDATE streams SET thumbnail_url = ? WHERE id = ?', [`/api/thumbnails/stream-${S}-222.jpg`, S]); });
                assert.strictEqual(r.body.live.thumbnail, cover(r.landed ? 222 : 111), `rotation during read ${at}`);
            }
        });
        await check('(4) the OpenVibe card beside a covered Kick card is no-store, and Kick keeps its own rule', async () => {
            await fresh();
            const kick = await ask(0);
            assert.strictEqual(kick.cache, 'private, max-age=30', 'the Kick cover rule still applies to the Kick card');
            const ov = await ask(1);
            assert.strictEqual(ov.body.kind, 'openvibe');
            assert.deepStrictEqual(ov.body.tiles.map((t) => t.name), ['Void Crown'], 'the inventory card itself renders');
            assert.strictEqual(ov.cache, 'no-store', 'a profile that goes private stops showing at once, in browsers and at the edge too');
        });
    } finally {
        db.all = realAll;
        server.close();
        manager.sessions.clear();
    }
    console.log(`social-kick-cover: ${passed} checks passed`);
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });

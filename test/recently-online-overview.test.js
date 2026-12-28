'use strict';
/**
 * GET /api/streams/recently-online shows a card's AI overview only when the channel page would
 * (server/streaming/routes.js recentOverviews → media-proxy/hidden-streams.js overviewFor): not while a stream it may tell
 * of is hidden now, not when Media cannot say, and not when the streamer set their AI overview to hide. 12-24 audit: the
 * cards read streamer_overviews straight and the home page showed the text to everyone.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/recently-online-overview.test.js
 */
const assert = require('assert');
const http = require('http');
const express = require('express');

process.env.NODE_ENV = 'test';
console.warn = () => {};
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };

const db = require('../server/db/database');
const { FALLBACK_CHANNEL_LINE } = require('../server/ai/channel-line');

(async () => {
    await db.initDb();
    const names = ['ann', 'bob', 'cat', 'dan', 'eve', 'fay', 'gus'];
    const uid = {}, sid = {};
    for (const [i, name] of names.entries()) {
        await db.createUser({ username: name, email: `${name}@x`, password_hash: 'x', display_name: name, stream_key: name.padEnd(32, '0') });
        uid[name] = (await db.get('SELECT id FROM users WHERE username = ?', [name])).id;
        await db.ensureChannel(uid[name]);
        const channel = await db.getChannelByUserId(uid[name]);
        sid[name] = Number((await db.createStream({ user_id: uid[name], channel_id: channel.id, title: `${name} show`, protocol: 'rtmp' })).lastInsertRowid);
        await db.endStream(sid[name]);
        if (name !== 'dan') {
            // Written from public pastes only, about streams that were all public then.
            await db.run(`INSERT INTO streamer_overviews (user_id, overview, overview_short, model, sources, generated_at)
                VALUES (?, ?, ?, 'x', '{"public_pastes":true,"without":[]}', ov_now())`,
                [uid[name], `${name} streams late-night Rust raids with the whole crew. Chat picks the targets ${i}.`, `Late-night Rust raids with the whole crew, number ${i}.`]);
        }
    }
    await db.updateChannel(uid.bob, { ai_overview_pref: 'hide' });
    await db.updateChannel(uid.cat, { hide_ai_overview: 1 });

    // OpenVibe.Media: every recording public, until one is made private.
    const media = require('../server/media-client');
    const visibility = {};
    for (const n of names) visibility[n] = 'public';
    let down = new Set(), hang = new Set(), slow = null;
    media.listVods = async (q = {}) => {
        const name = names.find((n) => uid[n] === Number(q.user_id));
        if (!name) return { vods: [], total: 0 };
        if (down.has(name)) throw new media.MediaApiError('Media unreachable', 0);
        if (hang.has(name)) return new Promise(() => {});
        if (slow && slow.name === name) await slow.wait();
        const v = { id: 900 + names.indexOf(name), user_id: uid[name], stream_id: sid[name], visibility: visibility[name], is_public: visibility[name] === 'public', status: 'ready', duration_seconds: 60 };
        return { vods: [v], total: 1 };
    };
    const lookups = require('../server/media-proxy/lookups');
    lookups.publicVodsForStreams = async () => new Map();
    lookups.publicPartsForStreams = async () => new Map();
    const hidden = require('../server/media-proxy/hidden-streams');

    const app = express();
    app.use('/api/streams', require('../server/streaming/routes'));
    const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
    const cards = async () => {
        hidden._reset();
        const res = await fetch(`http://127.0.0.1:${server.address().port}/api/streams/recently-online?limit=20`);
        assert.strictEqual(res.status, 200);
        const body = await res.json();
        return Object.fromEntries(body.streamers.map((s) => [s.username, s]));
    };
    const none = (card, why) => assert.deepStrictEqual([card.ai_overview, card.ai_overview_short], [null, null], why);
    try {
        let c = await cards();
        assert.ok(c.ann.ai_overview.includes('Rust raids') && c.ann.ai_overview_short.includes('number 0'), 'an allowed overview is shown');
        none(c.bob, 'the streamer set their AI overview to hide');
        none(c.cat, 'hide_ai_overview is set');
        assert.strictEqual(c.dan.ai_overview_short, FALLBACK_CHANNEL_LINE, 'no overview stored: the plain line, as before');
        assert.ok(c.eve.ai_overview_short.includes('number 4'));

        // The recording is made private after the overview was written: the card says what the channel page says.
        visibility.ann = 'private';
        c = await cards();
        assert.strictEqual(await hidden.overviewFor(uid.ann), null, 'the channel page withholds it');
        none(c.ann, 'a hidden stream and a stale overview row: nothing on the card');
        assert.ok(!JSON.stringify(c.ann).includes('Rust'), 'no word of it anywhere on the card');
        assert.ok(c.eve.ai_overview_short.includes('number 4'), 'other cards are unchanged');

        // Media failing or not answering in time is not "nothing hidden".
        down = new Set(['eve']); hang = new Set(['fay']);
        const t0 = Date.now();
        c = await cards();
        assert.ok(Date.now() - t0 < 6000, 'a hanging Media does not hold the page');
        none(c.eve, 'Media down: withheld');
        none(c.fay, 'Media too slow: withheld');
        assert.ok(c.gus.ai_overview_short.includes('number 6'));
        down = new Set(); hang = new Set();

        // The streamer hides it while the check waits on Media: the reply follows the switch.
        let release;
        slow = { name: 'gus', wait: () => new Promise((r) => { release = r; }) };
        const pending = cards();
        while (!release) await new Promise((r) => setTimeout(r, 10));
        await db.updateChannel(uid.gus, { ai_overview_pref: 'hide' });
        release();
        c = await pending;
        none(c.gus, 'hidden while it waited');
        slow = null;

        console.log('recently-online overview: all checks passed');
    } finally { server.close(); }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });

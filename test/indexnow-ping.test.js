/**
 * IndexNow on go-live (12-17, M16): db.createStream pings the channel page through
 * server/indexnow-notify.js; banned and test accounts never ping; no client means nothing.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/indexnow-ping.test.js
 */
'use strict';
const assert = require('assert');
const db = require('../server/db/database');
const notify = require('../server/indexnow-notify');

(async () => {
    await db.initDb();
    const raw = db.getDb();
    const mk = async (id, username, extra = '') => {
        await raw.prepare(`INSERT INTO users (id, username, display_name, stream_key${extra ? ', ' + extra.split('=')[0] : ''})
            OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?${extra ? ', ' + extra.split('=')[1] : ''})`)
            .run(id, username, username, username.padEnd(32, 'k'));
    };
    await mk(9701, 'liveping');
    await mk(9702, 'bannedping', 'is_banned=1');
    await mk(9703, 'testping', 'is_test=1');

    const captured = [];
    const fake = { enabled: true, pingSoon(urls) { captured.push(...urls); return urls.length; } };
    notify.use(fake);

    assert.strictEqual(await notify.pingStreamStarted(9701), true, 'a normal streamer pings');
    assert.strictEqual(captured.length, 1);
    assert.ok(captured[0].endsWith('/@liveping'), captured[0]);
    assert.strictEqual(await notify.pingStreamStarted(9702), false, 'banned accounts never ping');
    assert.strictEqual(await notify.pingStreamStarted(9703), false, 'test accounts never ping');
    assert.strictEqual(captured.length, 1);
    notify.use(null);
    assert.strictEqual(await notify.pingStreamStarted(9701), false, 'no client, no ping');
    assert.strictEqual(captured.length, 1);

    // The funnel: creating a stream (every fresh broadcast's path) pings without being awaited by the caller.
    notify.use(fake);
    await db.ensureChannel(9701);
    const created = await db.createStream({ user_id: 9701, title: 'Ping test', protocol: 'rtmp' });
    assert.ok(created.lastInsertRowid > 0);
    await new Promise((ok) => setTimeout(ok, 100));
    assert.strictEqual(captured.length, 2, 'createStream pinged the channel page');
    assert.ok(captured[1].endsWith('/@liveping'), captured[1]);

    console.log('indexnow ping (Live): go-live pings the channel, banned/test/disabled never do');
})().catch((e) => { console.error(e); process.exit(1); });

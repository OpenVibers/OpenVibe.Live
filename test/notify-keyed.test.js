'use strict';
/**
 * The keyed notify helpers return the WRITE promise (02:05): a caller that awaits
 * upsertNotification() must not proceed to resolveNotification() until the upsert
 * POST has actually settled -- a slow upsert landing after its resolve would leave
 * an active warning standing after recovery. The person is addressed directly by
 * network_user_id, so no database is touched.
 *   node test/notify-keyed.test.js
 */
const assert = require('assert');
process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';
process.env.OV_NETWORK_INTERNAL_URL = 'http://network.test';
process.env.DATA_DIR = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'ov-notify-keyed-'));

const posts = [];
let failPush = false;
let releaseUpsert;
const held = new Promise((r) => { releaseUpsert = r; });
const realFetch = global.fetch;
global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('/oauth/token')) return { ok: true, status: 200, json: async () => ({ access_token: 'tok', token_type: 'Bearer', expires_in: 3600 }) };
    posts.push(u);
    if (u.includes('/internal/notifications/upsert')) await held;
    if (u.includes('/internal/notifications/push') && failPush) return { ok: false, status: 500, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
};

const notify = require('../server/utils/notify');
const tick = () => new Promise((r) => setTimeout(r, 30));

(async () => {
    let settled = false;
    const p = notify.upsertNotification({ network_user_id: 5, key: 'stream-no-sound:alice', type: 'STREAM_NO_SOUND', title: 'No sound' })
        .then(() => { settled = true; });
    await tick(); await tick();
    assert.strictEqual(settled, false, 'the upsert promise waits for its held POST (02:05)');
    assert.deepStrictEqual(posts.filter((u) => u.includes('upsert')).length, 1, 'the upsert POST is in flight');
    releaseUpsert();
    await p;
    assert.strictEqual(settled, true, 'the upsert promise settles once the POST answers');
    await notify.resolveNotification({ network_user_id: 5, key: 'stream-no-sound:alice' });
    const order = posts.map((u) => u.includes('upsert') ? 'upsert' : u.includes('resolve') ? 'resolve' : u);
    assert.deepStrictEqual(order, ['upsert', 'resolve'], 'an awaited upsert lands before its resolve is even sent');
    // The legacy push reports delivery (03:10): audio-health gates its 6 h cooldown on it.
    assert.strictEqual(await notify.pushNotification({ network_user_id: 5, type: 'STREAM_SUMMARY', title: 'No sound', message: 'x' }), true, 'a taken legacy push reports true');
    failPush = true;
    assert.strictEqual(await notify.pushNotification({ network_user_id: 5, type: 'STREAM_SUMMARY', title: 'No sound', message: 'x' }), false, 'a refused legacy push reports false');
    global.fetch = realFetch;
    console.log('notify-keyed: helpers return the write promise; a held upsert blocks its resolve');
})().catch((e) => { console.error(e); process.exit(1); });

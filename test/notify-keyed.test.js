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
let resolveStatus = 200;
let upsertMode = 'ok';   // ok | refuse | throw (07:42: the real adapter's three outcomes)
let releaseUpsert;
const held = new Promise((r) => { releaseUpsert = r; });
const realFetch = global.fetch;
global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('/oauth/token')) return { ok: true, status: 200, json: async () => ({ access_token: 'tok', token_type: 'Bearer', expires_in: 3600 }) };
    posts.push(u);
    if (u.includes('/internal/notifications/upsert')) {
        if (upsertMode === 'throw') throw new Error('request timed out');
        if (upsertMode === 'refuse') return { ok: false, status: 500, json: async () => ({}) };
        if (upsertMode === 'refuse400') return { ok: false, status: 400, json: async () => ({}) };
        await held;
    }
    if (u.includes('/internal/notifications/push') && failPush) return { ok: false, status: 500, json: async () => ({}) };
    if (u.includes('/internal/notifications/resolve')) return { ok: resolveStatus >= 200 && resolveStatus < 300, status: resolveStatus, json: async () => ({}) };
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
    // The resolve helper reports delivery explicitly (04:46): 200 and 404 (never
    // created) are delivered; a 500 is not, so callers keep their retry marker.
    assert.strictEqual(await notify.resolveNotification({ network_user_id: 5, key: 'stream-no-sound:alice' }), true, 'a taken resolve reports true');
    resolveStatus = 404;
    assert.strictEqual(await notify.resolveNotification({ network_user_id: 5, key: 'stream-no-sound:alice' }), true, 'a 404 resolve (never created) reports true');
    resolveStatus = 500;
    assert.strictEqual(await notify.resolveNotification({ network_user_id: 5, key: 'stream-no-sound:alice' }), false, 'a refused resolve reports false');
    // Tri-state outcome (07:42): landed=true, answered-refusal=false, timeout='unknown' --
    // never collapsed, or audio-health treats a late-landing write as refused.
    upsertMode = 'throw';
    assert.strictEqual(await notify.upsertNotification({ network_user_id: 5, key: 'k', type: 'T', title: 't' }), 'unknown', 'a timed-out upsert reports unknown, not refused');
    upsertMode = 'refuse';
    assert.strictEqual(await notify.upsertNotification({ network_user_id: 5, key: 'k', type: 'T', title: 't' }), 'unknown', 'a 500 after possible commit reports unknown, not refused (07:52)');
    upsertMode = 'refuse400';
    assert.strictEqual(await notify.upsertNotification({ network_user_id: 5, key: 'k', type: 'T', title: 't' }), false, 'a 4xx refusal reports false');
    upsertMode = 'ok';
    assert.strictEqual(await notify.upsertNotification({ network_user_id: 5, key: 'k', type: 'T', title: 't' }), true, 'a taken upsert reports true');
    global.fetch = realFetch;
    console.log('notify-keyed: helpers return the write promise; a held upsert blocks its resolve');
})().catch((e) => { console.error(e); process.exit(1); });

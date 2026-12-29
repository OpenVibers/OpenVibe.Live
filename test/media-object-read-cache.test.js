'use strict';
const assert = require('node:assert/strict');

process.env.MEDIA_URL = 'http://media.fixture.invalid';
process.env.MEDIA_APP_ID = 'live';
delete process.env.OV_OAUTH_CLIENT_SECRET;
const media = require('../server/media-client');
const originalFetch = globalThis.fetch;
const originalNow = Date.now;
let now = 1_800_000_000_000;
Date.now = () => now;
const HOUR = 3600000;
const calls = [];
const records = new Map();
let limited = null, hold = null, writeHold = null;
const id = n => 'med_' + String(n).padStart(26, '0');
const publicRecord = n => ({
    id: id(n), app_id: 'live', legacy_ref: 'legacy:live:vod:' + n,
    visibility: 'public', lifecycle_status: 'ready', public_url: 'https://media.fixture.invalid/o/' + id(n),
    metadata: { title: 'Picture ' + n },
});
const reply = (status, data, headers = {}) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...headers } });
globalThis.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    assert.equal(u.origin, 'http://media.fixture.invalid', 'no external requests');
    const key = decodeURIComponent(u.pathname.split('/').at(-1));
    const method = opts.method || 'GET';
    const actor = opts.headers?.['X-OV-User-Id'] || null;
    calls.push({ key, method, actor, path: u.pathname });
    if (method !== 'GET') {
        if (writeHold && writeHold.key === key) { const w = writeHold; writeHold = null; await w.promise; records.delete(key); }
        return reply(200, { ok: true });
    }
    if (limited) return reply(429, { error: 'fixture limit' }, { 'Retry-After': limited });
    const record = records.get(key);
    if (hold && hold.key === key) { const current = hold; hold = null; await current.promise; }
    if (!record) return reply(404, { error: 'fixture missing' });
    if (record.visibility !== 'public' && record.owner && String(record.owner.user_id) !== actor && actor != null) return reply(403, { error: 'fixture refused' });
    return reply(200, { ...record, ...(actor ? { fixture_asker: actor } : {}) });
};
const count = key => calls.filter(c => c.method === 'GET' && c.key === key).length;
const read = (i, opts) => media.getObjectV2(id(i), opts);
const missing = async p => assert.rejects(p, e => e.name === 'MediaApiError' && e.status === 404);
const refused = async p => assert.rejects(p, e => e.name === 'MediaApiError' && e.status === 403);
const temporary = async p => assert.rejects(p, e => e.name === 'MediaApiError' && [429, 503].includes(e.status));

(async () => {
    for (let i = 1; i <= 30; i++) records.set(id(i), publicRecord(i));
    for (let round = 0; round < 10; round++) {
        const page = await Promise.all(Array.from({ length: 30 }, (_, index) => read(index + 1)));
        assert.deepEqual(page.map(r => r.id), Array.from({ length: 30 }, (_, index) => id(index + 1)));
    }
    for (let i = 1; i <= 30; i++) assert.equal(count(id(i)), 1, 'ten pages read each ready public record once');
    assert.equal(calls.length, 30);

    records.set(id(31), publicRecord(31));
    let release; hold = { key: id(31), promise: new Promise(r => { release = r; }) };
    const a = read(31), b = read(31); await new Promise(r => setImmediate(r));
    release(); const [first, second] = await Promise.all([a, b]);
    assert.equal(count(id(31)), 1, 'two simultaneous public reads share one request');
    first.metadata.title = 'changed by one caller';
    assert.equal(second.metadata.title, 'Picture 31');
    assert.equal((await read(31)).metadata.title, 'Picture 31');
    assert.equal((await read(31, { actingUser: 4 })).fixture_asker, '4');
    assert.equal(count(id(31)), 2, 'even a public service hit does not answer a person-specific request');

    records.set(id(32), { ...publicRecord(32), visibility: 'private', public_url: null, owner: { user_id: 1 } });
    const mine = await read(32, { actingUser: 1 });
    assert.equal(mine.fixture_asker, '1');
    await refused(read(32, { actingUser: 2 }));
    await read(32, { actingUser: 1 });
    assert.equal(count(id(32)), 3, 'person-specific reads never shared');
    await Promise.all([read(32), read(32)]);
    assert.equal(count(id(32)), 5, 'private service responses are not shared even if concurrent');
    await read(32); assert.equal(count(id(32)), 6);
    records.set(id(33), { ...publicRecord(33), visibility: 'unlisted' });
    await Promise.all([read(33), read(33)]);
    assert.equal(count(id(33)), 2, 'unlisted is not public');
    records.set(id(34), { ...publicRecord(34), lifecycle_status: 'uploading' });
    await read(34); await read(34); assert.equal(count(id(34)), 2);
    records.set(id(35), { ...publicRecord(35), public_url: null });
    await read(35); await read(35); assert.equal(count(id(35)), 2, 'withheld public URL is not cacheable');

    await Promise.all([missing(read(36)), missing(read(40))]); await missing(read(36)); await missing(read(40));
    assert.equal(count(id(36)), 1, 'absence kept for a minute'); assert.equal(count(id(40)), 1, 'separate absent ids do not evict each other');
    now += 61_000; records.set(id(36), publicRecord(36)); assert.equal((await read(36)).id, id(36));
    assert.equal(count(id(36)), 2);

    // Retrying an object through the v1 endpoint must not reuse the v2 response.
    await media.getObject(id(1)); assert.equal(count(id(1)), 2);
    await read(1, { fresh: true }); assert.equal(count(id(1)), 3, 'fresh authority reads do not use stored metadata');
    await read(1, { signal: new AbortController().signal }); assert.equal(count(id(1)), 4, 'caller deadline bypasses sharing');

    // A local write forgets all aliases before/after it; an event forgets the canonical and legacy aliases.
    records.set('legacy:live:vod:2', publicRecord(2));
    await media.getObjectV2('legacy:live:vod:2'); records.delete(id(2)); records.delete('legacy:live:vod:2');
    media._forgetObjectReads([id(2)]);
    await missing(read(2)); await missing(media.getObjectV2('legacy:live:vod:2'));
    records.delete(id(3));
    await media.request('DELETE', '/objects/' + id(3)); await missing(read(3));

    // Invalidation while a lookup waits cannot let the old answer repopulate the cache.
    records.set(id(37), publicRecord(37));
    let unblock; hold = { key: id(37), promise: new Promise(r => { unblock = r; }) };
    const late = read(37); await new Promise(r => setImmediate(r));
    records.delete(id(37)); media._forgetObjectReads([id(37)]); unblock();
    await temporary(late); await missing(read(37));
    const alias = 'legacy:live:vod:44';
    records.set(alias, publicRecord(44));
    let releaseAlias; hold = { key: alias, promise: new Promise(r => { releaseAlias = r; }) };
    const lateAlias = media.getObjectV2(alias); await new Promise(r => setImmediate(r));
    records.delete(alias); media._forgetObjectReads([id(44)]); releaseAlias();
    await temporary(lateAlias); await missing(media.getObjectV2(alias));
    // The read between a write beginning and completing cannot refill an old result.
    records.set(id(45), publicRecord(45)); await read(45);
    let finishWrite; writeHold = { key: id(45), promise: new Promise(r => { finishWrite = r; }) };
    const write = media.request('DELETE', '/objects/' + id(45)); await new Promise(r => setImmediate(r));
    assert.equal((await read(45)).id, id(45));
    finishWrite(); await write; await missing(read(45));

    records.set(id(38), publicRecord(38)); await read(38);
    now += 6 * 60_000; limited = '10';
    const before = count(id(38)); assert.equal((await read(38)).id, id(38), '429 keeps the last public picture');
    assert.equal(count(id(38)), before + 1);
    await read(38); assert.equal(count(id(38)), before + 1, 'no repeated 429 during Retry-After');
    await temporary(read(39)); assert.equal(count(id(39)), 0, 'unknown is temporary, never fabricated absent');
    await temporary(read(38, { fresh: true }), 'authority read does not use stale picture');
    await temporary(read(38, { actingUser: 4 })); assert.equal(count(id(38)), before + 1, 'actor does not receive stale service response');
    now += 9_000; await read(38); assert.equal(count(id(38)), before + 1);
    now += 1_001; limited = null; await read(38); assert.equal(count(id(38)), before + 2);
    // HTTP-date Retry-After and invalidation during refusal.
    now += 6 * 60_000; limited = new Date(now + 15_000).toUTCString();
    await read(38); const at429 = count(id(38)); media._forgetObjectReads([id(38)]);
    await temporary(read(38)); assert.equal(count(id(38)), at429, 'deleted stale answer is immediately unavailable');
    now += 16_000; limited = null; records.delete(id(38)); await missing(read(38));
    assert.equal(count(id(38)), at429 + 1);
    // Small configured map exposes eviction without thousands of requests.
    const { createObjectReadCache } = require('../server/media/object-read-cache');
    const small = createObjectReadCache({ appId: 'live', maxEntries: 2, error: (...args) => new media.MediaApiError(...args) });
    let smallReads = 0;
    const tiny = n => small.read({ key: id(n), id: id(n), timeoutMs: 1000, fresh: false, load: async () => { smallReads++; return publicRecord(n); } });
    await tiny(1); await tiny(2); await tiny(1); await tiny(3); await tiny(1); assert.equal(smallReads, 3);
    await tiny(2); assert.equal(smallReads, 4, 'least-recently-used entry evicted');
    // A signed or reviewed/withheld object and an identity-mismatched response cannot populate public cache.
    for (const [n, row] of [[41, { ...publicRecord(41), public_url: 'https://media.fixture.invalid/o/41?token=fixture' }],
                            [42, { ...publicRecord(43), legacy_ref: null }],
                            [43, { ...publicRecord(43), sandbox: true }]]) {
        records.set(id(n), row); await read(n); await read(n); assert.equal(count(id(n)), 2);
    }
    console.log('media object reads: 30 reads for ten pages, public coalescing, scoped privacy, bounded absence, invalidation, Retry-After');
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => { Date.now = originalNow; globalThis.fetch = originalFetch; media._reset(); });

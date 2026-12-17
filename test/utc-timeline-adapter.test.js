'use strict';

// Actual Live route + recorder calls, real migrated DB, loopback Media/OAuth wire fixture.
// Media's recorder clock, packager and ACL are verified separately with the real service.
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { ids } = require('openvibe-contracts');

const BASE = 'https://media.timeline.test';
const TOKEN = 'fixture-live-server-token';
const VIEWERS = { 'owner-session': 61, 'other-session': 62 };
const calls = [], uploads = [];
let mediaMode = 'ok', oldMedia = false, stallToken = false;
const snapshots = new Map();
const bindings = new Map();

function answer(res, status, value) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(value));
}
async function listen(server) { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return `http://127.0.0.1:${server.address().port}`; }
function stop(server) { return new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }); }
const record = (id) => ({
    object_id: id, started_at: '2026-12-01T00:00:00Z', snapshot_at: '2026-12-01T00:00:24Z', revision: 3,
    live_edge_ms: 19250, live_edge_at: '2026-12-01T00:00:19.250Z',
    ranges: [
        { from_ms: 2000, to_ms: 10000, from: '2026-12-01T00:00:02Z', to: '2026-12-01T00:00:10Z', sources: ['disk', 'archive'] },
        { from_ms: 15000, to_ms: 19250, from: '2026-12-01T00:00:15Z', to: '2026-12-01T00:00:19.250Z', sources: ['ram', 'disk'] },
    ],
    gaps: [{ from_ms: 10000, to_ms: 15000, from: '2026-12-01T00:00:10Z', to: '2026-12-01T00:00:15Z', reason: 'restart' }],
    markers: [{ id: 'restart-2', at_ms: 12000, at: '2026-12-01T00:00:12Z', kind: 'restart' }],
    hls: { url: `${BASE}/v1/timelines/${id}/hls.m3u8` },
    thumbnails: { vtt_url: `${BASE}/v1/timelines/${id}/thumbs.vtt`, interval_seconds: 10 },
});

async function main() {
    const fakeMedia = http.createServer(async (req, res) => {
        if (req.url === '/oauth/token') {
            let body = ''; for await (const chunk of req) body += chunk;
            if (new URLSearchParams(body).get('audience') !== 'openvibe.media') return answer(res, 401, {});
            if (stallToken) return;
            return answer(res, 200, { access_token: TOKEN, token_type: 'Bearer', expires_in: 3600 });
        }
        const binding = /^\/api\/v1\/live\/recordings\/stream%3A(\d+)$/.exec(req.url);
        if (binding) {
            const stream = Number(binding[1]);
            calls.push({ stream, auth: req.headers.authorization, viewer: req.headers['x-ov-user-id'] });
            if (req.headers.authorization !== `Bearer ${TOKEN}`) return answer(res, 401, {});
            const id = bindings.get(stream);
            return id ? answer(res, 200, { key: `stream:${mediaMode === 'wrong-binding' ? stream + 1 : stream}`, id,
                parts: [{ vod_id: 449 }], hls_url: 'https://legacy-link-must-not-be-returned.invalid/private' }) : answer(res, 404, {});
        }
        const match = /^\/v1\/timelines\/(med_[0-9A-HJKMNP-TV-Z]{26})$/.exec(req.url);
        if (match) {
            calls.push({ objectId: match[1], auth: req.headers.authorization, viewer: req.headers['x-ov-user-id'] });
            if (req.headers.authorization !== `Bearer ${TOKEN}`) return answer(res, 401, {});
            if (oldMedia || mediaMode === 'denied') return answer(res, oldMedia ? 404 : 403, { secret: 'must not be relayed' });
            if (mediaMode === 'redirect') {
                res.writeHead(302, { Location: '/unwanted-target' }); return res.end();
            }
            if (mediaMode === 'stall') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.write('{'); }
            if (mediaMode === 'too-big') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(' '.repeat(260 * 1024)); }
            if (mediaMode === 'error') return answer(res, 502, { secret: 'must not be relayed' });
            const snapshot = snapshots.get(match[1]);
            return snapshot ? answer(res, 200, snapshot) : answer(res, 404, {});
        }
        if (/^\/v1\/timelines\//.test(req.url)) calls.push('noncanonical timeline was queried');
        if (req.url === '/api/v1/live/vods' && req.method === 'POST') {
            let body = ''; for await (const chunk of req) body += chunk;
            uploads.push({ body: JSON.parse(body), auth: req.headers.authorization });
            return answer(res, 201, { id: 6000 + uploads.length });
        }
        if (req.url === '/unwanted-target') calls.push('redirect followed');
        return answer(res, 404, {});
    });
    const listenAt = await listen(fakeMedia);
    let server;
    try {
        delete process.env.LIVE_TIMELINE_ENABLED;
        process.env.MEDIA_APP_ID = 'live';
        process.env.MEDIA_URL = listenAt;
        process.env.MEDIA_PUBLIC_URL = BASE;
        process.env.OV_NETWORK_INTERNAL_URL = listenAt;
        process.env.OV_NETWORK_URL = listenAt;
        process.env.OV_OAUTH_CLIENT_ID = 'live';
        process.env.OV_OAUTH_CLIENT_SECRET = 'fixture-only';
        const db = require('../server/db/database');
        await db.initDb();
        const auth = require('../server/auth/auth');
        auth.optionalAuth = async (req, _res, next) => {
            const key = String(req.get('authorization') || '').replace(/^Bearer /, '');
            if (VIEWERS[key]) req.user = await db.getUserById(VIEWERS[key]);
            next();
        };
        for (const id of [61, 62]) {
            await db.run(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE
                VALUES (?, ?, ?, ?, 'x', 'streamer')`, [id, `viewer${id}`, `Viewer${id}`, `viewer${id}@fixture.test`]);
            await db.ensureChannel(id);
        }
        const channel = await db.getChannelByUserId(61);
        const slot = await db.get("INSERT INTO managed_streams (user_id, channel_id, title, protocol, stream_key) VALUES (?, ?, 'Slot', 'rtmp', 'fixture-slot') RETURNING id", [61, channel.id]);
        const slotId = Number(slot.id);
        assert.ok(Number.isSafeInteger(slotId));
        const create = () => db.createStream({ user_id: 61, channel_id: channel.id, managed_stream_id: slotId, title: 'Fixture stream', protocol: 'rtmp' });
        const a = Number((await create()).lastInsertRowid), b = Number((await create()).lastInsertRowid);
        const objectA = ids.newId('media'), objectB = ids.newId('media');
        bindings.set(a, objectA);
        snapshots.set(objectA, record(objectA));
        const express = require('express');
        const app = express();
        app.use('/api/streams', require('../server/streaming/routes'));
        app.use('/api/vods', require('../server/media-proxy/vods'));
        server = http.createServer(app);
        const root = await listen(server);
        const get = async (p, h) => {
            const r = await fetch(root + p, { headers: h });
            return { status: r.status, body: await r.json(), headers: r.headers };
        };
        const endpoint = (id, h) => get(`/api/streams/${id}/timeline`, h);
        const owner = { Authorization: 'Bearer owner-session' };
        const other = { Authorization: 'Bearer other-session' };
        const absent = (await endpoint(a)).body;
        assert.deepEqual(absent, { error: 'Timeline not found' });
        const bootstrap = () => get(`/api/streams/${a}`);
        assert.equal((await bootstrap()).body.stream.timeline_url, undefined);
        assert.deepEqual(calls, []);

        const media = require('../server/media-client');
        const recorder = require('../server/streaming/recorder');
        const source = await db.getStreamById(a);
        const next = (type = 'rtmp', mode = 'vod', part = 1) => ({ type, protocol: type === 'rtmp' ? 'rtmp' : 'webrtc', mode, clipsOnly: mode === 'clips', part });
        const before = next();
        await recorder._createVod(a, source, before, before);
        assert.equal(uploads[0].body.meta.timeline_v1_requested, undefined);
        process.env.LIVE_TIMELINE_ENABLED = '1';

        // No in-process active VOD: the old endpoint stays unchanged; UTC can find durable earlier parts.
        assert.equal((await get(`/api/vods/stream/${a}/live`)).status, 404);
        const valid = await endpoint(a, { 'X-OV-User-Id': '999999' });
        assert.equal(valid.status, 200);
        assert.deepEqual(valid.body, record(objectA));
        assert.equal(valid.headers.get('cache-control'), 'private, no-store');
        assert.match(valid.headers.get('vary'), /Authorization/);
        assert.deepEqual(calls.slice(-2), [{ stream: a, auth: `Bearer ${TOKEN}`, viewer: undefined },
            { objectId: objectA, auth: `Bearer ${TOKEN}`, viewer: undefined }]);
        assert.equal((await bootstrap()).body.stream.timeline_url, `/api/streams/${a}/timeline`);
        assert.equal((await endpoint(b)).status, 404, 'different broadcast in the same slot has no old recording');

        const beforeBad = calls.length;
        for (const id of ['0', `${a}x`, '9007199254740992', '00' + a]) assert.equal((await endpoint(id)).status, 404);
        for (const authorization of ['Basic abc', 'Bearer expired']) assert.equal((await endpoint(a, { Authorization: authorization })).status, 404);
        assert.equal(calls.length, beforeBad, 'invalid identity or path is not downgraded to an app-authoritative read');

        await db.run("UPDATE managed_streams SET default_vod_visibility = 'private' WHERE id = ?", [slotId]);
        const seen = calls.length;
        assert.deepEqual((await endpoint(a)).body, absent);
        assert.deepEqual((await endpoint(a, other)).body, absent);
        assert.equal((await bootstrap()).body.stream.timeline_url, undefined);
        assert.equal(calls.length, seen, 'only an authorized viewer triggers the protected lookup');
        const allowed = await endpoint(a, { ...owner, 'X-OV-User-Id': '62' });
        assert.equal(allowed.status, 200);
        assert.equal(allowed.body.hls, null);
        assert.equal(allowed.body.thumbnails, null);
        assert.equal(calls.at(-1).viewer, '61');
        await db.run("UPDATE managed_streams SET default_vod_visibility = 'unlisted' WHERE id = ?", [slotId]);
        const unlisted = await endpoint(a);
        assert.equal(unlisted.status, 200);
        assert.equal(unlisted.body.hls, null);
        await db.run("UPDATE managed_streams SET default_vod_visibility = 'public', slot_vod_recording_enabled = 0 WHERE id = ?", [slotId]);
        assert.deepEqual((await endpoint(a, owner)).body, absent);
        await db.run('UPDATE managed_streams SET slot_vod_recording_enabled = 1 WHERE id = ?', [slotId]);
        await db.run('UPDATE channels SET force_vod_recording_disabled = 1 WHERE id = ?', [channel.id]);
        assert.deepEqual((await endpoint(a, owner)).body, absent);
        await db.run('UPDATE channels SET force_vod_recording_disabled = 0 WHERE id = ?', [channel.id]);

        oldMedia = true;
        assert.deepEqual((await endpoint(a)).body, absent);
        oldMedia = false;
        mediaMode = 'denied';
        assert.deepEqual((await endpoint(a, owner)).body, absent);
        mediaMode = 'error';
        const down = await endpoint(a);
        assert.equal(down.status, 503);
        assert.deepEqual(down.body, { error: 'Timeline unavailable', code: 'timeline.unavailable' });
        for (const mode of ['redirect', 'too-big']) {
            mediaMode = mode;
            assert.equal((await endpoint(a)).status, 503);
        }
        mediaMode = 'wrong-binding';
        const beforeWrong = calls.length;
        assert.equal((await endpoint(a)).status, 503);
        assert.equal(calls.length, beforeWrong + 1, 'a mismatched binding does not trigger any timeline read');
        assert.ok(!calls.includes('redirect followed'));
        assert.ok(!calls.includes('noncanonical timeline was queried'));
        mediaMode = 'stall';
        await assert.rejects(media.getUtcTimeline(a, { timeoutMs: 80 }), /timed out|abort/i);
        mediaMode = 'ok';

        const elapsedOnly = { ...record(objectA), started_at: null, live_edge_at: null,
            ranges: [{ from_ms: 2000, to_ms: 19250, sources: ['disk'] }], gaps: [],
            markers: [{ at_ms: 11000, id: 'chapter-1', kind: 'chapter' }], thumbnails: null };
        snapshots.set(objectA, elapsedOnly);
        assert.deepEqual((await endpoint(a)).body, elapsedOnly, 'elapsed-only recording never fabricates UTC');
        for (const bad of [
            { ...record(objectA), object_id: objectB },
            { ...record(objectA), snapshot_at: '2026-12-33T00:00:24Z' },
            { ...record(objectA), live_edge_ms: 19750 },
            { ...record(objectA), live_edge_at: '2026-12-01T00:00:20Z' },
            { ...record(objectA), gaps: [{ from_ms: 9000, to_ms: 15000, reason: 'restart' }] },
            { ...record(objectA), ranges: [{ from_ms: 0, to_ms: 19250, from: '2026-12-01T00:00:02Z', sources: ['ram'] }] },
            { ...record(objectA), hls: { url: `https://unrelated.test/v1/timelines/${objectA}/hls.m3u8` } },
            { ...record(objectA), hls: { url: `${BASE}/v1/timelines/${objectB}/hls.m3u8` } },
            { ...record(objectA), hls: { url: `${BASE}/v1/timelines/${objectA}/hls.m3u8?token=not-for-a-browser` } },
            { ...record(objectA), thumbnails: { vtt_url: `${BASE}/v1/timelines/${objectA}/thumbnails.vtt`, interval_seconds: 10 } },
        ]) {
            snapshots.set(objectA, bad);
            assert.equal((await endpoint(a)).status, 503, 'malformed or cross-stream Media response is not relayed');
        }
        snapshots.set(objectA, record(objectA));

        const first = next('rtmp'), restarted = next('rtp', 'vod', 2), clips = next('rtmp', 'clips'), external = next('external');
        for (const rec of [first, restarted, clips, external]) await recorder._createVod(a, source, rec, rec);
        assert.notEqual(first.vodId, restarted.vodId);
        assert.equal((await endpoint(a)).body.object_id, objectA, 'rotating the child VOD does not replace the canonical object');
        for (const { body, auth: used } of uploads) {
            assert.equal(used, `Bearer ${TOKEN}`);
            assert.equal(body.stream_id, a);
            assert.equal(Number(body.user_id), 61);
            assert.ok(!Object.keys(body.meta).some((k) => /anchor|clock|started/.test(k)));
        }
        assert.deepEqual(uploads.map(({ body }) => body.meta.timeline_v1_requested), [undefined, true, true, undefined, undefined]);
        // A reconnect may retain the old VOD mode after a policy change. Standard
        // VOD creation remains intact, but that stale mode alone cannot retain a timeline.
        await db.run('UPDATE channels SET force_vod_recording_disabled = 1 WHERE id = ?', [channel.id]);
        const stale = next('rtmp', 'vod', 3);
        await recorder._createVod(a, source, stale, stale);
        assert.ok(stale.vodId, 'legacy create result is unaffected by admission');
        assert.equal(uploads.at(-1).body.meta.timeline_v1_requested, undefined);
        await db.run('UPDATE channels SET force_vod_recording_disabled = 0 WHERE id = ?', [channel.id]);
        await db.run("UPDATE managed_streams SET default_vod_visibility = 'private' WHERE id = ?", [slotId]);
        const privateRecording = next('rtmp', 'vod', 4);
        await recorder._createVod(a, source, privateRecording, privateRecording);
        assert.equal(uploads.at(-1).body.visibility, 'private');
        assert.equal(uploads.at(-1).body.meta.timeline_v1_requested, true);
        process.env.LIVE_TIMELINE_ENABLED = '0';
        const after = calls.length;
        assert.deepEqual((await endpoint(a, owner)).body, absent);
        assert.equal(calls.length, after);
        stallToken = true;
        media._reset();
        await assert.rejects(media.getUtcTimeline(a, { timeoutMs: 80 }), /timed out|abort/i);
        assert.equal(calls.length, after, 'service-token timeout does not send any unauthorized timeline request');
        console.log('UTC timeline: default-off, exact lineage, durable discovery, visibility, credential scope, and Media failure safe');
    } finally {
        if (server) await stop(server);
        await stop(fakeMedia);
    }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });

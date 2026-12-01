'use strict';
// A WebRTC stream OpenRestream holds (a robot's camera) has no producer on Live's SFU: its live thumbnail is
// OpenRestream's own (a Media URL on the session), copied into Live's thumbnail store, so the live card and the AI's
// frame find it (11-30: the owner's robot card had no picture and no AI description). Only a Media https URL is
// fetched, the same picture is copied once, and a stream OpenRestream does not hold gets nothing.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.NODE_ENV = 'test';
process.env.LIVE_THUMBS_PATH = fs.mkdtempSync(path.join(os.tmpdir(), 'openre-thumbs-'));
console.warn = () => {};

(async () => {
    const db = require('../server/db/database');
    const rows = { 501: { thumbnail_url: null }, 502: { thumbnail_url: null } };
    db.get = async (sql, args) => (/FROM streams WHERE id = \?/.test(sql) ? rows[args[0]] || null : null);
    db.run = async (sql, args) => { if (/UPDATE streams SET thumbnail_url/.test(sql)) rows[args[1]].thumbnail_url = args[0]; return { changes: 1 }; };
    const mirror = require('../server/openre/mirror');
    mirror.sessionForStream = async (id) => (id === 501 ? { session_id: 'ses_01J0000000000000000000001A', state: 'live' } : null);
    const client = require('../server/openre/openre-client');
    let thumb = 'https://edge.openvibe.media/live/thumb-1.jpg';
    client.getSession = async () => ({ id: 'ses_01J0000000000000000000001A', state: 'live', thumbnail_url: thumb });
    const fetched = [];
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(4000, 7)]);
    global.fetch = async (url) => { fetched.push(String(url)); return { ok: true, arrayBuffer: async () => jpeg }; };
    const sfu = require('../server/streaming/webrtc-sfu');
    sfu.findProducerByKind = () => null;   // no producer here: OpenRestream holds the media

    const thumbs = require('../server/media-proxy/live-thumbs');
    const first = await thumbs.generateWebrtcThumbnail(501, { minAgeMs: 0 });
    assert.match(String(first), /^\/api\/thumbnails\/stream-501-\d+\.jpg$/, 'the stream gets a live thumbnail of its own');
    assert.ok(fs.existsSync(path.join(thumbs.THUMB_DIR, path.basename(first))), 'written where the AI reads frames');
    assert.deepStrictEqual(fetched, ['https://edge.openvibe.media/live/thumb-1.jpg']);
    await thumbs.generateWebrtcThumbnail(501, { minAgeMs: 0 });
    assert.strictEqual(fetched.length, 1, 'the same picture is copied once');
    thumb = 'https://evil.example/x.jpg';
    await thumbs.generateWebrtcThumbnail(501, { minAgeMs: 0 });
    assert.strictEqual(fetched.length, 1, 'only a Media URL is fetched');
    assert.strictEqual(await thumbs.generateWebrtcThumbnail(502, { minAgeMs: 0 }), null, 'a stream OpenRestream does not hold gets nothing');
    console.log('openre live thumbnail: copied from OpenRestream when Live\'s SFU has no picture');
})().catch((e) => { console.error(e); process.exit(1); });

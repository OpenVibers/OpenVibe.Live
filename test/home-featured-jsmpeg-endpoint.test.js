'use strict';
// GET /api/home/featured for a JSMPEG stream (#1754 review): the card gets the relay's public address, as the channel
// page does (streaming/offers.js), and no endpoint at all when the relay holds no channel for the stream (a guessed
// port is another stream's). The real route with local stream, relay and Media fixtures; no network beyond loopback.
const assert = require('node:assert/strict');
const express = require('express');
process.env.NODE_ENV = 'test';
const db = require('../server/db/database');
const config = require('../server/config');
const relay = require('../server/streaming/jsmpeg-relay');
const mediaClient = require('../server/media-client');
const media = require('../server/streaming/media-seen');
const previews = require('../server/media-proxy/live-preview');
const cadence = require('../server/streaming/live-thumb-cadence');
const totals = require('../server/streaming/viewer-totals');
const featured = require('../server/home/routes');

const channels = new Map();
let streams = [];
db.getLiveStreams = async () => streams;
db.getLatestStreamMemory = async () => null;
db.getUserById = async (id) => ({ id, stream_key: 'userkey' + id });
db.get = async () => null;
media.withMedia = (rows) => rows;
previews.attach = () => {};
cadence.markListed = () => {};
totals.attach = async () => {};
mediaClient.viewCounts = async () => ({});
relay.getChannelInfo = (key) => channels.get(key) || null;

const app = express();
app.use('/api/home', featured);

(async () => {
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const get = async () => (await (await fetch(`http://127.0.0.1:${server.address().port}/api/home/featured`)).json()).stream;
    const was = config.jsmpeg.publicUrl;
    try {
        streams = [{ id: 5, user_id: 5, username: 'ffmpeg', title: 'Relay', protocol: 'jsmpeg', is_live: 1, managed_stream_key: 'slotkey5' }];
        config.jsmpeg.publicUrl = 'https://relay.example.test';
        channels.set('slotkey5', { videoPort: 9714, audioPort: 9715, viewers: 0 });
        let s = await get();
        assert.deepEqual(s.endpoint, { videoPort: 9714, wsUrl: 'wss://relay.example.test:9714' }, "the relay's public address, as the channel page's");
        assert.ok(!JSON.stringify(s).includes('slotkey5'), 'no key travels');

        config.jsmpeg.publicUrl = 'not a url';
        s = await get();
        assert.deepEqual(s.endpoint, { videoPort: 9714 }, 'no address to name: the port alone, as before');

        channels.clear();
        s = await get();
        assert.equal(s.endpoint, null, 'no relay channel for the stream: no endpoint, so the card guesses no port');

        streams = [{ id: 6, user_id: 6, username: 'ffmpeg2', title: 'Own key', protocol: 'jsmpeg', is_live: 1 }];
        config.jsmpeg.publicUrl = 'http://relay.example.test';
        channels.set('userkey6', { videoPort: 9718, audioPort: 9719, viewers: 0 });
        s = await get();
        assert.deepEqual(s.endpoint, { videoPort: 9718, wsUrl: 'ws://relay.example.test:9718' }, "a stream on the owner's own key finds its channel too");
        console.log('home-featured-jsmpeg-endpoint: relay address, missing channel and own key');
    } finally {
        config.jsmpeg.publicUrl = was;
        server.close();
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });

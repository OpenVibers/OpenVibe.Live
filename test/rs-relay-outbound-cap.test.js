'use strict';

/*
 * The passthrough's video-address lookup after main's media plane (merge of main into #1671): it takes its call from
 * the one RobotStreamer bucket (server/integrations/rs-outbound-cap.js) and still goes through the relay's own
 * postJson, so a test's fake RobotStreamer answers it and the token stays out of its errors, and it never loads
 * robotstreamer-service (the media plane's relay process, server/media-plane/rs-relay.js, runs this code without a
 * database). A fake API on 127.0.0.1 answers; nothing leaves the machine.
 *
 *   node test/rs-relay-outbound-cap.test.js
 */
const assert = require('node:assert/strict');
const http = require('node:http');

(async () => {
    const token = `rs_${'f00dcafe'.repeat(4)}`;
    const seen = [];
    let refuse = false;
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (d) => { body += d; });
        req.on('end', () => {
            seen.push([req.url, JSON.parse(body).robot_id]);
            if (refuse) { res.statusCode = 401; return res.end(`{"error":"bad token ${JSON.parse(body).token}"}`); }
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ rtc_sfu: { host: 'sfu.example.invalid', port: 8443 } }));
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    process.env.NODE_ENV = 'test';
    process.env.RS_API_TEST_ORIGIN = `http://127.0.0.1:${server.address().port}`;
    const cap = require('../server/integrations/rs-outbound-cap');
    const relay = require('../server/integrations/rs-passthrough-relay');
    const loaded = (rel) => Object.hasOwn(require.cache, require.resolve(rel));
    try {
        cap.hits.length = 0;
        for (let i = 1; i < cap.MAX; i++) assert.equal(cap.allowed(), true);

        const session = { streamId: 1, robotId: '42', token, rtcSfuUrl: null, stopped: false };
        assert.equal(await relay._rtcSfuUrl(session), 'wss://sfu.example.invalid:8443/', 'the fake RobotStreamer answered the lookup');
        assert.deepEqual(seen, [['/v1/robot_page_load', '42']]);
        assert.equal(cap.hits.length, cap.MAX, 'the lookup took the last call of the minute from the shared bucket');
        assert.equal(await relay._rtcSfuUrl(session), 'wss://sfu.example.invalid:8443/', 'a found address is reused');

        session.rtcSfuUrl = null;
        await assert.rejects(relay._rtcSfuUrl(session), (err) => err.code === cap.CODE && err.retryAfter >= 1 && err.retryAfter <= 60);
        assert.equal(seen.length, 1, 'a full bucket refuses before anything goes out');

        cap.hits.length = 0;
        refuse = true;
        const err = await relay._rtcSfuUrl(session).then(() => null, (e) => e);
        assert.ok(err && /^HTTP 401: /.test(err.message), 'a refusal is an error');
        assert.equal(err.message.includes(token), false, 'without the token (main\'s mask)');

        assert.equal(loaded('../server/integrations/robotstreamer-service'), false, 'the relay never loads the service');
        assert.equal(loaded('../server/db/database'), false, 'nor the database');

        // Live's own robot_page_load calls take from the very same bucket.
        assert.equal(require('../server/integrations/robotstreamer-service')._rsOutbound, cap);
        console.log('rs-relay-outbound-cap: all checks passed');
    } finally {
        server.close();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });

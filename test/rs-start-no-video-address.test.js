'use strict';

/*
 * A RobotStreamer slot saved with no video address (passthrough only, chat mirror off: how
 * test/helpers/media-plane-live.js seeds media-plane-restart.test.js) still starts its video relay when the refresh
 * cannot check the account's roster: RobotStreamer's page answered with the address, so the relay starts there (before
 * the shared cap the relay asked for it itself). At e236b81d the start refused it, so nothing reached RobotStreamer.
 * A page RobotStreamer refuses, or one without a usable address, still starts nothing. And with a test's fake RobotStreamer
 * named (RS_API_TEST_ORIGIN, NODE_ENV=test), the service's own calls go to the fake, never to api.robotstreamer.com.
 * A fake API on 127.0.0.1 answers as the media plane's fake does (an address, no roster); nothing leaves the machine.
 *
 *   node test/rs-start-no-video-address.test.js
 */
const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');

function stub(name, exports) {
    const id = require.resolve(name);
    require.cache[id] = { id, filename: id, loaded: true, exports };
}

(async () => {
    const seen = [];
    let page = { rtc_sfu: { host: '127.0.0.1', port: 9 } }, status = 200;
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (d) => { body += d; });
        req.on('end', () => {
            seen.push(req.url);
            res.statusCode = status;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(page));
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    process.env.NODE_ENV = 'test';
    process.env.LIVE_DRILL = '1';   // no viewer poll timer
    process.env.RS_API_TEST_ORIGIN = `http://127.0.0.1:${server.address().port}`;

    // The real host is never asked: a call there fails at once (and is counted).
    const realHost = [];
    https.request = (opts) => {
        realHost.push(opts.hostname);
        throw new Error(`a test reached ${opts.hostname}`);
    };

    const starts = [];
    stub('../server/integrations/rs-passthrough-relay', {
        available: () => true,
        status: () => null,
        start: async (stream, row) => { starts.push([stream.id, String(row.robot_id), row.rtc_sfu_url || null]); return true; },
        stop() {},
    });
    stub('../server/integrations/rs-presses', { start: async () => {} });
    const rs = require('../server/integrations/robotstreamer-service');
    try {
        const row = { id: 5, user_id: 3, managed_stream_id: 11, enabled: 1, mirror_chat: 0, token: `rs_${'ab'.repeat(16)}`,
            robot_id: '4242', chat_url: '', control_url: '', rtc_sfu_url: '' };
        rs.getIntegrationForStream = async () => ({ ...row });
        rs._rsOutbound.hits.length = 0;

        const bridge = await rs.startForStream({ id: 7, user_id: 3, managed_stream_id: 11, protocol: 'whip' });
        assert.equal(bridge, null, 'no chat mirror on this slot');
        assert.deepEqual(realHost, [], 'the service never asked api.robotstreamer.com while a fake is named');
        assert.deepEqual(seen, ['/v1/robot_page_load'], 'the refresh asked the fake once (no owner name: no roster call)');
        assert.deepEqual(starts, [[7, '4242', 'wss://127.0.0.1:9/']],
            'an unreadable roster does not keep the video from starting: the relay goes to the page\'s own address');

        // RobotStreamer refusing the page, or a page without a port, is a failed discovery: no relay.
        for (const [answer, code, stream] of [[{}, 502, 9], [{ rtc_sfu: { host: '127.0.0.1' } }, 200, 10]]) {
            starts.length = 0;
            seen.length = 0;
            page = answer; status = code;
            await rs.startForStream({ id: stream, user_id: 3, managed_stream_id: 11, protocol: 'whip' });
            assert.deepEqual(seen, ['/v1/robot_page_load']);
            assert.deepEqual(starts, [], `no relay without an address (${code} ${JSON.stringify(answer)})`);
        }
        page = { rtc_sfu: { host: '127.0.0.1', port: 9 } }; status = 200;

        // A full bucket is still the start's refusal, as before: nothing goes out and the relay is not started.
        starts.length = 0;
        seen.length = 0;
        for (let i = rs._rsOutbound.hits.length; i < rs._rsOutbound.MAX; i++) rs._rsOutbound.allowed();
        await assert.rejects(rs.startForStream({ id: 8, user_id: 3, managed_stream_id: 11, protocol: 'whip' }),
            (err) => err.code === rs.RS_CAPACITY_CODE);
        assert.deepEqual(seen, [], 'a full bucket refuses before anything goes out');
        assert.deepEqual(starts, [], 'and the caller sees the refusal, not a started relay');
        console.log('rs-start-no-video-address: all checks passed');
    } finally {
        server.close();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });

'use strict';

/*
 * RobotStreamer's answer text in the passthrough (review of #2128): an API refusal or a protoo error that echoes the
 * streamer's token is masked and shortened before it is put in an error (the dashboard's last_error) or logged, on
 * Live's own path too, not only in the media plane's relay process. A fake API on 127.0.0.1 answers 401 with the token
 * in a long body; nothing leaves the machine.
 *
 *   node test/rs-passthrough-answer-masked.test.js
 */
const assert = require('node:assert/strict');
const http = require('node:http');

(async () => {
    const token = `rs_${'a1b2c3d4'.repeat(4)}`;
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (d) => { body += d; });
        req.on('end', () => {
            res.statusCode = 401;
            res.end(`{"error":"bad token ${JSON.parse(body).token}",\n"detail":"${'x'.repeat(600)}"}`);
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    process.env.NODE_ENV = 'test';
    process.env.RS_API_TEST_ORIGIN = `http://127.0.0.1:${server.address().port}`;
    const { rsText, postJson, ProtooPeer } = require('../server/integrations/rs-passthrough-relay')._internals;
    try {
        const err = await postJson('api.robotstreamer.com', '/v1/robot_page_load', { token, robot_id: '1' }).then(() => null, (e) => e);
        assert.ok(err, 'the refusal is an error');
        assert.match(err.message, /^HTTP 401: \{"error":"bad token \[token\]", "detail":"x+…$/, 'it names the refusal on one line');
        assert.equal(err.message.includes(token), false, 'without the token');
        assert.ok(err.message.length <= 'HTTP 401: '.length + 161, `and short: ${err.message.length} characters`);

        // The protoo socket's error reasons go through the same mask.
        const peer = new ProtooPeer('wss://127.0.0.1:1/', '1', null, token);
        const refused = new Promise((resolve, reject) => peer.pending.set(7, { resolve, reject })).then(() => null, (e) => e);
        peer._onMessage(JSON.stringify({ response: true, id: 7, ok: false, errorReason: `streamkey ${token} not allowed` }));
        assert.equal((await refused).message, 'streamkey [token] not allowed');

        assert.equal(rsText(`a\n\n${token}  b`, token), 'a [token] b');
        assert.equal(rsText('y'.repeat(500), null, 10), `${'y'.repeat(10)}…`);
        assert.equal(rsText(undefined, token), '');
        console.log('rs-passthrough-answer-masked: ok');
    } finally {
        server.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });

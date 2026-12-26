/**
 * RobotStreamer outbound calls share one global bucket (plan-restream-accounts §4):
 * the 31st robot_page_load in a minute is refused before any network call. Fails on
 * main (unbounded).   ov test test/restream-rs-global-cap.test.js
 */
'use strict';
const assert = require('assert');
const { EventEmitter } = require('events');
process.env.NODE_ENV = 'test';

const https = require('https');
let networkCalls = 0;
https.request = (opts, cb) => {
    networkCalls += 1;
    const req = new EventEmitter();
    req.write = () => {};
    req.destroy = () => {};
    req.end = () => {
        const res = new EventEmitter();
        res.statusCode = 200;
        cb(res);
        res.emit('data', '{"robots":[]}');
        res.emit('end');
    };
    return req;
};

const svc = require('../server/integrations/robotstreamer-service');

(async () => {
    svc._rsOutbound.hits.length = 0;
    for (let i = 0; i < svc._rsOutbound.MAX; i += 1) await svc.robotPageLoad('tok', '42');
    assert.equal(networkCalls, svc._rsOutbound.MAX, 'first bucket-full of calls reach the network');
    await assert.rejects(() => svc.robotPageLoad('tok', '42'), /too many outbound calls/);
    assert.equal(networkCalls, svc._rsOutbound.MAX, 'refused call made no network request');
    console.log('restream-rs-global-cap: all checks passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });

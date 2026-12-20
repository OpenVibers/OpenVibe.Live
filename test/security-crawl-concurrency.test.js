'use strict';
/**
 * The crawler behind the security suite asks a fixed number of requests at a time, and that number is
 * written next to the code that runs it (GET_CONCURRENCY in test/security-crawl.js). This file measures
 * the requests really in flight and says they are the ones the code claims: a claim that drifts from the
 * code now fails a test instead of waiting for a review. The write half of this suite is a pool in
 * test/security-secrets.test.js, and that file names its number and counts its own requests in flight.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/security-crawl-concurrency.test.js
 */
const assert = require('assert');
const { crawlAll, GET_CONCURRENCY } = require('./security-crawl');

/** A server that counts the requests it has in flight and answers every one of them. */
function countingServer() {
    const state = { inFlight: 0, most: 0, calls: 0 };
    return {
        state,
        srv: {
            request: async () => {
                state.calls++;
                state.inFlight++;
                if (state.inFlight > state.most) state.most = state.inFlight;
                await new Promise((r) => setTimeout(r, 2));
                state.inFlight--;
                return { status: 200, text: 'ok', headers: {} };
            },
        },
    };
}

(async () => {
    const { srv, state } = countingServer();
    const paths = Array.from({ length: GET_CONCURRENCY * 3 }, (_, i) => '/api/thing/' + i);
    const r = await crawlAll(srv, paths, { anonymous: {}, dev: {} }, () => ({}));
    assert.equal(state.most, GET_CONCURRENCY, 'the most requests in flight at once was ' + state.most + ', the code claims ' + GET_CONCURRENCY);
    assert.equal(r.asked, paths.length * 2, 'every path was asked as every person');
    assert.equal(r.answered, paths.length * 2, 'every request got an answer');
    console.log('security-crawl-concurrency: 1 check passed');
})().catch((e) => { console.error(e); process.exit(1); });
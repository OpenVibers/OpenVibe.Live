'use strict';
/**
 * The crawler behind the security suite counts the requests it made and the ones that never reached the app, and
 * the test that uses it says every path was asked as every person and every request got a response that could be
 * read. This file proves the second half on its own: a request that never reached the app is not coverage, so a
 * dead socket cannot pass the security suite as if the app had answered.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/security-crawl-count.test.js
 */
const assert = require('assert');
const { crawlAll } = require('./security-crawl');

(async () => {
    const dead = { request: async () => { throw new Error('the socket died before the answer'); } };
    const alive = { request: async () => ({ status: 200, text: 'ok', headers: {} }) };

    const asked = await crawlAll(dead, ['/api/thing'], { anonymous: {} }, () => ({}));
    assert.equal(asked.asked, 1, 'the request was asked');
    assert.equal(asked.answered, 0, 'nothing came back');
    assert.equal(asked.missed.length, 1, 'it is listed as missed');

    const answered = await crawlAll(alive, ['/api/thing'], { anonymous: {} }, () => ({}));
    assert.equal(answered.answered, 1, 'the request that got an answer is coverage');
    assert.deepStrictEqual(answered.missed, [], 'none of them is missed');

    // A request that hangs is coverage only when the route holds the connection open on purpose.
    const hanging = { request: async () => ({ status: 0, text: '', headers: {}, timedOut: true }) };
    const hung = await crawlAll(hanging, ['/api/thing'], { anonymous: {} }, () => ({}));
    assert.equal(hung.heldOpen, 0, 'a hang on a route that answers is not coverage');
    assert.equal(hung.hung.length, 1, 'it is listed as hung');
    const live = await crawlAll(hanging, ['/api/live-events'], { anonymous: {} }, () => ({}));
    assert.equal(live.heldOpen, 1, 'the route that holds the connection open on purpose is coverage');
    assert.deepStrictEqual(live.hung, [], 'and it is not a hang');

    console.log('security-crawl-count: 6 checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
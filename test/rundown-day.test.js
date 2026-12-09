'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const day = require('../server/rundown/day');
const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/rundown-day.json'), 'utf8'));
assert.strictEqual(day.validDate(fixture.date), true);
assert.strictEqual(day.validDate('2026-02-30'), false);
assert.strictEqual(day.validDate('today'), false);
assert.deepStrictEqual(day.splitSentences(fixture.summary), [
    'Ari discussed the game update. [takes: 481,482]',
    'The new map loads faster than last season. [takes: 482,483]',
]);
// A take links Video's own page when Media names the recording's watch id (plan-crawl-1206 item 7).
const parts = new Map([[10, [{ id: 6887, watch_id: 'AbCdEfGhIjK' }, { id: 6888, watch_id: null }]], [11, []]]);
const ids = day.watchIdMap(parts);
assert.strictEqual(ids.get(6887), 'AbCdEfGhIjK');
assert.strictEqual(ids.has(6888), false, 'no id from Media: the numbered address, as before');
const { videoUrl } = require('../server/web/video-url');
assert.strictEqual(videoUrl('vod', 6887, 15, ids.get(6887)), 'https://openvibe.video/watch?v=AbCdEfGhIjK&t=15');
assert.strictEqual(videoUrl('vod', 6888, 15, ids.get(6888)), 'https://openvibe.video/v/6888?t=15');
assert.strictEqual(day.watchIdMap(null).size, 0);
console.log('rundown day fixtures: OK');

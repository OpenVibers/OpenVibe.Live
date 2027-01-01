'use strict';
// Channel rendering asks its shared stream policy as well as the recording policy.
// Run the actual list helper with in-memory stand-ins only: no DB, HTTP, media or account data.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../server/media-proxy/recording-shown.js'), 'utf8');
const calls = [];
const recordings = new Map([[1, 11], [2, 11], [3, 12]]);
const moduleStub = { exports: {} };
vm.runInNewContext(source, {
    module: moduleStub, setTimeout, clearTimeout,
    require(name) {
        if (name === '../db/database') return {};
        if (name === '../media-client') return { getVod: async (id) => ({ id, stream_id: recordings.get(id) }) };
        if (name === './lookups') return { isPublic: () => true };
        if (name === './hidden-streams') return { isHidden: async (id) => { calls.push(id); return false; } };
        throw new Error('unexpected dependency');
    },
}, { filename: 'recording-shown.js' });

(async () => {
    const { aiClipsShown, clipsShown } = moduleStub.exports;
    const rows = [{ vod_id: 1 }, { vod_id: 2 }, { vod_id: 3 }];
    const expected = [1, 2, 3];
    assert.deepEqual(Array.from(await aiClipsShown(rows, { checkStream: true }), (r) => r.vod_id), expected);
    assert.deepEqual(calls.sort(), [11, 12], 'the channel asks once for each stream, including older clip rows');
    calls.length = 0;
    assert.deepEqual(Array.from(await aiClipsShown(rows), (r) => r.vod_id), expected);
    assert.deepEqual(calls, [], 'another list keeps its existing recording-only behavior');
    const mixed = [{ vod_id: 1, auto_generated: true }, { vod_id: 2, auto_generated: false }];
    assert.deepEqual(Array.from(await clipsShown(mixed, { checkStream: true }), (r) => r.vod_id), [1, 2]);
    assert.deepEqual(calls, [11], 'only the AI row calls the stream policy');
    console.log('channel auto-clips check stream: all checks passed');
})().catch((err) => { console.error(err); process.exitCode = 1; });

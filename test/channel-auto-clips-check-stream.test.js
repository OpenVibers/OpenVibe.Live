'use strict';
// Channel rendering asks its shared stream policy as well as the recording policy.
// Run the actual list helper with in-memory stand-ins only: no DB, HTTP, media or account data.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../server/media-proxy/recording-shown.js'), 'utf8');
const calls = [];
// Recording id → the stream Media files it under (undefined: an upload or an older recording with none).
const recordings = new Map([[1, 11], [2, 11], [3, 12], [4, undefined], [5, undefined], [6, 13], [7, 14], [8, undefined]]);
const hiddenStreams = new Set([13, 15]);   // 14: the stream policy cannot answer just now
const history = [{ stream_id: 15, vod_id: 5 }];   // Live's own stream_history ties recording 5 to hidden stream 15
let historyFails = false;
const moduleStub = { exports: {} };
vm.runInNewContext(source, {
    module: moduleStub, setTimeout, clearTimeout,
    require(name) {
        if (name === '../db/database') return { all: async (sql, ids) => { if (historyFails) throw new Error('db down'); return history.filter((h) => ids.includes(h.vod_id)); } };
        if (name === '../media-client') return { getVod: async (id) => ({ id, stream_id: recordings.get(id) }) };
        if (name === './lookups') return { isPublic: () => true };
        if (name === './hidden-streams') return { isHidden: async (id) => { calls.push(id); if (id === 14) throw new Error('Media down'); return hiddenStreams.has(id); } };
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
    calls.length = 0;
    // No stream named anywhere: nothing to hide it, it follows its public recording as before.
    const track = {};
    assert.deepEqual(Array.from(await aiClipsShown([{ vod_id: 4 }], { checkStream: true, track }), (r) => r.vod_id), [4], 'a clip of no known stream is shown');
    assert.deepEqual(calls, [], 'no stream to ask about');
    assert.equal(track.partial, undefined, 'a clip of no stream is a full answer');
    // A known stream that is hidden, or cannot be read now, keeps its clip off the list: named by the recording, by the
    // clip row, or by Live's history for a recording Media files under no stream.
    const strict = [{ vod_id: 5 }, { vod_id: 6 }, { vod_id: 7 }, { vod_id: 8, stream_id: 13 }, { vod_id: 4 }];
    const strictTrack = {};
    assert.deepEqual(Array.from(await aiClipsShown(strict, { checkStream: true, track: strictTrack }), (r) => r.vod_id), [4]);
    assert.equal(strictTrack.partial, true, 'a stream that could not be read keeps the page briefly');
    historyFails = true;
    assert.deepEqual(Array.from(await aiClipsShown([{ vod_id: 4 }, { vod_id: 1 }], { checkStream: true }), (r) => r.vod_id), [1], 'history unreadable: the clip of no known stream waits');
    historyFails = false;
    console.log('channel auto-clips check stream: all checks passed');
})().catch((err) => { console.error(err); process.exitCode = 1; });

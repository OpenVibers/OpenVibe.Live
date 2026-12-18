'use strict';
// What a viewer is told when the server says the stream's source is unavailable, for each reason it sends (PR #1484,
// 2026-12-17: the wording was reversed for a day — a stream that never had a healthy source read as one that "dropped
// out after it was already playing", and a source that dropped read as one that was never there).
//   - ingest_stale (broadcast-server _tryCreateSfuViewer / _handleSfuViewerRestart): the stream has producers but none
//     is healthy for viewers — ICE never connected, or it failed. The viewer is told there is no healthy source yet.
//   - producer_removed (_resolveViewerSource / _notifyViewersSourceLost): this viewer's producer went (the studio
//     stopped producing, a WHIP session ended). It dropped out after it was playing.
//   - ingest_down (_tellViewersSendTransportDown): the studio's send transport went down under this viewer. It dropped
//     out after it was playing.
// The detail is the real expression from public/js/stream-player.js, evaluated, not a copy.
//   node test/viewer-source-unavailable-text.test.js

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const NL = String.fromCharCode(10);
const player = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'stream-player.js'), 'utf8');
const start = player.indexOf("case 'sfu-source-unavailable':");
assert.ok(start > 0, 'the player handles sfu-source-unavailable');
const block = player.slice(start, player.indexOf("case 'watch-queued':", start));

// The detail: everything from "detail:" to the "hint:" that follows it, with its comment lines taken out.
const from = block.indexOf('detail:');
const to = block.indexOf('hint:', from);
assert.ok(from > 0 && to > from, 'the status has a detail');
const expression = block.slice(from + 'detail:'.length, to)
    .split(NL).filter((line) => !line.trim().startsWith('//')).join(NL).trim().replace(/,$/, '');
const detailFor = new Function('msg', 'return (' + expression + ');');

const NOT_YET = 'Stream source temporarily unavailable. The server sees the stream, but it does not have a healthy live source for viewers yet.';
const DROPPED = 'Stream source temporarily unavailable. The live source dropped out after it was already playing. Waiting for the broadcaster to publish again.';

assert.strictEqual(detailFor({ reason: 'ingest_stale' }), NOT_YET, 'ingest_stale: the server has no healthy source for viewers yet');
assert.strictEqual(detailFor({ reason: 'producer_removed' }), DROPPED, 'producer_removed: the source dropped out after it was playing');
assert.strictEqual(detailFor({ reason: 'ingest_down' }), DROPPED, 'ingest_down: the source dropped out after it was playing');
assert.strictEqual(detailFor({}), NOT_YET, 'with no reason given, nothing is claimed about a source having played');

// The same case shows the same heading whatever the reason, and keeps the reason for the playback log.
assert.ok(block.includes("_updateStatus('Hang tight — reconnecting'"), 'the heading is the same for every reason');
assert.ok(block.includes("msg.reason || 'unknown'"), 'the reason is kept in the playback log');

// And the server sends exactly these reasons, each from the place named above.
const server = fs.readFileSync(path.join(__dirname, '..', 'server', 'streaming', 'broadcast-server.js'), 'utf8');
const sent = [...server.matchAll(/type: 'sfu-source-unavailable', reason: '([a-z_]+)'/g)].map((x) => x[1]);
assert.deepStrictEqual([...new Set(sent)].sort(), ['ingest_down', 'ingest_stale', 'producer_removed'], 'the server sends exactly these reasons');

console.log('viewer-source-unavailable-text: ok');

#!/usr/bin/env node
'use strict';
/**
 * The Go Live workspace's ingest URLs for a slot ingested by OpenRestream: WHIP and JSMPEG point at
 * OpenRestream's servers with the key in the path, never at Live's /whip/<slot> or JSMPEG relay (Live
 * refuses those publishes). Slots on Live's own ingest keep Live's URLs. And its Recording fold: a slot
 * OpenRestream ingests shows what OpenRestream will really record (its own setting, which is what decides),
 * with the one press that turns recording on there.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '../public/js/broadcast-workspace.js'), 'utf8');
const ctx = {
    window: { location: { origin: 'https://openvibe.live' }, addEventListener() {} },
    document: { addEventListener() {}, getElementById() { return null; }, querySelectorAll() { return []; } },
    localStorage: { getItem() { return null; }, setItem() {} },
    console,
    esc: (s) => String(s),
};
vm.createContext(ctx);
vm.runInContext(`${src}\n;this.__ws = { _wsState, _wsWhipUrl, _wsRenderMethodEndpoint, _wsRenderOpenreRecording, _glRecSummary };`, ctx);
const { _wsState, _wsWhipUrl, _wsRenderMethodEndpoint, _wsRenderOpenreRecording, _glRecSummary } = ctx.__ws;

// Live's own ingest: the slot id goes after Live's WHIP base, JSMPEG keeps the relay placeholder.
_wsState.whipUrlBase = 'https://whip.openvibe.live/';
assert.strictEqual(_wsWhipUrl(708, 'livekey'), 'https://whip.openvibe.live/whip/708');
assert.ok(_wsRenderMethodEndpoint('cli', 'livekey', 708).includes('http://openvibe.live:PORT/livekey/640/480/'));

// OpenRestream: its WHIP URL takes the key, its JSMPEG server takes key/width/height.
Object.assign(_wsState, { whipUrlBase: null, openreWhipUrl: 'https://ingest.openre.stream/whip', openreJsmpegUrl: 'http://ingest.openre.stream:8081' });
assert.strictEqual(_wsWhipUrl(708, 'ork_key'), 'https://ingest.openre.stream/whip/ork_key');
const whipInfo = _wsRenderMethodEndpoint('whip', 'ork_key', 708);
assert.ok(whipInfo.includes('https://ingest.openre.stream/whip/ork_key'), whipInfo);
assert.ok(!whipInfo.includes('/whip/708'));
const cli = _wsRenderMethodEndpoint('cli', 'ork_key', 709);
assert.ok(cli.includes('http://ingest.openre.stream:8081/ork_key/640/480/'), 'JSMPEG commands use OpenRestream');
assert.ok(!cli.includes('openvibe.live:PORT'));
assert.ok(cli.includes('https://ingest.openre.stream/whip/ork_key'), 'the CLI WHIP tab uses OpenRestream');

// Recording, a slot on Live's own ingest: Live's switches, and nothing of OpenRestream's.
const ms = { id: 708, slot_vod_recording_enabled: 1, slot_clip_recording_enabled: 1 };
assert.strictEqual(_wsRenderOpenreRecording(ms), '', 'a slot on Live\'s own ingest keeps Live\'s switches');
assert.strictEqual(_glRecSummary(ms), 'VODs public · clips on');

// Recording, a slot OpenRestream ingests: what OpenRestream will really do, whatever Live's switches say.
_wsState.openreRecording = { mode: 'none', visibility: 'public', manageUrl: 'https://openre.stream/streams/std_1' };
let rec = _wsRenderOpenreRecording(ms);
assert.ok(rec.includes('not recorded') && rec.includes('no replay'), rec);
assert.ok(rec.includes('Turn on recording') && rec.includes('_wsOpenreRecordOn(708)'), 'the one press that turns it on');
assert.ok(rec.includes('href="https://openre.stream/streams/std_1"') && rec.includes('rel="noopener"'), 'and where it is set');
assert.ok(!rec.includes('bc-ws-vod-recording'), 'Live\'s own switches are not shown beside it');
assert.strictEqual(_glRecSummary(ms), 'Off on OpenRe.Stream');
_wsState.openreRecording.mode = 'clips';
rec = _wsRenderOpenreRecording(ms);
assert.ok(rec.includes('clips only') && rec.includes('Record the full stream'), rec);
assert.strictEqual(_glRecSummary(ms), 'Clips only');
_wsState.openreRecording.mode = 'vod';
rec = _wsRenderOpenreRecording(ms);
assert.ok(rec.includes('is recorded') && rec.includes('VOD visibility: public'), rec);
assert.ok(!rec.includes('bc-ws-openre-rec-on'), 'nothing to fix');
assert.strictEqual(_glRecSummary(ms), 'VOD on OpenRe.Stream');
_wsState.openreRecording = { mode: null, visibility: null, manageUrl: null };
rec = _wsRenderOpenreRecording(ms);
assert.ok(rec.includes('did not say') && !rec.includes('bc-ws-openre-rec-on') && !rec.includes('href='), 'OpenRestream unreachable: said so, and no press that would fail');
assert.strictEqual(_glRecSummary(ms), 'Set on OpenRe.Stream');

console.log('✅ workspace OpenRestream ingest: WHIP and JSMPEG URLs point at OpenRestream for switched slots, at Live otherwise; the Recording fold shows OpenRestream\'s own recording setting');

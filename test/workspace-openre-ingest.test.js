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
vm.runInContext(`${src}\n;this.__ws = { _wsState, _wsWhipUrl, _wsRenderMethodEndpoint, _wsRenderOpenreRecording, _glRecSummary, _wsOpenreRecordOn, _wsLoadProfile };`, ctx);
const { _wsState, _wsWhipUrl, _wsRenderMethodEndpoint, _wsRenderOpenreRecording, _glRecSummary, _wsOpenreRecordOn, _wsLoadProfile } = ctx.__ws;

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
assert.strictEqual(_glRecSummary(ms), 'VODs follow your account · clips on', 'an account setting not read yet is not called public');
_wsState.accountVis = { vod: 'public', clip: 'public' };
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
assert.ok(rec.includes('enabled for supported streams') && rec.includes('VOD visibility: public'), rec);
assert.ok(rec.includes('JSMPEG is live-only') && !rec.includes('every stream'), rec);
assert.ok(!rec.includes('bc-ws-openre-rec-on'), 'nothing to fix');
assert.strictEqual(_glRecSummary(ms), 'VOD on OpenRe.Stream');
_wsState.openreRecording = { mode: null, visibility: null, manageUrl: null };
rec = _wsRenderOpenreRecording(ms);
assert.ok(rec.includes('did not say') && !rec.includes('bc-ws-openre-rec-on') && !rec.includes('href='), 'OpenRestream unreachable: said so, and no press that would fail');
assert.strictEqual(_glRecSummary(ms), 'Set on OpenRe.Stream');

_wsState.openreRecording = { mode: 'none', protocol: 'jsmpeg', supported: false };
rec = _wsRenderOpenreRecording(ms);
assert.ok(rec.includes('JSMPEG is live-only') && !rec.includes('Turn on recording'), rec);
assert.strictEqual(_glRecSummary(ms), 'JSMPEG: live only');

(async () => {
    let finishSave, finishProfile;
    const notices = [];
    ctx.toast = (message) => notices.push(message);
    ctx.api = (url) => new Promise(resolve => {
        if (url.endsWith('/profile')) finishProfile = resolve;
        else finishSave = resolve;
    });
    _wsState.selectedId = 708;
    _wsState.selectionVersion = 1;
    _wsState.selectedMs = ms;
    const save = _wsOpenreRecordOn(708);
    const profile = _wsLoadProfile(708);
    // The user leaves and returns after another read. A slot ID comparison alone would miss this.
    _wsState.selectionVersion = 3;
    _wsState.openreRecording = { mode: 'none' };
    finishSave({ recording_mode: 'vod' });
    finishProfile({ ingest_authority: 'openre', recording_mode: 'vod' });
    await Promise.all([save, profile]);
    assert.strictEqual(_wsState.openreRecording.mode, 'none', 'neither stale reply paints a different selection');
    assert.deepStrictEqual(notices, [], 'the stale save cannot show a success in another page instance');
    console.log('✅ workspace OpenRestream ingest, recording capability and slot selection races');
})().catch(error => { console.error(error); process.exitCode = 1; });

'use strict';

/**
 * The owner live from his phone, 12-14: "The frame freezes shortly after I start stream. If I flip camera, it fixes it." and
 * "it's saying it's black". Five of his streams that evening said "only black" a few minutes in while his studio showed the
 * picture, and each was restarted. Three things follow, each proved on a local server in headless Chrome (a 15 s normal
 * stream heals nothing; a camera whose frame count stops is reopened in 3 s; an encoder that stops is switched off and on in
 * 4 s, and the camera reopened when that is not enough; no false black after a reopen):
 * - the studio heals a stopped camera or encoder by itself, as a flip did by hand;
 * - "black" is said only by the camera that is live now, checked against a frame taken from it;
 * - what the camera did goes to the server's log (kind cam).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const bjs = read('public/js/broadcast.js');
const ws = read('public/js/broadcast-workspace.js');

// ── The freeze watch: run its decisions with a fake clock, a fake camera and a fake encoder ──
const src = bjs.slice(bjs.indexOf('const BC_FREEZE_CAMERA_MS'), bjs.indexOf('\nfunction startGlobalDisplayTimers()'));
assert.ok(/function _bcFreezeWatch\(ss, sfuState, framesEncoded\)/.test(src) && /function _bcFreezeTick\(\)/.test(src), 'the watch and its tick are there');
let now = 1_000_000;
const calls = [];
const track = { readyState: 'live', enabled: true, frames: 0, getSettings: () => ({ deviceId: 'cam-1' }) };
const sender = { params: { encodings: [{ active: true }] }, getParameters() { return JSON.parse(JSON.stringify(this.params)); },
    async setParameters(p) { this.params = p; calls.push(`active=${p.encodings[0].active}`); } };
const sfuState = { videoProducer: { closed: false, rtpSender: sender }, transport: { connectionState: 'connected' } };
const ss = { localStream: { getVideoTracks: () => [track] } };
const ctx = {
    Date: { now: () => now }, setTimeout: (fn) => { fn(); return 0; }, Promise, Math, String, JSON,
    document: { hidden: false }, isStreaming: () => true, broadcastState: { settings: {}, activeStreamId: 7 },
    _trackFrameCount: (t) => t.frames, _getPreferredCameraId: () => 'default',
    _switchActiveCamera: async (id, o) => { calls.push(`reopen ${id} force=${o.force}`); },
    updateBroadcastStatusFromConnections: () => {}, _bcCamDiag: (s, ev) => calls.push(ev),
};
vm.createContext(ctx);
vm.runInContext(`${src}\nthis._bcFreezeWatch = _bcFreezeWatch;`, ctx);
const tick = async (camAdvance, encoded) => { now += 1000; if (camAdvance) track.frames += 30; ctx._bcFreezeWatch(ss, sfuState, encoded); await new Promise((r) => setImmediate(r)); };

(async () => {
    // A normal stream: both counters move; nothing happens.
    let enc = 0;
    for (let i = 0; i < 20; i++) await tick(true, enc += 30);
    assert.deepStrictEqual(calls, [], 'a moving picture is left alone');
    // The camera stops: after 3 s it is opened again in place, as Flip does.
    for (let i = 0; i < 4; i++) await tick(false, enc);
    assert.deepStrictEqual(calls, ['camera-stuck', 'reopen cam-1 force=true'], `a stopped camera is reopened: ${calls}`);
    calls.length = 0;
    // Within 30 s nothing more, whatever happens.
    for (let i = 0; i < 10; i++) await tick(false, enc);
    assert.deepStrictEqual(calls, [], 'at most once every 30 s');
    // The camera runs again; then the encoder stops while the camera runs: switched off and on after 4 s.
    for (let i = 0; i < 25; i++) await tick(true, enc += 30);
    calls.length = 0;
    for (let i = 0; i < 5; i++) await tick(true, enc);
    assert.deepStrictEqual(calls, ['encoder-stuck', 'active=false', 'active=true'], `a stopped encoder is restarted first: ${calls}`);
    calls.length = 0;
    // Still stuck 4 s later: the camera is reopened.
    for (let i = 0; i < 5; i++) await tick(true, enc);
    assert.deepStrictEqual(calls, ['encoder-still-stuck', 'reopen cam-1 force=true'], `then the camera is reopened: ${calls}`);
    calls.length = 0;
    // A camera turned off on purpose, or a hidden tab (a phone pauses the camera there), is never "stuck".
    track.enabled = false;
    for (let i = 0; i < 40; i++) await tick(false, enc);
    track.enabled = true; ctx.document.hidden = true;
    for (let i = 0; i < 40; i++) await tick(false, enc);
    assert.deepStrictEqual(calls, [], 'camera off or tab hidden: no heal');

    // ── Wiring ──
    assert.ok(/_bcFreezeTimer = setInterval\(_bcFreezeTick, 1000\);/.test(bjs) && /clearInterval\(_bcFreezeTimer\); _bcFreezeTimer = null;/.test(bjs),
        'the watch runs every second while live, and stops with the stats');
    assert.ok(/producer\.getStats\(\)\.then\(\(report\) =>/.test(src), 'it reads the video sender\'s own stats, not the whole connection\'s');

    // ── "Black" only from the live camera, checked against a real frame ──
    assert.ok(bjs.includes("if (current !== track || track.readyState !== 'live' || ss._lightTrack !== track) {"), 'a watch that outlived a switch says nothing');
    // 12-20: in any browser (Firefox and Safari read the page's own video, which may have no frame to give)
    // 12-20 (review of #1626): an unknown is never black or dark, and it clears a standing note rather than keeping it
    assert.ok(/if \(seen == null\) \{\s*if \(!standing\) return;\s*state = 'ok';/.test(bjs), 'an unknown is never black or dark');
    assert.ok(/const seen = await _bcCameraLuma\(track\);/.test(bjs) && /_bcLightOf\(seen\) === 'ok'/.test(bjs), 'black is checked against a frame from the camera');
    assert.ok(/_stopBroadcastLight\(ss\);[^\n]*\n\s*videoTrack\.stop\(\);/.test(bjs), 'a switch stops the light watch before it stops the camera');
    assert.ok(/const seen = await _bcCameraLuma\(track\);/.test(ws), 'the Go live preview checks its black the same way');

    // ── What the camera did, in the server's log ──
    for (const ev of ['video-ended', 'video-mute', 'video-unmute', 'cam-reopen', 'cam-switch', 'cam-switched', 'cam-switch-failed', 'recovery', 'sfu-replace-failed', 'light-false', 'camera-stuck', 'encoder-stuck', 'encoder-still-stuck', 'heal-failed']) {
        const literal = ev.startsWith('video-') ? `\`\${track.kind}-${ev.slice(6)}\`` : `'${ev}'`;
        assert.ok(bjs.includes(literal) || (ev === 'cam-switch' && bjs.includes("'cam-switch'")), `the studio reports ${ev}`);
    }
    assert.ok(/body: JSON\.stringify\(\{ kind: 'cam', stream_id: ss\.streamData\.id, event, track, detail/.test(bjs), 'kind cam carries the event, the track and the detail');
    assert.ok(/if \(log\.n >= 60 \|\| now - \(log\.last\[event\] \|\| 0\) < 3000\) return;/.test(bjs), 'at most 60 a stream, one of a kind every 3 s');
    assert.ok(/error_name: `cam:\$\{event\}`/.test(bjs), 'a server from before kind cam still logs the event');

    console.log('studio-freeze-heal: ok');
})().catch((e) => { console.error(e); process.exit(1); });

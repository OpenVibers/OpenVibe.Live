'use strict';
/**
 * A camera that shows only black (12-12; VOD 6908, stream 3276: a phone streamed five minutes of black, brightness 0 to
 * 1.3 of 255, with the server, the recording and the player all fine, and nobody was told). The studio watches how much
 * its camera sees (OVCapture.light, openvibe-shared 4.419.0), says so on its preview, and sends { type: 'picture',
 * state }; the server tells viewers when the picture is all black and when it is back, a viewer joining meanwhile is
 * told at once, and only the broadcaster may say it. The player's note is text.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const server = require('../server/streaming/broadcast-server');

const ws = () => { const sent = []; return { readyState: WebSocket.OPEN, bufferedAmount: 0, send: (m) => sent.push(JSON.parse(m)), sent }; };
const log = console.log;
console.log = () => {};
try {
    const viewer = ws();
    const room = { broadcaster: ws(), viewers: new Map([['peer-1', viewer]]) };
    const said = () => viewer.sent.filter((m) => m.type === 'picture-dark').map((m) => m.black);
    server._notePictureLight(3276, room, 'ok');
    assert.deepStrictEqual(said(), [], 'nothing while there is a picture');
    server._notePictureLight(3276, room, 'black');
    server._notePictureLight(3276, room, 'black');
    assert.deepStrictEqual(said(), [true], 'all black: said once');
    assert.strictEqual(room._pictureBlack, true);
    server._notePictureLight(3276, room, 'dark');
    assert.deepStrictEqual(said(), [true, false], 'a dark picture is a picture: the note goes');
    server._notePictureLight(3276, room, 'nonsense');
    assert.deepStrictEqual(said(), [true, false], 'anything else is ignored');
    // 12-13 (stream 3321): a black the studio stops confirming ends after 45 s; one it keeps saying stands.
    server._notePictureLight(3321, room, 'black');
    const at = room._pictureAt;
    server._expirePictureLight(3321, room, at + 44000);
    assert.strictEqual(room._pictureBlack, true, 'said within 45 s: it stands');
    server._expirePictureLight(3321, room, at + 46000);
    assert.strictEqual(room._pictureBlack, false, 'no word for 45 s: not black any more');
    assert.deepStrictEqual(said().slice(-2), [true, false], 'and the viewers hear it is back');
    server._notePictureLight(3321, room, 'ok');
    server._expirePictureLight(3321, room, Date.now() + 600000);
    assert.deepStrictEqual(said().slice(-2), [true, false], 'nothing to expire when not black');
} finally {
    console.log = log;
}

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const srv = read('server/streaming/broadcast-server.js');
assert.ok(/case 'picture':\s*\n(?:\s*\/\/.*\n)*\s*if \(client\.role === 'broadcaster'\) this\._notePictureLight\(client\.streamId, room, msg\.state\);/.test(srv), 'only the broadcaster says it');
assert.ok(srv.includes("this.safeSend(ws, { type: 'picture-dark', black: !!room._pictureBlack });"), 'a viewer joining (or joining again) is told either way');
assert.ok(/this\._startIngestHealth\(streamId, room\);\n(?:\s*\/\/.*\n)*\s*if \(room\._pictureBlack\) this\._notePictureLight\(streamId, room, 'ok'\);/.test(srv), 'a studio that connects again starts clear');
assert.ok(/this\._notePicturePause\(streamId, room, report\);\n\s*this\._expirePictureLight\(streamId, room\);/.test(srv), 'staleness is checked with the ingest health');
const player = read('public/js/stream-player.js');
assert.ok(/case 'picture-dark':\s*\n(?:\s*\/\/.*\n)*\s*if \(msg\.black\) _showCameraDarkNote\(\); else _hideCameraDarkNote\(\);/.test(player));
assert.ok(/words\.textContent = 'The streamer\\'s camera shows only black right now/.test(player), 'the note is text, never markup');
const studio = read('public/js/broadcast.js');
assert.ok(/typeof OVCapture\.light !== 'function'\) return;/.test(studio), 'nothing before the Shared release that has light()');
assert.ok(studio.includes("ws.send(JSON.stringify({ type: 'picture', state }))"), 'the studio tells the server');
assert.ok(studio.includes("let state = document.hidden && d.state === 'black' ? 'ok' : d.state;"), 'never black from a hidden tab');
assert.ok(/else if \(now - \(ss\._lightSentAt \|\| 0\) < 15000\) return;/.test(studio), 'said again every 15 s');
assert.ok(/if \(ss\._lightState === 'black' && ws && ws\.readyState === WebSocket\.OPEN\) \{ try \{ ws\.send\(JSON\.stringify\(\{ type: 'picture', state: 'ok' \}\)\)/.test(studio), 'a stopped watcher takes its black with it');
assert.ok(/_stopBroadcastLight\(ss\);\n\s*_teardownAudioMixer\(ss\);/.test(studio), 'the watcher stops with the stream');
// It follows a new camera every second (12-14, studio-freeze-heal: the 6 s stats loop let it outlive a switch).
assert.ok(/function _bcFreezeTick\(\) \{\s*const ss = getActiveStreamState\(\);\s*if \(!ss\) return;\s*_watchBroadcastLight\(ss\);/.test(studio) && /_bcFreezeTimer = setInterval\(_bcFreezeTick, 1000\);/.test(studio), 'and follows a new camera');
// The preview before going live (ui-note #637): what to try when it stays black, and it stops with the preview.
const workspace = read('public/js/broadcast-workspace.js');
assert.ok(/_glPvGuard\(stream, mode\);\n\s*_glPvLight\(stream\);/.test(workspace), 'the preview watches its light');
assert.ok(workspace.includes("'Your picture is black. Uncover the lens, turn a light on, or try the other camera.'"), 'and says what to try, as text');
assert.ok(/if \(_glPv\.stopLight\) \{ _glPv\.stopLight\(\); _glPv\.stopLight = null; \}\n\s*if \(_glPv\.guard\)/.test(workspace), 'it stops with the preview');
assert.ok(/If the preview stays black, uncover the lens/.test(read('docs/go-live-in-your-browser.md')), 'the guide says it too (ui-note #638)');
console.log('camera dark: viewers told when the picture is all black, late joiners too; the studio and the preview warn, the guide says what to try');
process.exit(0);

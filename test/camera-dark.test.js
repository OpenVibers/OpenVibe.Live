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
} finally {
    console.log = log;
}

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const srv = read('server/streaming/broadcast-server.js');
assert.ok(/case 'picture':\s*\n(?:\s*\/\/.*\n)*\s*if \(client\.role === 'broadcaster'\) this\._notePictureLight\(client\.streamId, room, msg\.state\);/.test(srv), 'only the broadcaster says it');
assert.ok(/if \(room\._pictureBlack\) this\.safeSend\(ws, \{ type: 'picture-dark', black: true \}\)/.test(srv), 'a viewer joining meanwhile is told');
const player = read('public/js/stream-player.js');
assert.ok(/case 'picture-dark':\s*\n(?:\s*\/\/.*\n)*\s*if \(msg\.black\) _showCameraDarkNote\(\); else _hideCameraDarkNote\(\);/.test(player));
assert.ok(/words\.textContent = 'The streamer\\'s camera shows only black right now/.test(player), 'the note is text, never markup');
const studio = read('public/js/broadcast.js');
assert.ok(/typeof OVCapture\.light !== 'function'\) return;/.test(studio), 'nothing before the Shared release that has light()');
assert.ok(/ws\.send\(JSON\.stringify\(\{ type: 'picture', state: d\.state \}\)\)/.test(studio), 'the studio tells the server');
assert.ok(/_stopBroadcastLight\(ss\);\n\s*_teardownAudioMixer\(ss\);/.test(studio), 'the watcher stops with the stream');
assert.ok(/_watchBroadcastLight\(ss\);\n\s*ss\.statsPollPending = true;/.test(studio), 'and follows a new camera');
// The preview before going live (ui-note #637): what to try when it stays black, and it stops with the preview.
const workspace = read('public/js/broadcast-workspace.js');
assert.ok(/_glPvGuard\(stream, mode\);\n\s*_glPvLight\(stream\);/.test(workspace), 'the preview watches its light');
assert.ok(workspace.includes("'Your picture is black. Uncover the lens, turn a light on, or try the other camera.'"), 'and says what to try, as text');
assert.ok(/if \(_glPv\.stopLight\) \{ _glPv\.stopLight\(\); _glPv\.stopLight = null; \}\n\s*if \(_glPv\.guard\)/.test(workspace), 'it stops with the preview');
assert.ok(/If the preview stays black, uncover the lens/.test(read('docs/go-live-in-your-browser.md')), 'the guide says it too (ui-note #638)');
console.log('camera dark: viewers told when the picture is all black, late joiners too; the studio and the preview warn, the guide says what to try');
process.exit(0);

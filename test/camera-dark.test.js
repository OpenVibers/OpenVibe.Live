'use strict';
/**
 * A camera that shows only black (12-12; VOD 6908, stream 3276: a phone streamed five minutes of black, brightness 0 to
 * 1.3 of 255, with the server, the recording and the player all fine, and nobody was told). The studio watches how much
 * its camera sees (OVCapture.light, openvibe-shared 4.419.0), says so on its preview, and sends { type: 'picture',
 * state }; the server tells viewers when the picture is all black and when it is back, a viewer joining meanwhile is
 * told at once, and only the broadcaster may say it. The player's note is text. A screen share is not a camera (12-18):
 * what is black is said as a screen share, on the studio's note and in the viewer's.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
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
    // 12-18: a screen share that is all black is said as a screen share, not as a camera.
    const onScreen = ws();
    const screenRoom = { broadcaster: ws(), viewers: new Map([['peer-2', onScreen]]) };
    const last = () => onScreen.sent.filter((m) => m.type === 'picture-dark').pop();
    server._notePictureLight(3400, screenRoom, 'black', true);
    assert.deepStrictEqual(last(), { type: 'picture-dark', black: true, screen: true }, 'a black screen share is said as one');
    server._notePictureLight(3400, screenRoom, 'black', true);
    assert.strictEqual(onScreen.sent.length, 1, 'the studio says so again every 15 s: nothing new while it stands');
    server._notePictureLight(3400, screenRoom, 'black', false);
    assert.deepStrictEqual(last(), { type: 'picture-dark', black: true, screen: false }, 'what is black changed under a standing black: said again');
    server._notePictureLight(3400, screenRoom, 'black', true);
    server._notePictureLight(3400, screenRoom, 'ok');
    assert.deepStrictEqual(last(), { type: 'picture-dark', black: false, screen: true }, 'the studio own ok keeps what it was');
    assert.strictEqual(screenRoom._pictureScreen, true, 'and a viewer joining now is told which');
    // A studio from before the field sends none: the camera words, as before.
    const oldStudio = ws();
    const oldRoom = { broadcaster: ws(), viewers: new Map([['peer-3', oldStudio]]) };
    server._notePictureLight(3401, oldRoom, 'black');
    assert.deepStrictEqual(oldStudio.sent[0], { type: 'picture-dark', black: true, screen: false }, 'no field: the camera');
} finally {
    console.log = log;
}

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const srv = read('server/streaming/broadcast-server.js');
assert.ok(/case 'picture':\s*\n(?:\s*\/\/.*\n)*\s*if \(client\.role === 'broadcaster'\) this\._notePictureLight\(client\.streamId, room, msg\.state, msg\.screen\);/.test(srv), 'only the broadcaster says it');
assert.ok(srv.includes("this.safeSend(ws, { type: 'picture-dark', black: !!room._pictureBlack, screen: !!room._pictureScreen });"), 'a viewer joining (or joining again) is told either way');
assert.ok(/this\._startIngestHealth\(streamId, room\);\n(?:\s*\/\/.*\n)*\s*if \(room\._pictureBlack\) this\._notePictureLight\(streamId, room, 'ok'\);/.test(srv), 'a studio that connects again starts clear');
assert.ok(/this\._notePicturePause\(streamId, room, report\);\n\s*this\._expirePictureLight\(streamId, room\);/.test(srv), 'staleness is checked with the ingest health');
const player = read('public/js/stream-player.js');
assert.ok(/case 'picture-dark':\s*\n(?:\s*\/\/.*\n)*\s*if \(msg\.black\) _showCameraDarkNote\(msg\.screen\); else _hideCameraDarkNote\(\);/.test(player));
assert.ok(/words\.textContent = text;/.test(player), 'the note is text, never markup');
const studio = read('public/js/broadcast.js');
assert.ok(/typeof OVCapture\.light !== 'function'\) return;/.test(studio), 'nothing before the Shared release that has light()');
assert.ok(studio.includes("ws.send(JSON.stringify({ type: 'picture', state, screen }))"), 'the studio tells the server, and says what the picture is');
assert.ok(studio.includes("let state = document.hidden && d.state === 'black' ? 'ok' : d.state;"), 'never black from a hidden tab');
assert.ok(/else if \(now - \(ss\._lightSentAt \|\| 0\) < 15000\) return;/.test(studio), 'said again every 15 s');
assert.ok(/if \(ss\._lightState === 'black' && ws && ws\.readyState === WebSocket\.OPEN\) \{ try \{ ws\.send\(JSON\.stringify\(\{ type: 'picture', state: 'ok' }\)\)/.test(studio), 'a stopped watcher takes its black with it');
assert.ok(/_stopBroadcastLight\(ss\);\n\s*_teardownAudioMixer\(ss\);/.test(studio), 'the watcher stops with the stream');
// It follows a new camera every second (12-14, studio-freeze-heal: the 6 s stats loop let it outlive a switch).
assert.ok(/function _bcFreezeTick\(\) \{\s*const ss = getActiveStreamState\(\);\s*if \(!ss\) return;\s*_watchBroadcastLight\(ss\);/.test(studio) && /_bcFreezeTimer = setInterval\(_bcFreezeTick, 1000\);/.test(studio), 'and follows a new camera');
// The preview before going live (ui-note #637): what to try when it stays black, and it stops with the preview.
const workspace = read('public/js/broadcast-workspace.js');
assert.ok(/_glPvGuard\(stream, mode\);\n\s*_glPvLight\(stream\);/.test(workspace), 'the preview watches its light');
assert.ok(workspace.includes("'Your picture is black. Uncover the lens, turn a light on, or try the other camera.'"), 'and says what to try, as text');
assert.ok(/if \(_glPv\.stopLight\) \{ _glPv\.stopLight\(\); _glPv\.stopLight = null; \}\n\s*if \(_glPv\.guard\)/.test(workspace), 'it stops with the preview');
assert.ok(/If the preview stays black, uncover the lens/.test(read('docs/go-live-in-your-browser.md')), 'the guide says it too (ui-note #638)');

// ── The words themselves, run from the real source (12-18: a screen share is named as one) ───────────────
/** One function's source text, from its declaration to its closing brace. */
const fnOf = (src, name) => {
    const at = src.search(new RegExp('\\nfunction ' + name + '\\('));
    assert.ok(at >= 0, `${name} is there`);
    let i = src.indexOf(') {', at) + 2, depth = 0;
    for (; i < src.length; i++) { if (src[i] === '{') depth++; else if (src[i] === '}' && --depth === 0) break; }
    return src.slice(at, i + 1);
};
/** A page with just enough document for a note: elements remember their id, and find their children by tag. */
const fakePage = (containerId) => {
    const byId = new Map();
    const make = (tag) => {
        let id = '';
        const el = {
            tag, className: '', dataset: {}, children: [], attrs: {}, parent: null,
            get id() { return id; },
            set id(v) { if (id) byId.delete(id); id = String(v); if (id) byId.set(id, el); },
            setAttribute(k, v) { this.attrs[k] = v; },
            append(...kids) { for (const k of kids) { k.parent = el; el.children.push(k); } },
            appendChild(kid) { kid.parent = el; el.children.push(kid); return kid; },
            prepend(kid) { kid.parent = el; el.children.unshift(kid); },
            remove() { if (el.parent) { const i = el.parent.children.indexOf(el); if (i >= 0) el.parent.children.splice(i, 1); el.parent = null; } if (id) byId.delete(id); },
            querySelector(sel) { return el.children.find((k) => k.tag === sel) || null; },
        };
        return el;
    };
    const container = make('div');
    container.id = containerId;
    const document = { getElementById: (key) => byId.get(key) || null, createElement: (tag) => make(tag) };
    return { document, container, byId };
};

{
    // The viewer's note: the camera words as before, and a screen share named as one.
    const page = fakePage('video-container');
    const ctx = { document: page.document, console };
    vm.createContext(ctx);
    vm.runInContext(`${fnOf(player, '_showCameraDarkNote')}\n${fnOf(player, '_hideCameraDarkNote')}\nthis.show = _showCameraDarkNote; this.hide = _hideCameraDarkNote;`, ctx);
    const words = () => { const n = page.byId.get('camera-dark-note'); return n ? n.querySelector('span').textContent : null; };
    ctx.show(false);
    const note = page.byId.get('camera-dark-note');
    assert.ok(note, 'the viewer gets a note');
    assert.strictEqual(note.attrs.role, 'status');
    assert.ok(note.className.includes('camera-dark-note'));
    assert.strictEqual(words(), 'The streamer\'s camera shows only black right now. Your player is fine; the sound goes on.');
    ctx.show(true);
    assert.strictEqual(page.container.children.length, 1, 'still one note');
    assert.strictEqual(words(), 'The streamer\'s screen share shows only black right now. Your player is fine; the sound goes on.', 'a screen share is named as one');
    ctx.hide();
    assert.strictEqual(words(), null, 'and it goes when the picture is back');
    ctx.show();
    assert.ok(/camera shows only black/.test(words()), 'a server that sends no field: the camera words, as before');
}

{
    // The studio's own note over its preview.
    const page = fakePage('bc-notes-holder');
    page.document.querySelector = (sel) => (sel === '.bc-video-container' ? page.container : null);
    const ctx = { document: page.document, console };
    vm.createContext(ctx);
    vm.runInContext(`${fnOf(studio, '_bcNotes')}\n${fnOf(studio, '_bcNotesTidy')}\n${fnOf(studio, '_showBroadcastLightNote')}\nthis.note = _showBroadcastLightNote;`, ctx);
    const words = () => { const n = page.byId.get('bc-light-note'); return n ? n.querySelector('span').textContent : null; };
    ctx.note('black', false);
    assert.ok(/^Your camera shows only black: viewers see nothing\./.test(words()), 'the camera words, as before');
    ctx.note('black', true);
    assert.ok(/^Your screen share shows only black: viewers see nothing\./.test(words()), 'a screen share is named as one');
    assert.strictEqual(page.byId.get('bc-light-note').dataset.state, 'black');
    ctx.note('dark', true);
    assert.ok(/^Your screen share is very dark/.test(words()));
    ctx.note('dark', false);
    assert.ok(/^Your picture is very dark/.test(words()));
    ctx.note('ok', true);
    assert.strictEqual(words(), null, 'ok takes it away');
    assert.strictEqual(page.byId.get('bc-notes'), undefined, 'and the empty stack goes');
}

{
    // What the studio says the picture is: its own setting, or what the track says it is.
    const ctx = { broadcastState: { settings: { screenShare: false } } };
    vm.createContext(ctx);
    vm.runInContext(`${fnOf(studio, '_bcLightIsScreen')}\nthis.isScreen = _bcLightIsScreen;`, ctx);
    assert.strictEqual(ctx.isScreen({ getSettings: () => ({ displaySurface: 'window' }) }), true, 'the track says it is a screen');
    assert.strictEqual(ctx.isScreen({ getSettings: () => ({ facingMode: 'user' }) }), false, 'a camera is not');
    assert.strictEqual(ctx.isScreen(null), false, 'no track and no setting: not a screen');
    ctx.broadcastState.settings.screenShare = true;
    assert.strictEqual(ctx.isScreen({ getSettings: () => ({}) }), true, 'the studio says so too (a composite has no displaySurface)');
    ctx.broadcastState.settings.screenShare = false;
    assert.strictEqual(ctx.isScreen({ getSettings() { throw new Error('no'); } }), false, 'a track that will not say: not a screen');
}

console.log('camera dark: viewers told when the picture is all black (a screen share said as one), late joiners too; the studio and the preview warn, the guide says what to try');
process.exit(0);

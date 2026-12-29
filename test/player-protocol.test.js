'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../public/js/stream-player.js'), 'utf8');
const start = source.indexOf('function initPlayer(stream) {');
const end = source.indexOf('function initJSMPEG(', start);
assert.ok(start >= 0 && end > start, 'load the actual launcher shared by Live, embeds and popout');

const calls = [];
let state;
const note = (name) => (...args) => calls.push([name, ...args]);
const ctx = vm.createContext({
    streamRef: null,
    window: {
        __ovPlayerStartAt: 0,
        streamPip: { attach: note('pip') },
    },
    document: { getElementById: () => null },
    destroyPlayer: () => { ctx.streamRef = null; calls.push(['destroy']); },
    _ovViewsLivePlayer: note('views'),
    setViewerPausedIntent: note('paused'),
    ovMarkLabels: note('labels'),
    _resetPlayerRevealState: note('reveal'),
    _applyLoaderThumb: note('poster'),
    _resetPlayerLoadState: note('reset'),
    _setPlayerStatus: (next) => { state = next; calls.push(['status']); },
    initJSMPEG: note('jsmpeg'),
    initWebRTC: note('webrtc'),
    initHLS: note('hls'),
    setupVideoControls: note('controls'),
    initDVR: note('dvr'),
});
vm.runInContext(source.slice(start, end), ctx, { filename: 'stream-player.js' });

for (const [protocol, transport, endpoint] of [
    ['jsmpeg', 'jsmpeg', { videoPort: 9712 }],
    ['webrtc', 'webrtc', { wsPath: '/stream' }],
    ['rtmp', 'hls', { hlsUrl: '/test/playlist.m3u8' }],
]) {
    calls.length = 0;
    const stream = { id: 21, protocol, endpoint };
    assert.equal(ctx.initPlayer(stream), true);
    assert.equal(calls[0][0], 'destroy', 'existing player closes before the next offer');
    assert.deepEqual(calls[1], ['views', stream], 'an accepted stream attaches views once after teardown');
    assert.equal(calls.filter(([name]) => name === 'views').length, 1);
    assert.deepEqual(calls.filter(([name]) => ['jsmpeg', 'webrtc', 'hls'].includes(name)),
        [transport === 'webrtc' ? [transport, stream] : [transport, endpoint, stream]]);
    assert.equal(ctx.streamRef, stream);
    assert.equal(state.protocol, protocol);
    assert.deepEqual(calls.slice(-2), [['controls'], ['dvr', stream]]);
}

for (const protocol of ['future-format', undefined, '', null]) {
    calls.length = 0;
    const stream = { id: 22, protocol, endpoint: { videoPort: 9712 }, thumbnail_url: '/test/thumb.jpg' };
    assert.equal(ctx.initPlayer(stream), false, 'including when the endpoint looks like a legacy offer');
    assert.deepEqual(calls, [['destroy'], ['poster', null], ['status']],
        'no transports, camera, telemetry, controls, or DVR for an unsupported format');
    assert.equal(ctx.streamRef, null, 'no unsupported stream can replace the terminal loading state');
    assert.equal(state.phase, 'error');
    assert.equal(state.severity, 'error');
    assert.equal(state.title, 'Unsupported playback format');
}
// The terminal loader must not keep or repaint a previous stream's thumbnail.
const thumbStart = source.indexOf('function _applyLoaderThumb(stream) {');
const thumbEnd = source.indexOf('// Views (Task 14', thumbStart);
assert.ok(thumbStart >= 0 && thumbEnd > thumbStart);
let staleImage;
let destroyed = 0;
const classes = new Set();
const style = new Map([['--loader-b', 'old sample']]);
const placeholder = {
    dataset: {},
    classList: { add: (v) => classes.add(v), remove: (v) => classes.delete(v) },
    style: { setProperty: (k, v) => style.set(k, v), removeProperty: (k) => style.delete(k) },
    _ovLoader: { element: {}, update() {}, destroy() { ++destroyed; } },
    contains: () => true,
};
const thumb = vm.createContext({
    document: { querySelector: () => placeholder, getElementById: () => null },
    window: { OVPlayerShape: { hint() { assert.fail('the previous thumbnail must not change the shape'); } } },
    Image: class { constructor() { staleImage = this; this.naturalWidth = 160; this.naturalHeight = 90; } },
});
vm.runInContext(source.slice(thumbStart, thumbEnd), thumb);
thumb._applyLoaderThumb({ thumbnail_url: '/test/previous.jpg' });
assert.equal(placeholder.dataset.thumb, '/test/previous.jpg');
thumb._applyLoaderThumb(null);
assert.equal(destroyed, 1);
assert.equal(placeholder.dataset.thumb, undefined);
assert.equal(classes.has('has-thumb'), false);
assert.equal(style.size, 0);
staleImage.onload();
assert.equal(style.size, 0);
// JSMPEG opens the address the server names (the relay's own host), and the page's host only when it names none.
{
    const from = source.indexOf('function initJSMPEG(endpoint, stream) {');
    const opened = [];
    const box = vm.createContext({ window: { location: { hostname: 'site.example', protocol: 'https:' } }, JSMpeg: {}, playerType: null,
        document: { getElementById: () => ({}), querySelector: () => null }, getJsmpegBufferProfile: () => ({}), _setPlayerStatus() {}, _pushPlayerDiagnostic() {},
        startJSMPEG: (url) => opened.push(url) });
    vm.runInContext(source.slice(from, source.indexOf('\nfunction startJSMPEG(', from)), box, { filename: 'stream-player.js' });
    box.initJSMPEG({ videoPort: 9712, wsUrl: 'wss://ingest.example:9712' }, { id: 21 });
    box.initJSMPEG({ videoPort: 9712 }, { id: 21 });
    assert.deepEqual(opened, ['wss://ingest.example:9712', 'wss://site.example:9712']);
}

console.log('player-protocol: explicit JSMPEG/WebRTC/RTMP dispatch and unsupported teardown passed');

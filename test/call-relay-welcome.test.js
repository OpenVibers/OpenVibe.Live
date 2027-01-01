'use strict';

// Exercise the real call WebSocket client, with only the socket, UI and browser transport
// faked. The policy lives on the current socket, never on a previous call or a server error.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const src = fs.readFileSync(path.join(__dirname, '../public/js/call.js'), 'utf8');
function extract(name) {
    const re = new RegExp('^(?:async )?function ' + name + '\\(', 'm');
    const start = re.exec(src)?.index;
    assert.notEqual(start, undefined, name);
    const end = src.indexOf('\n}', start);
    assert.ok(end > start, name);
    return src.slice(start, end + 2);
}
function fixture(vcMode = false) {
    const sockets = [], configs = [], toasts = [], stops = [], states = [], rendered = [];
    class Socket {
        static OPEN = 1;
        constructor(url) { this.url = url; this.readyState = Socket.OPEN; this.bufferedAmount = 0; this.out = []; sockets.push(this); }
        send(payload) { this.out.push(JSON.parse(payload)); }
        close() { this.closed = true; this.onclose?.(); }
        receive(msg) { this.onmessage?.({ data: JSON.stringify(msg) }); }
    }
    const callState = {
        streamId: 'public', channelId: 'public', vcMode, connecting: true, cameraOff: true,
        localStream: { getTracks: () => [{ stop: () => stops.push('local') }] }, peers: new Map(), ws: null, relaySocket: null,
    };
    const ctx = vm.createContext({
        callState,
        console, WebSocket: Socket, location: { protocol: 'https:', host: 'live.test' },
        MediaStream: class {},
        RTCPeerConnection: class { constructor(config) { configs.push(config); } close() {} },
        CALL_WS_MAX_BUFFERED_AMOUNT: 1 << 20,
        _iceServers: [{ urls: 'turn:127.0.0.1:9', username: 'fixture', credential: 'fixture' }],
        _getAuthToken: () => 'not-a-real-session',
        _connectUiLeft: () => { callState.channelId = null; },
        _closeCallVideoPopout() {}, _callSounds: {}, _sharedPeerAudioCtx: null,
        _stopLevelLoop() {}, _closePeerContextMenu() {},
        _callSystemMessage() {}, _startLevelLoop() {}, _stopViewerCallStatusSync() {}, _applyLocalParticipantInfo() {},
        _renderCallUI() { rendered.push(callState.joined); },
        _closePeer(id) { callState.peers.get(id)?.pc?.close(); },
        _resolveParticipantDisplayName(p) { return p?.displayName || 'Test'; },
        _setConnState(state) { states.push(state); },
        _startViewerCallStatusSync() {},
        showToast(msg) { toasts.push(msg); },
        setTimeout, clearTimeout, clearInterval,
    });
    vm.runInContext([
        '_connectCallWs', '_handleCallMessage', '_sendCallMsg', '_createPeerConnection', '_attachPeerPc',
        '_handleOffer', '_handleAnswer', '_handleIceCandidate', 'leaveCall', '_cleanupCall', '_callDisplayChanged',
    ].map(extract).join('\n'), ctx);
    vm.runInContext('function vcLeave() { leaveCall(); _connectUiLeft(); }', ctx);
    const connect = () => {
        vm.runInContext('_connectCallWs()', ctx);
        const ws = sockets.at(-1);
        ws.onopen();
        return ws;
    };
    return { ctx, callState, configs, toasts, stops, states, rendered, connect };
}
const welcome = { type: 'welcome', channelId: 'public', peerId: 'me', participants: [{ peerId: 'remote' }] };
const peerMessages = [
    { type: 'peer-joined', peerId: 'before-welcome' },
    { type: 'offer', fromPeerId: 'before-welcome', sdp: { type: 'offer', sdp: 'fixture' } },
    { type: 'answer', fromPeerId: 'before-welcome' },
    { type: 'ice-candidate', fromPeerId: 'before-welcome', candidate: {} },
];
for (const [marker, vcMode] of [[{}, false], [{ relay_only: false }, true], [{ relay_only: 'true' }, false]]) {
    const f = fixture(vcMode);
    const ws = f.connect();
    assert.deepEqual(ws.out, [{ type: 'auth-update', token: 'not-a-real-session' }], 'authentication must still precede welcome');
    for (const msg of peerMessages) ws.receive(msg);
    vm.runInContext("_sendCallMsg({ type: 'ice-candidate' })", f.ctx);
    assert.equal(f.callState.peers.size, 0);
    assert.deepEqual(ws.out.map(x => x.type), ['auth-update']);
    ws.receive({ ...welcome, ...marker });
    assert.equal(ws.closed, true, 'legacy or malformed welcome closes the socket instead of joining');
    assert.equal(f.callState.joined, false);
    assert.equal(f.callState.connecting, false);
    assert.equal(f.callState.ws, null);
    assert.equal(f.callState.relaySocket, null);
    assert.equal(f.callState.intentionalDisconnect, true);
    assert.deepEqual(f.stops, ['local'], 'local capture is released on refusal');
    assert.equal(f.configs.length, 0, 'never starts any peer RTC');
    assert.equal(f.toasts.length, 1, 'explain the refusal without a reconnect loop');
    assert.match(f.toasts[0], /relay is not ready/i);
    if (vcMode) assert.equal(f.callState.channelId, null, 'the voice-channel panel’s leave path runs');
}

const f = fixture();
const first = f.connect();
first.receive({ ...welcome, relay_only: true });
assert.equal(f.callState.joined, true);
assert.equal(f.callState.relaySocket, first);
assert.equal(f.configs.length, 1);
assert.equal(f.configs[0].iceTransportPolicy, 'relay');
assert.deepEqual(f.states, ['connected']);
vm.runInContext("_sendCallMsg({ type: 'ice-candidate' })", f.ctx);
assert.deepEqual(first.out.map(x => x.type), ['auth-update', 'ice-candidate']);

// A delayed event captured from the old socket and a new unverified socket must not inherit trust.
const delayed = first.onmessage;
const second = f.connect();
assert.equal(f.callState.relaySocket, null);
delayed({ data: JSON.stringify({ ...welcome, relay_only: true }) });
for (const msg of peerMessages) second.receive(msg);
assert.equal(f.configs.length, 1);
assert.equal(f.callState.peers.size, 0);
second.receive(welcome);
assert.equal(second.closed, true);
assert.equal(f.callState.joined, false);
assert.deepEqual(second.out.map(x => x.type), ['auth-update']);
console.log('call-relay-welcome: auth first, exact socket enforcement, fail closed, capture cleanup and reconnect guard');

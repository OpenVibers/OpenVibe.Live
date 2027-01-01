'use strict';
// The page and embed use one player. Exercise only its local close-status UI, with no real socket or media.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const source = read('public/js/agent-player.js');

function fixture(curtainUp = false, wasTerminal = false) {
    const sockets = [], timers = new Map();
    let next = 0;
    class LocalEventSource {
        constructor() { this.listeners = new Map(); sockets.push(this); }
        addEventListener(type, callback) { this.listeners.set(type, callback); }
        close() { /* No live socket, no messages. */ }
        send() { throw new Error('fixture must not send anything'); }
        finish(code) { this.listeners.get('close')({ code }); }
    }
    const window = { location: { protocol: 'https:', host: 'fixture.invalid' } };
    const classes = new Set(wasTerminal ? ['is-link-changed'] : []);
    const state = { hidden: true, textContent: '', classList: { add: v => classes.add(v), remove: v => classes.delete(v) } };
    const curtain = { hidden: !curtainUp };
    const video = { addEventListener() {}, removeEventListener() {} };
    vm.runInNewContext(source, { window, WebSocket: LocalEventSource, setTimeout: f => { const id = ++next; timers.set(id, f); return id; }, clearTimeout: id => timers.delete(id) });
    const player = window.AgentPlayer.create({ streamId: 1, video, state, curtain });
    return { state, classes, curtain, timers, sockets, player };
}

for (const curtainUp of [false, true]) {
    const f = fixture(curtainUp);
    f.sockets[0].finish(4003);
    assert.equal(f.state.textContent, "This stream's link changed", 'a terminal close says what happened immediately');
    assert.equal(f.state.hidden, false);
    assert.equal(f.timers.size, 0, 'no local retry timer');
    assert.equal(f.sockets.length, 1);
    assert.equal(f.curtain.hidden, !curtainUp, 'the existing curtain is not altered');
    assert.ok(f.classes.has('is-link-changed'), 'the terminal message can be seen above the curtain');
    f.sockets[0].finish(1006); // a late ordinary event cannot overwrite the final label
    assert.equal(f.state.textContent, "This stream's link changed");
    f.player.close();
}
const ordinary = fixture(false, true);
assert.ok(!ordinary.classes.has('is-link-changed'), 'a fresh player clears the old display class');
ordinary.sockets[0].finish(1006);
assert.equal(ordinary.state.textContent, 'Reconnecting…', 'ordinary close keeps the existing copy');
assert.equal(ordinary.timers.size, 1, 'ordinary retry remains scheduled (not executed by this fixture)');
assert.ok(!ordinary.classes.has('is-link-changed'));
ordinary.player.close();
assert.equal(ordinary.timers.size, 0);
const stopped = fixture();
stopped.player.close();
stopped.sockets[0].finish(4003);
assert.equal(stopped.state.textContent, '', 'a player already left does not change the display');
assert.equal(stopped.timers.size, 0);
assert.match(read('public/js/agent-stream.js'), /AgentPlayer\.create\(\{[\s\S]*?state: stateEl/);
assert.match(read('public/js/agent-embed.js'), /AgentPlayer\.create\(\{[^\n]*state: stateEl/);
console.log('agent-player-link-changed: both curtain states, ordinary close and already left, no actual connection');

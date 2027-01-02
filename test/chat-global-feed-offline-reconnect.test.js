'use strict';
// Exercise the real cross-feed UI callbacks with a stand-in socket and manual clock.
// No network, account, message delivery or service is used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'chat.js'), 'utf8');
const from = src.indexOf('function _syncGlobalFeed()');
const to = src.indexOf('function _handleGlobalFeedMessage(', from);
assert.ok(from >= 0 && to > from, 'the cross-feed callbacks exist');
const state = src.split('\n').filter(l => /^(let|const) _(globalFeed|GLOBAL_FEED)\w* =/.test(l)).join('\n');

function fixture(streamId, channelId, global = true, all = false) {
    const sockets = [], timers = new Map();
    let seq = 0;
    class StandIn {
        constructor() { sockets.push(this); }
        close() {}
        send() { throw new Error('No messages are sent by this fixture'); }
    }
    const ctx = vm.createContext({
        JSON, URLSearchParams,
        Math: Object.create(Math, { random: { value: () => 0.5 } }),
        window: { location: { hostname: 'example.invalid', port: '', protocol: 'https:' } },
        localStorage: { getItem: () => null },
        WebSocket: StandIn, console: { log() {}, warn() {} },
        chatStreamId: streamId, chatChannelUserId: channelId,
        chatSettings: { showGlobalInStream: global, showAllStreamsInStream: all },
        setTimeout: (fn, ms) => { timers.set(++seq, { fn, ms }); return seq; },
        clearTimeout: id => timers.delete(id),
        _handleGlobalFeedMessage: () => {},
    });
    vm.runInContext(state + '\n' + src.slice(from, to), ctx);
    return {
        ctx, sockets, timers,
        sync: () => vm.runInContext('_syncGlobalFeed()', ctx),
        drop: () => sockets.at(-1).onclose({ code: 1006 }),
        advance: () => { const [id, timer] = timers.entries().next().value; timers.delete(id); timer.fn(); },
    };
}

for (const [stream, channel] of [[null, 12], [23, null], [23, 12]]) {
    for (const [global, all] of [[true, false], [false, true]]) {
        const f = fixture(stream, channel, global, all);
        f.sync();
        assert.equal(f.sockets.length, 1, 'a wanted feed initially opens');
        f.drop();
        assert.equal(f.timers.size, 1, 'a wanted feed recovers even on an offline channel');
        assert.equal([...f.timers.values()][0].ms, 3000, 'the original first delay stays');
        f.advance();
        assert.equal(f.sockets.length, 2, 'the timeout reopens the wanted feed');
        assert.equal(f.timers.size, 0);
    }
}

// A new page or settings change may happen before the old timeout fires.
for (const stop of ['leave', 'off', 'offline']) {
    const f = fixture(23, 12);
    f.sync(); f.drop();
    assert.equal(f.timers.size, 1);
    if (stop === 'leave') { f.ctx.chatStreamId = null; f.ctx.chatChannelUserId = null; }
    if (stop === 'off') { f.ctx.chatSettings.showGlobalInStream = false; }
    if (stop === 'offline') { f.ctx.chatStreamId = null; }
    f.advance();
    assert.equal(f.sockets.length, stop === 'offline' ? 2 : 1, stop + ' is checked again after the wait');
}
for (const [stream, channel, global, all] of [[null, null, true, false], [null, 12, false, false]]) {
    const f = fixture(stream, channel, global, all);
    f.sync();
    assert.equal(f.sockets.length, 0, 'no context or both settings off: no feed');
    assert.equal(f.timers.size, 0);
}
const f = fixture(null, 12);
f.sync();
const old = f.sockets[0];
f.drop(); f.sync();
assert.equal(f.timers.size, 0, 'the new feed clears the old timer');
old.onclose({ code: 1006 });
assert.equal(f.timers.size, 0, 'a stale close does not affect the new feed');
assert.equal(f.sockets.length, 2);
console.log('chat-global-feed-offline-reconnect: offline/live, both settings, context changed during wait and stale close');

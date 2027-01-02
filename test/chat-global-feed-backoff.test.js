'use strict';
/**
 * The global feed (the second /ws/chat socket a stream page opens) waits longer after each failed attempt, spreads its
 * retries like the main chat socket (0.75 to 1.25 times the step), goes straight to the longest wait on close code
 * 4029, and starts again from 3 s only once a socket opened. Runs the real functions from public/js/chat.js with a
 * stand-in WebSocket and clock.
 *
 *   node test/chat-global-feed-backoff.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'chat.js'), 'utf8');
function extract(name) {
    const m = new RegExp('function ' + name + '\\(').exec(src);
    assert.ok(m, name + '() must exist');
    let i = src.indexOf('{', m.index);
    for (let depth = 0; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) return src.slice(m.index, i + 1);
    }
    throw new Error('unbalanced ' + name);
}
const state = src.split('\n').filter((l) => /^(let|const) _(globalFeed|GLOBAL_FEED)\w* =/.test(l)).join('\n');
assert.ok(/_globalFeedReconnectDelay/.test(state) && /_GLOBAL_FEED_RECONNECT_MAX/.test(state), 'the feed state is declared');

const sockets = [];
const timers = [];
let random = 0.5;
class FakeSocket {
    constructor(url) { this.url = url; this.sent = []; sockets.push(this); }
    send(m) { this.sent.push(m); }
    close() {}
}
const ctx = {
    JSON, URLSearchParams,
    Math: Object.create(Math, { random: { value: () => random } }),
    console: { log() {}, warn() {} },
    window: { location: { hostname: 'openvibe.live', port: '', protocol: 'https:' } },
    localStorage: { getItem: () => null },
    WebSocket: FakeSocket,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {},
    chatStreamId: 12,
    chatSettings: { showGlobalInStream: true, showAllStreamsInStream: false },
    _handleGlobalFeedMessage: () => {},
    _chatEvRefreshGlobalCards: () => {},   // a socket that opened again reads the cards once more (chat.js)
};
vm.createContext(ctx);
vm.runInContext([state, extract('_openGlobalFeed'), extract('_closeGlobalFeed')].join('\n'), ctx);

const last = () => sockets[sockets.length - 1];
// A failed attempt: the socket closes without opening; the retry timer fires and opens the next one.
function fail(code = 1006) {
    last().onclose({ code });
    const t = timers[timers.length - 1];
    t.fn();
    return t.ms;
}

vm.runInContext('_openGlobalFeed()', ctx);
const waits = [fail(), fail(), fail(), fail(), fail(), fail()];
assert.deepStrictEqual(waits, [3000, 4500, 6750, 10125, 15187.5, 20000], 'each failed attempt waits longer, up to 20 s');
assert.strictEqual(fail(), 20000, 'and stays at the longest wait while Chat is down');

// It opens: the next drop starts from 3 s again.
last().onopen();
assert.strictEqual(fail(), 3000, 'after a socket opened the first retry is 3 s again');

// The retry is spread: with the lowest and highest draw the wait is 0.75 and 1.25 times the step.
last().onopen();
random = 0;
assert.strictEqual(fail(), 2250, 'lowest spread is 0.75 times the step');
last().onopen();
random = 0.999999;
assert.ok(Math.abs(fail() - 3750) < 0.01, 'highest spread is 1.25 times the step');
random = 0.5;

// Close code 4029 (too many sockets from one address): straight to the longest wait.
last().onopen();
assert.strictEqual(fail(4029), 20000, 'code 4029 waits the longest at once');

console.log('chat-global-feed-backoff: the global feed backs off, spreads its retries and resets once it opened');

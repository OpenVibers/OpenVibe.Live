'use strict';
/**
 * After the last stream ended the Go live page asks the server on for what RobotStreamer shows (followRsSignoff in
 * public/js/broadcast.js): also when the first look got no answer and "Signing off again" comes five minutes later.
 *   node test/rs-signoff-follow.test.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'broadcast.js'), 'utf8');
const cut = (name) => { const i = src.indexOf(`function ${name}(`); assert.ok(i > 0, name); return src.slice(i, src.indexOf('\n}\n', i) + 3); };

/** Runs the page's own function against `server(seconds)`; → what was shown at each ask, by second. */
async function follow(server, { until = 9000, live = () => false } = {}) {
    let now = 0, next = null;
    const shown = [];
    const ctx = vm.createContext({
        esc: (s) => s, isStreaming: () => live(now), canUseRobotStreamerRestream: () => true,
        clearTimeout: () => { next = null; }, setTimeout: (fn, ms) => { next = { fn, at: now + ms / 1000 }; return 1; },
        ask: () => { const a = server(now); shown.push([now, a.note]); return a; },
    });
    vm.runInContext(`let _rsSignoffNote = null, _rsSignoffPending = false, _rsSignoffTimer = null;
        async function pollRestreamStatus() { const a = ask(); _rsSignoffNote = a.note; _rsSignoffPending = a.pending; }
        ${cut('rsSignoffLine')} ${cut('followRsSignoff')} globalThis.start = followRsSignoff; globalThis.line = rsSignoffLine;`, ctx);
    ctx.start();
    while (next && next.at <= until) { const t = next; next = null; now = t.at; await t.fn(); }
    return { shown, last: shown.at(-1)?.[0] ?? 0, line: ctx.line() };
}

(async () => {
    const STILL = 'RobotStreamer still shows you live. Signing off again.';
    // Offline at the first look (150 s): nothing is said and the page stops soon after.
    const calm = await follow((s) => ({ note: null, pending: s < 155 }));
    assert.ok(calm.last <= 210, `no long asking after a clean end (${calm.last} s)`);
    assert.equal(calm.line, '');
    // The first look got no answer; the note comes at 310 s and goes at 620 s, when RobotStreamer shows the robot off.
    const late = await follow((s) => ({ note: s >= 310 && s < 620 ? STILL : null, pending: s < 620 }));
    assert.ok(late.shown.some(([s, n]) => n === STILL && s <= 340), 'the late note is shown');
    assert.equal(late.shown.at(-1)[1], null, 'and taken away again');
    assert.equal(late.line, '');
    assert.ok(late.last <= 650, `then the page stops (${late.last} s)`);
    // A server that never ends: two hours at most.
    const long = await follow(() => ({ note: null, pending: true }), { until: 20000 });
    assert.equal(long.last, 7200, 'two hours at most');
    // Live again: the ordinary poll takes over.
    const again = await follow(() => ({ note: null, pending: true }), { live: (s) => s >= 100 });
    assert.ok(again.last < 100, 'a new stream ends the asking');
    console.log('rs-signoff-follow: ok');
})().catch((err) => { console.error(err); process.exit(1); });

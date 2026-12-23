/**
 * openvibe-sdk/service in Live (plan T1, the last kit consumer): the non-drill SIGTERM/SIGINT shutdown is the
 * kit's gracefulStop, not a hand-written setTimeout chain. The stop steps flip readiness and stop the jobs,
 * beforeDrain closes sockets and child processes while the server still listens, the HTTP server drains for
 * 4 s, then analytics and the database close; past 5 s the process exits 1. The drill branch stays its own.
 * The static half reads server/index.js; the behavioural half drives gracefulStop with Live's options.
 *
 *   node test/service-kit.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { gracefulStop } = require('openvibe-sdk/service');

const source = fs.readFileSync(path.join(__dirname, '../server/index.js'), 'utf8');
const quiet = { log() {}, warn() {}, error() {} };

// ── Static: server/index.js ──────────────────────────────────────────────────────
assert.match(source, /const \{ gracefulStop(, [A-Za-z]+)* \} = require\('openvibe-sdk\/service'\)/);
assert.strictEqual(source.split('gracefulStop(').length - 1, 1, 'exactly one gracefulStop( call');
const at = source.indexOf('gracefulStop(');
const call = source.slice(at, source.indexOf('\n});', at));
assert.match(call, /name: 'Live'/);
assert.match(call, /signals: false/);
// A timing option may be a number literal or a module-level numeric constant (e.g. SHUTDOWN_DEADLINE_MS, which
// shutdown() also uses for the analytics flush budget): what is checked is the value it resolves to, not its syntax.
function optionMs(name) {
    const m = new RegExp(`\\b${name}: ([0-9_]+|[A-Za-z_$][\\w$]*),`).exec(call);
    assert.ok(m, `gracefulStop is given ${name}`);
    if (/^[0-9_]+$/.test(m[1])) return { value: Number(m[1].replace(/_/g, '')), constant: null };
    const def = new RegExp(`^const ${m[1]} = ([0-9_]+);`, 'm').exec(source);
    assert.ok(def, `${name}: ${m[1]} is a top-level numeric const in server/index.js`);
    assert.strictEqual(source.split(new RegExp(`\\b${m[1]} =`)).length - 1, 1, `${m[1]} is assigned once`);
    return { value: Number(def[1].replace(/_/g, '')), constant: m[1] };
}
const drain = optionMs('drainMs');
const deadline = optionMs('deadlineMs');
assert.strictEqual(drain.value, 4000, 'the HTTP drain is 4 s');
assert.strictEqual(deadline.value, 5000, 'the shutdown deadline is 5 s');
assert.ok(drain.value < deadline.value, 'the drain ends before the deadline');
if (deadline.constant) {
    // The analytics flush budget is measured against the same deadline the kit enforces, not a second number.
    assert.match(source, new RegExp(`shutdownDeadline = performance\\.now\\(\\) \\+ ${deadline.constant};`),
        'shutdown() budgets analytics against the deadline the kit enforces');
}
assert.match(call, /deadlineExitCode: 1/);
assert.match(call, /beforeDrain:/);
assert.ok(at > source.indexOf('const server = http.createServer(app);'), 'the stopper is created after the server exists');
const stopAt = call.indexOf('stop: [');
const firstStep = call.slice(stopAt, call.indexOf('\n        },', stopAt));
assert.ok(stopAt > 0 && firstStep.includes('_bootComplete = false'), 'readiness flips before anything else stops (the first stop step)');

const fn = source.slice(source.indexOf('function shutdown('), source.indexOf("process.on('SIGTERM', shutdown)"));
assert.match(fn, /if \(drill\.enabled\) \{/, 'the drill branch is still there');
const nonDrill = fn.slice(fn.indexOf('        return;\n    }\n'));
assert.match(nonDrill, /stopper\.stop\(signal\)/);
assert.doesNotMatch(nonDrill, /process\.exit\(1\), 5000/, 'the old 5 s exit-1 timer is gone');
assert.doesNotMatch(nonDrill, /server\.close\(/);
assert.match(source, /process\.on\('SIGTERM', shutdown\)/);
assert.match(source, /process\.on\('SIGINT', shutdown\)/);

// ── Behaviour: Live's options, exits stubbed ─────────────────────────────────────
(async () => {
    const server = http.createServer((_req, res) => res.end('ok'));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const order = [];
    const mark = (what) => () => { order.push(`${what}${server.listening ? '' : ' (closed)'}`); };
    let exited = null;
    let exits = 0;
    const kit = gracefulStop({
        name: 'Live', server, signals: false, drainMs: drain.value, deadlineMs: deadline.value, deadlineExitCode: 1,
        stop: [mark('ready off'), () => { throw new Error('a failing stop step does not stop the stop'); }, mark('jobs')],
        beforeDrain: mark('sockets'),
        close: [mark('analytics'), mark('db')],
        exit: (c) => { exited = c; exits++; },
        log: quiet,
    });
    // The kit arms its deadline and drain timers with the resolved values (recorded, not waited for).
    const armed = [];
    const realSetTimeout = global.setTimeout;
    global.setTimeout = (fn, ms, ...rest) => { armed.push(ms); return realSetTimeout(fn, ms, ...rest); };
    let stops;
    try { stops = Promise.all([kit.stop('SIGTERM'), kit.stop('SIGINT')]); } finally { global.setTimeout = realSetTimeout; }
    const [code, again] = await stops;
    assert.strictEqual(armed[0], 5000, 'the hard deadline is armed at 5 s when the stop begins');
    assert.deepStrictEqual(order, ['ready off', 'jobs', 'sockets', 'analytics (closed)', 'db (closed)'],
        'stop steps and beforeDrain run while listening; close steps after the drain');
    assert.strictEqual(code, 0);
    assert.strictEqual(again, 0, 'a second signal changes nothing');
    assert.strictEqual(exited, 0);
    assert.strictEqual(exits, 1, 'exit is called once');
    assert.strictEqual(server.listening, false);

    // The drain timer is armed at 4 s once the stop steps are done.
    const server2 = http.createServer((_req, res) => res.end('ok'));
    await new Promise((r) => server2.listen(0, '127.0.0.1', r));
    const drainTimers = [];
    const kit2 = gracefulStop({
        name: 'Live', server: server2, signals: false, drainMs: drain.value, deadlineMs: deadline.value, deadlineExitCode: 1,
        stop: [], close: [], exit: () => {}, log: quiet,
        beforeDrain: () => {
            const realSetTimeout2 = global.setTimeout;
            global.setTimeout = (fn, ms, ...rest) => { drainTimers.push(ms); return realSetTimeout2(fn, ms, ...rest); };
            setImmediate(() => { global.setTimeout = realSetTimeout2; });
        },
    });
    assert.strictEqual(await kit2.stop('SIGTERM'), 0);
    assert.deepStrictEqual(drainTimers, [4000], 'the HTTP drain is cut at 4 s');
    console.log('service-kit: ok');
})().catch((err) => { console.error(err); process.exit(1); });

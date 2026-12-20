'use strict';
/**
 * Supervisor + completion guards for test/security-secrets.test.js (Live#1589 review): a worker whose
 * parent channel closes first exits cleanly (no ERR_IPC_DISCONNECTED stack, suite still reports through
 * the surviving workers), and the parent kills only stalled workers — ones with no progress for the
 * whole stall window — never slow-but-progressing ones that a total-time budget would misread under load.
 *
 *   node test/security-worker-supervisor.test.js
 */
const assert = require('assert');
const { fork } = require('child_process');
const { EventEmitter, once } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runWorkers, sendSummary } = require('./security-secrets.test');

class FakeChild extends EventEmitter {
    constructor() { super(); this.killed = null; }
    kill(signal) { this.killed = signal; return true; }
    disconnect() {}
}

(async () => {
    // sendSummary resolves (never throws) with no channel at all.
    await sendSummary({ ok: true });
    console.log('  ✓ sendSummary resolves with no IPC channel');

    // Parent goes away first: a real forked worker that sends after disconnect exits 0, stderr clean.
    const script = path.join(os.tmpdir(), `ov-send-guard-${process.pid}.js`);
    fs.writeFileSync(script, `
const { sendSummary } = require(${JSON.stringify(path.join(__dirname, 'security-secrets.test.js'))});
setTimeout(() => { sendSummary({ ok: true }).then(() => process.exit(0)); }, 300);
`);
    try {
        const child = fork(script, [], { silent: true });
        let stderr = '';
        child.stderr.on('data', (d) => { stderr += d; });
        child.disconnect();
        const [code] = await Promise.race([
            once(child, 'exit'),
            new Promise((_, reject) => setTimeout(() => reject(new Error('guard worker did not exit within 15s')), 15000)),
        ]);
        assert.strictEqual(code, 0, 'worker exits 0 when the parent goes away first');
        assert.ok(!stderr.includes('ERR_IPC_DISCONNECTED') && !/uncaught/i.test(stderr), 'no uncaught IPC stack: ' + stderr);
        console.log('  ✓ worker exits cleanly when the parent disconnects first');
    } finally {
        fs.rmSync(script, { force: true });
    }

    // Slow but progressing: total time far past the stall window, yet never killed.
    {
        const fakes = [new FakeChild(), new FakeChild(), new FakeChild()];
        const t0 = Date.now();
        const parts = await runWorkers({
            stallMs: 90,
            spawn: (i) => {
                const fake = fakes[i];
                let n = 0;
                const tick = setInterval(() => {
                    n++;
                    if (n >= 10) { clearInterval(tick); fake.emit('message', { totalPaths: 7, found: [], writes: [], badLogs: [], answered: 1, statuses: {}, timedOut: [], failures: 0 }); }
                    else fake.emit('message', { progress: Date.now() });
                }, 30);
                return fake;
            },
        });
        assert.strictEqual(parts.length, 3, 'all progressing workers resolve');
        assert.ok(Date.now() - t0 > 250, 'total time exceeded the old total-time budget');
        assert.ok(fakes.every((f) => f.killed === null), 'no progressing worker was killed');
        console.log('  ✓ slow-but-progressing workers are never killed');
    }

    // Stalled: progress once, then silence — killed after the stall window, named in the error.
    {
        const fakes = [new FakeChild(), new FakeChild(), new FakeChild()];
        let caught = null;
        try {
            await runWorkers({
                stallMs: 90,
                spawn: (i) => {
                    const fake = fakes[i];
                    if (i === 1) setTimeout(() => fake.emit('message', { progress: Date.now() }), 20);
                    return fake;
                },
            });
        } catch (e) { caught = e; }
        assert.ok(caught && /worker 0 stalled/.test(caught.message) || /worker \d stalled/.test(caught && caught.message), 'stall named: ' + (caught && caught.message));
        assert.ok(fakes.some((f) => f.killed === 'SIGKILL'), 'stalled worker SIGKILLed');
        console.log('  ✓ stalled worker is killed and named after the stall window');
    }

    console.log('security-worker-supervisor: all passed');
})().catch((e) => { console.error(e); process.exit(1); });

'use strict';

const assert = require('node:assert/strict');
process.env.LIVE_DRILL = '1';
const dests = require('../server/openre/destination-viewers');
const client = require('../server/openre/openre-client');
const mirror = require('../server/openre/mirror');
const db = require('../server/db/database');
const manager = require('../server/streaming/restream-manager');
const totals = require('../server/streaming/viewer-totals');
const clock = Date.now;
const stream = { id: 500, managed_stream_id: 9, user_id: 7, started_at: new Date(clock() - 10000).toISOString(), viewer_count: 3 };
let now = clock(), session, reply, legacy, available, peaks;
const active = (id = 'current') => ({ session_id: id, managed_stream_id: stream.managed_stream_id, state: 'live' });
mirror.sessionForStream = async id => id === stream.id ? session : null;
client.enabled = () => available;
client.destinationViewers = () => reply();
db.recordDestinationPeak = async (...args) => peaks.push(args);
manager.getExternalViewerCountsForUser = async () => legacy || { total: 0, complete: true, breakdown: [] };
const destination = (viewers, platform = 'twitch', at = now) => ({ platform, viewers, at });
const envelope = (rows, metadata = {}) => ({ stream_id: 'managed-definition', session_id: 'current', live: true, destinations: rows, ...metadata });
function reset() {
    dests._reset();
    now += 100;
    session = active();
    available = true;
    legacy = null;
    peaks = [];
}
async function check(count, complete, label, sampled = count) {
    const actual = await totals.forStream(stream);
    assert.deepEqual([actual.native, actual.external, actual.total, actual.complete], [3, count, 3 + count, complete], label);
    if (sampled !== null) assert.deepEqual((await totals.liveSampleTotals([stream])).total, 3 + sampled, label);
}
const deferred = () => {
    let resolve, reject;
    const promise = new Promise((r, j) => { resolve = r; reject = j; });
    return { promise, resolve, reject };
};
let failures = 0;
async function attempt(label, run) {
    reset();
    try { await run(); console.log(label + ': pass'); } catch (e) { failures++; console.error(label + ':', e); }
}
(async () => {
    Date.now = () => now;
    await attempt('explicit verified zero, positive and live empty', async () => {
        for (const rows of [[destination(0)], [destination('7')], []]) {
            dests._reset();
            reply = async () => envelope(rows);
            await check(Number(rows[0]?.viewers || 0), true);
        }
        assert.equal(peaks.some(r => r[2] === 0), true, 'a genuine zero is a valid peak sample');
    });
    for (const [label, read, binding] of [
        ['no upstream session', () => ({ live: false, destinations: [] }), active()],
        ['live response without session', () => envelope([], { session_id: null }), active()],
        ['mismatched session with numbers', () => envelope([destination(27)], { session_id: 'previous' }), active()],
        ['missing local session', () => envelope([destination(0)]), null],
        ['ended local session', () => envelope([destination(0)]), { ...active(), state: 'ended' }],
        ['other slot session', () => envelope([destination(0)]), { ...active(), managed_stream_id: 10 }],
        ['live marker missing', () => envelope([destination(27)], { live: undefined }), active()],
        ['missing destinations', () => envelope(undefined), active()],
        ['malformed destination entries', () => envelope([null, [], 'entry']), active()],
    ]) await attempt(label, async () => {
        session = binding;
        reply = async () => read();
        await check(0, false);
        assert.deepEqual(peaks, []);
    });
    await attempt('unknown counts keep a healthy sibling, never become zero or a peak', async () => {
        for (const n of [null, undefined, 'invalid', false, -1, 1.5, {}, Number.MAX_SAFE_INTEGER + 1]) {
            dests._reset();
            reply = async () => envelope([destination(n), destination(5, 'youtube')]);
            await check(5, false);
            const counts = (await totals.liveCounts(stream)).ext.breakdown.map(p => p.count);
            assert.deepEqual(counts, [null, 5]);
        }
        assert.equal(peaks.every(row => row[1] === 'youtube' && row[2] === 5), true);
    });
    await attempt('two unresolved Twitch outputs are partial and do not set an ambiguous peak', async () => {
        reply = async () => envelope([destination(7), destination(11), destination(2, 'youtube')]);
        await check(9, false, 'keep the known subtotal conservatively; do not assume identity', 2);
        assert.ok(peaks.length && peaks.every(row => row[1] === 'youtube'));
    });
    await attempt('an unresolved overlap with an enabled legacy destination is partial', async () => {
        legacy = { total: 7, complete: true, breakdown: [{ platform: 'twitch', count: 7 }] };
        reply = async () => envelope([destination(11)]);
        await check(7, false);
        assert.deepEqual(peaks, []);
    });
    await attempt('disabled or verifiably unlinked integration does not taint native count', async () => {
        available = false;
        reply = () => assert.fail('disabled does not call transport');
        await check(0, true);
        available = true;
        session = null;
        reply = async () => client.NO_DESTINATION_DEFINITION;
        await check(0, true);
        session = active();
        await check(0, false, 'local live binding cannot be certified empty by missing definition');
    });
    await attempt('same local stream loses stale cache when mirrored session changes during the request', async () => {
        const waiting = deferred(), entered = deferred();
        reply = () => { entered.resolve(); return waiting.promise; };
        const reading = totals.forStream(stream);
        await entered.promise;
        session = active('next');
        waiting.resolve(envelope([destination(27)]));
        const stale = await reading;
        assert.deepEqual([stale.external, stale.complete], [0, false]);
        reply = async () => envelope([destination(0)], { session_id: 'next' });
        await check(0, true);
    });
    for (const order of ['old-first', 'new-first']) for (const outcome of ['both-success', 'old-failure', 'new-failure']) {
        await attempt('concurrent ' + order + ' ' + outcome, async () => {
            const old = deferred(), fresh = deferred(), one = deferred(), two = deferred();
            let calls = 0;
            reply = () => {
                if (++calls === 1) { one.resolve(); return old.promise; }
                two.resolve(); return fresh.promise;
            };
            const earlier = totals.forStream(stream);
            await one.promise;
            now++;
            const newer = totals.forStream(stream);
            await two.promise;
            const finishEarlier = () => outcome === 'old-failure' ? old.reject(new Error('fixture old outage')) : old.resolve(envelope([destination(27)]));
            const finishNewer = () => outcome === 'new-failure' ? fresh.reject(new Error('fixture new outage')) : fresh.resolve(envelope([destination(0)]));
            if (order === 'old-first') {
                finishEarlier();
                const a = await earlier;
                assert.deepEqual([a.external, a.complete], [0, false], 'earlier response never becomes fresh while newer pending');
                finishNewer();
            } else {
                finishNewer();
                await newer;
                finishEarlier();
                const late = await earlier;
                assert.deepEqual([late.external, late.complete], [0, outcome !== 'new-failure'], 'late reads follow only the newest accepted evidence');
            }
            const current = await newer;
            assert.deepEqual([current.external, current.complete], [0, outcome !== 'new-failure']);
            assert.ok(peaks.every(row => row[2] === 0), 'superseded sample writes no peak');
            if (outcome === 'new-failure') reply = async () => envelope([destination(12)]);
            else reply = () => assert.fail('read uses the newest cached zero');
            await check(outcome === 'new-failure' ? 12 : 0, true);
        });
    }
    if (failures) process.exitCode = 1;
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => { Date.now = clock; });

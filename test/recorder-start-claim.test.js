'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../server/streaming/recorder.js'), 'utf8');
const gate = () => {
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    return { resolve, promise };
};
const next = () => new Promise(setImmediate);
function fixture() {
    const calls = { db: [], ownership: [], starts: [] };
    const mock = { lookup: async (id) => ({ id, is_live: 1 }), owned: async () => false, mode: async () => 'vod' };
    const module = { exports: {} };
    vm.runInNewContext(source, {
        module,
        console: { log() {}, error() {}, warn() {} },
        require(name) {
            if (name === '../db/database') return { getStreamById(id) { calls.db.push(id); return mock.lookup(id); },
                resolveStreamRecordingMode(stream) { return mock.mode(stream); } };
            if (name === '../media-client' || name === '../media-proxy/utc-timeline') return {};
            if (name === '../openre/mirror') return { ownsStream(id) { calls.ownership.push(id); return mock.owned(id); } };
            throw new Error(`Unexpected dependency in hermetic preflight: ${name}`);
        },
    });
    const recorder = module.exports;
    recorder._installProducerWatch = () => {};
    recorder._partStarted = () => {};
    const record = async (id, _stream, rec) => { calls.starts.push([id, rec.part]); };
    recorder._startRtpRecording = record;
    recorder._startRtmpRecording = record;
    return { recorder, calls, mock };
}

(async () => {
    const { recorder, calls, mock } = fixture();
    const db = gate(), ownership = gate();
    mock.lookup = () => db.promise;
    mock.owned = () => ownership.promise;
    const first = recorder.startRecording(10, 'webrtc');
    const duplicateBeforeDb = recorder.startRecording(10, 'webrtc');
    db.resolve({ id: 10, is_live: 1 });
    await next();
    const duplicateDuringOwnership = recorder.startRecording(10, 'webrtc');
    ownership.resolve(false);
    await Promise.all([first, duplicateBeforeDb, duplicateDuringOwnership]);
    assert.deepEqual(calls.starts, [[10, 1]], 'overlapping callers launch precisely one recording');
    assert.deepEqual(calls.db, [10]);
    assert.deepEqual(calls.ownership, [10]);

    const canceled = gate(), replacement = gate();
    let reads = 0;
    mock.owned = async () => false;
    mock.lookup = () => (++reads === 1 ? canceled.promise : replacement.promise);
    const old = recorder.startRecording(11, 'webrtc');
    await recorder.finalizeStream(11);
    const fresh = recorder.startRecording(11, 'webrtc', {}, { part: 2 });
    canceled.resolve({ id: 11, is_live: 1 });
    await old;
    const again = recorder.startRecording(11, 'webrtc');
    replacement.resolve({ id: 11, is_live: 1 });
    await Promise.all([fresh, again]);
    assert.equal(reads, 2, 'the canceled caller does not clear the replacement claim');
    assert.deepEqual(calls.starts, [[10, 1], [11, 2]], 'only the explicitly restarted part is created');

    // A different owner can register while standalone preflight is pending; do not overwrite it.
    const pending = gate();
    mock.lookup = (id) => Promise.resolve({ id, is_live: 1 });
    mock.owned = () => pending.promise;
    const yielding = recorder.startRecording(12, 'rtmp');
    await next();
    const external = recorder.adoptExternal(12, { vodId: 'example' });
    pending.resolve(false);
    await yielding;
    assert.equal(recorder.getActiveRecording(12), external);
    assert.deepEqual(calls.starts, [[10, 1], [11, 2]]);

    // A failed lookup does not poison the stream's claim.
    mock.lookup = async () => { throw new Error('db temporarily unavailable'); };
    await assert.rejects(recorder.startRecording(13, 'webrtc'), /temporarily unavailable/);
    mock.lookup = async (id) => ({ id, is_live: 1 });
    await recorder.startRecording(13, 'webrtc');
    assert.deepEqual(calls.starts, [[10, 1], [11, 2], [13, 1]]);
    // A produce event can pass the first read while live, yet the stream ends before the delayed mode
    // lookup completes. Test both an explicit finalization and the later DB read returning non-live.
    const mode = gate();
    mock.lookup = async (id) => ({ id, is_live: 1, protocol: 'webrtc' });
    mock.mode = () => mode.promise;
    const ending = recorder.startOnProduce(14);
    await next();
    await recorder.finalizeStream(14);
    mode.resolve('vod');
    await ending;
    assert.deepEqual(calls.db.filter(id => id === 14), [14], 'finalize cancels the produce preflight, even before the DB updates');

    let liveReads = 0;
    mock.lookup = async (id) => ({ id, is_live: ++liveReads === 1 ? 1 : 0, protocol: 'webrtc' });
    await recorder.startOnProduce(15);
    assert.equal(liveReads, 2, 'a still-owned produce preflight rechecks the live row in startRecording');
    assert.deepEqual(calls.starts, [[10, 1], [11, 2], [13, 1]], 'neither ended stream launches a recorder');
    assert.equal(recorder._startClaims.size, 0);
    assert.equal(recorder._produceStarts.size, 0);
    console.log('recorder-start-claim: concurrency, cancellation including blocked mode lookup, current live state, adoption, and retry passed');
})().catch(err => { console.error(err); process.exitCode = 1; });

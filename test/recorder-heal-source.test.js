'use strict';
// The heal starts a part only while the stream still has a source (server/streaming/recorder.js
// reconcileLiveRecordings; production, 12-18: stream 3445 was healed at 08:52, 08:53 and 08:55,
// every attempt ending in "No video or audio producer ... recording not started", because the
// broadcaster was gone and the room only kept its state for the resume grace). What this proves:
//   - a WebRTC or WHIP stream with no producer left gets no part;
//   - a stream with a producer is healed, as before;
//   - the RTMP path keeps its own publisher check, and the protocols the heal never covered
//     stay untouched.
//   node --import ./test/helpers/pg-preload.mjs test/recorder-heal-source.test.js
const assert = require('assert');
const db = require('../server/db/database');
const recorder = require('../server/streaming/recorder');
const sfu = require('../server/streaming/webrtc-sfu');

(async () => {
    const started = [];
    recorder.startRecording = async (sid, proto) => { started.push([sid, proto]); };
    db.getLiveStreams = async () => ([
        { id: 9001, protocol: 'webrtc', is_live: 1 },
        { id: 9002, protocol: 'whip', is_live: 1 },
        { id: 9003, protocol: 'webrtc', is_live: 1 },
        { id: 9004, protocol: 'rtmp', is_live: 1 },
        { id: 9005, protocol: 'jsmpeg', is_live: 1 },
    ]);
    db.resolveStreamRecordingMode = async () => 'vod';
    recorder._recordedElsewhere = async () => false;
    const rooms = new Set(['stream-9003']);
    sfu.hasProducers = (roomId) => rooms.has(roomId);

    const reset = () => { started.length = 0; recorder._healAttempts.clear(); recorder.activeRecordings.clear(); recorder._produceStarts.clear(); };
    reset();
    await recorder.reconcileLiveRecordings();
    assert.deepStrictEqual(started.map(([sid]) => sid), [9003], 'only the stream with a producer gets a part');

    // The case the heal exists for: the broadcaster is there, the recording is not.
    reset();
    rooms.clear();
    rooms.add('stream-9001');
    await recorder.reconcileLiveRecordings();
    assert.deepStrictEqual(started.map(([sid]) => sid), [9001], 'a stream with a producer is healed');

    // No source at all: no part, whatever the protocol (the RTMP branch has its own publisher
    // check, and jsmpeg was never healed).
    reset();
    rooms.clear();
    await recorder.reconcileLiveRecordings();
    assert.deepStrictEqual(started.map(([sid]) => sid), [], 'no source, no part');

    console.log('recorder heal source: all checks passed');
})().catch((err) => { console.error(err); process.exit(1); });

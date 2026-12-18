'use strict';
const assert = require('node:assert/strict');
const { createPublisher, context, audio, video } = require('./helpers/rtmp-first-media-session');

const stamped = [];
const database = require.resolve('../server/db/database');
require.cache[database] = {
    id: database, filename: database, loaded: true,
    exports: { async noteStreamMedia(id) { stamped.push(id); return true; } },
};
const first = require('../server/streaming/first-media');
let cleanup;
const onDone = (id) => { cleanup = first.noteRtmpSession(id); };
context.nodeEvent.on('donePublish', onDone);

(async () => {
    for (const [type, body, codec] of [[8, audio, 'audioCodec'], [9, video, 'videoCodec']]) {
        const p = createPublisher();
        first.watchRtmpSession(p.nms, p.session.id).bind(type);
        p.send(type, body.config);
        assert.ok(p.session[codec], 'the real server sets a codec on sequence initialization alone');
        p.close(); // Actual NMS donePublish, followed by deletion and socket close.
        assert.equal(await cleanup, false, 'codec initialization cannot stamp media');
        assert.deepEqual(stamped, []);
    }

    const p = createPublisher();
    const watch = first.watchRtmpSession(p.nms, p.session.id);
    assert.equal(first.watchRtmpSession(p.nms, p.session.id), watch);
    watch.bind(30);
    p.send(8, audio.config);
    p.send(9, video.config);
    p.send(1, '00000080', 0); // Real protocol control message: Set Chunk Size.
    p.send(9, '5700');        // Legacy video command, not a coded picture.
    p.send(9, '1702000000');  // AVC end of sequence.
    p.send(9, '9461763031000000000000'); // Enhanced RTMP video metadata, not a coded picture.
    p.send(9, '9261763031000000000000'); // Enhanced RTMP end of sequence.
    p.send(8, 'af01');       // Header only, after an earlier larger message reused the parser buffer.
    p.send(9, '1701000000');
    p.send(9, '1701000000000000046742c00a'); // AVC coded tag carrying only an SPS (configuration, not a picture).
    p.send(9, '17010000000000000665'); // Truncated NAL length, not a complete coded unit.
    p.send(8, audio.frame, 2); // A different message stream on the same RTMP connection.
    assert.deepEqual(stamped, []);
    p.send(9, video.frame);
    assert.deepEqual(stamped, [30], 'a genuine incoming IDR counts');
    assert.equal(Object.hasOwn(p.session, 'rtmpHandler'), false, 'normal dispatch is restored after evidence');
    assert.equal(p.session.socket.listenerCount('close'), 0, 'no residual watcher once the stream is known');
    p.send(8, audio.frame);
    p.close();
    assert.equal(await cleanup, false, 'donePublish does not restamp');
    assert.deepEqual(stamped, [30]);

    const pending = createPublisher();
    const late = first.watchRtmpSession(pending.nms, pending.session.id);
    pending.send(8, audio.config);
    pending.send(8, audio.frame);
    pending.close();
    assert.equal(await cleanup, false, 'there is no Live row to stamp yet');
    assert.deepEqual(stamped, [30]);
    assert.equal(await late.bind(31), true, 'a publisher that leaves during setup retains its real AAC packet');
    assert.deepEqual(stamped, [30, 31]);

    const abrupt = createPublisher();
    const unbound = first.watchRtmpSession(abrupt.nms, abrupt.session.id);
    abrupt.send(9, video.config);
    abrupt.send(9, video.frame);
    abrupt.close({ donePublish: false });
    assert.equal(await unbound.bind(32), true, 'a packet is retained even if there is no donePublish');

    const disconnected = createPublisher();
    const empty = first.watchRtmpSession(disconnected.nms, disconnected.session.id);
    disconnected.send(8, audio.config);
    disconnected.close({ donePublish: false });
    assert.equal(empty.bind(33), undefined, 'no retained evidence for a config-only socket close');

    const refused = createPublisher();
    const discarded = first.watchRtmpSession(refused.nms, refused.session.id);
    refused.send(8, audio.frame);
    discarded.forget();
    refused.close();
    assert.equal(discarded.bind(34), undefined, 'refused publisher evidence cannot reach a row');
    assert.deepEqual(stamped, [30, 31, 32]);
    assert.equal(first._watching.size, 0, 'every publisher watch has been cleaned up');
    console.log('rtmp-first-media: all checks passed');
})().catch((err) => { console.error(err); process.exitCode = 1; })
    .finally(() => context.nodeEvent.removeListener('donePublish', onDone));

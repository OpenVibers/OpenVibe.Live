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
const onDone = (id, streamPath) => first.endRtmpSession(id, streamPath);
context.nodeEvent.on('donePublish', onDone);

(async () => {
    for (const [type, body, codec] of [[8, audio, 'audioCodec'], [9, video, 'videoCodec']]) {
        const p = createPublisher();
        first.watchRtmpSession(p.nms, p.session.id).bind(type);
        p.send(type, body.config);
        assert.ok(p.session[codec], 'the real server sets a codec on sequence initialization alone');
        p.close(); // Actual NMS donePublish, followed by deletion and socket close.
        assert.deepEqual(stamped, []);
    }

    const p = createPublisher();
    const watch = first.watchRtmpSession(p.nms, p.session.id);
    assert.notEqual(first.watchRtmpSession(p.nms, p.session.id), watch, 'a duplicate publish gets no access to the active proof');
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
    assert.equal(watch.flow.count, 1, 'the watch goes on after evidence: it counts media messages (flow)');
    assert.equal(p.session.socket.listenerCount('close'), 1, 'the epoch remains registered until unpublish or socket close');
    assert.equal(await first.watchRtmpSession(p.nms, p.session.id).bind(39), undefined, 'a duplicate publish cannot reacquire the active socket after first media');
    p.send(8, audio.frame);
    p.send(8, audio.config);
    assert.equal(watch.flow.count, 2, 'coded audio counts as media, its configuration does not');
    p.close();
    assert.equal(Object.hasOwn(p.session, 'rtmpHandler'), false, 'normal dispatch is restored when the publication ends');
    assert.equal(p.session.socket.listenerCount('close'), 0, 'no residual watcher after close');
    assert.deepEqual(stamped, [30]);

    const pending = createPublisher();
    const late = first.watchRtmpSession(pending.nms, pending.session.id);
    pending.send(8, audio.config);
    pending.send(8, audio.frame);
    pending.close();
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
    // NMS leaves the connection open after unpublish. A second publication can finish Live's async setup first.
    // Only the original callback may bind evidence retained from the unpublishing publisher.
    const reused = createPublisher({ active: false });
    const watches = [];
    const onPre = (id) => { watches.push(first.watchRtmpSession(reused.nms, id)); };
    context.nodeEvent.on('prePublish', onPre);
    try {
        reused.publish(1, 'publisher-a');
        reused.send(8, audio.config);
        reused.send(8, audio.frame);
        reused.unpublish();
        assert.equal(first._watching.size, 0, 'A relinquishes the connection slot on unpublish, despite unbound media');
        reused.publish(2, 'publisher-b');
        reused.send(8, audio.config, 2);
        assert.equal(await watches[1].bind(36), undefined, 'B finishes DB setup first, but has only sent config');
        assert.notEqual(watches[0], watches[1], 'a new RTMP publication needs its own evidence even on the same connection');
        assert.equal(await watches[0].bind(35), true, 'A kept its real packet for its own delayed DB setup');
        assert.deepEqual(stamped, [30, 31, 32, 35], 'crossed binds cannot stamp B with audio sent by A');
        reused.unpublish();
        // Even reusing the original RTMP message stream and path is a new publication after unpublish.
        reused.publish(1, 'publisher-a');
        reused.send(8, audio.frame);
        assert.notEqual(watches[2], watches[0]);
        assert.equal(await watches[2].bind(37), true, 'the next publication can record its actual packet');
        reused.close();
    } finally {
        context.nodeEvent.removeListener('prePublish', onPre);
    }
    assert.deepEqual(stamped, [30, 31, 32, 35, 37]);
    assert.equal(first._watching.size, 0, 'every publisher watch has been cleaned up');
    console.log('rtmp-first-media: all checks passed');
})().catch((err) => { console.error(err); process.exitCode = 1; })
    .finally(() => context.nodeEvent.removeListener('donePublish', onDone));

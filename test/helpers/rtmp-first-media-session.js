'use strict';

const { EventEmitter } = require('node:events');
const RtmpSession = require('node-media-server/src/node_rtmp_session');
const context = require('node-media-server/src/node_core_ctx');
// FLV tag bodies from a one-second FFmpeg sample (black 32×32 video and silent AAC).
// The AVC frame below includes only its IDR NAL, not the encoder's informational SEI.
const audio = { config: 'af00120856e500', frame: 'af01de02004c61766336312e31392e313031000230400e' };
const video = {
    config: '17000000000142c00affe100166742c00ada25b011000003000100000300028f1226a001000468ce0fc8',
    frame: '17010000000000000c6588843a2628000902c9d75e',
};

function createPublisher({ active = true } = {}) {
    const socket = new EventEmitter();
    socket.write = () => true;
    const session = new RtmpSession({ rtmp: { gop_cache: true } }, socket);
    session.appname = 'live';
    if (active) {
        session.isPublishing = true;
        session.publishStreamId = 1;
        session.publishStreamPath = '/live/test-publisher';
    }
    session.videoFps = 30; // Avoid the real parser's five-second startup measurement timer.
    return {
        session,
        nms: { getSession: (id) => context.sessions.get(id) },
        publish(streamId, streamName) {
            session.isStarting = true;
            session.parserPacket = { header: { stream_id: streamId } };
            session.onPublish({ streamName });
        },
        unpublish() { session.onDeleteStream({ streamId: session.publishStreamId }); },
        send(type, hex, streamId = 1) {
            const data = Buffer.from(hex, 'hex');
            const chunk = Buffer.alloc(12 + data.length);
            chunk[0] = type === 8 ? 4 : type === 9 ? 5 : 2; // format 0 RTMP message header
            chunk.writeUIntBE(data.length, 4, 3);
            chunk[7] = type;
            chunk.writeUInt32LE(streamId, 8);
            data.copy(chunk, 12);
            session.rtmpChunkRead(chunk, 0, chunk.length);
        },
        close({ donePublish = true } = {}) {
            if (donePublish && session.isPublishing) this.unpublish();
            context.sessions.delete(session.id);
            socket.emit('close');
        },
    };
}

module.exports = { createPublisher, context, audio, video };

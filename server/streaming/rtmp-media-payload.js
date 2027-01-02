'use strict';

// AVC/HEVC coded tags can still contain only parameter sets, delimiters or filler. Look for a VCL
// (picture) NAL. The decoder configuration chooses the length-field width; absent config uses four.
function hasPictureNal(payload, offset, end, sequence, hevc) {
    const lengthOffset = hevc ? 26 : 9; // cached FLV tag header (5) + hvcC (21) or avcC (4)
    const width = sequence && sequence.length > lengthOffset ? 1 + (sequence[lengthOffset] & 3) : 4;
    while (offset + width < end) {
        const size = payload.readUIntBE(offset, width);
        offset += width;
        if (!size || offset + size > end) return false;
        const kind = hevc ? (payload[offset] >> 1) & 63 : payload[offset] & 31;
        if (hevc ? size > 2 && kind < 32 : size > 1 && ((kind >= 1 && kind <= 5) || (kind >= 19 && kind <= 21))) {
            return true;
        }
        offset += size;
    }
    return false;
}

const HVC1 = 0x68766331;   // 'hvc1'
const AV01 = 0x61763031;   // 'av01'

// FLV tag bodies delivered by node-media-server 2.7.x on complete RTMP messages. The parser
// may reuse a larger buffer; only header.length bytes belong to this packet.
function mediaPacket(session, streamId, streamPath) {
    const { header, payload } = session.parserPacket || {};
    if (!header || !session.isPublishing || !streamId || header.stream_id !== streamId
        || session.publishStreamId !== streamId || session.publishStreamPath !== streamPath) return false;
    if (header.type !== 8 && header.type !== 9) return false;
    const size = header.length;
    if (!Buffer.isBuffer(payload) || !Number.isInteger(size) || size <= 1 || size > payload.length) return false;
    if (header.type === 8) {
        const format = payload[0] >> 4;
        // NMS uses the same packet-type byte for legacy Opus as AAC: 0 is decoder config, 1 is coded audio.
        if (format === 10 || format === 13) return size > 2 && payload[1] === 1;
        return format <= 8 || format === 11 || format === 14;
    }

    const frameType = (payload[0] >> 4) & 7;
    const kind = payload[0] & 15;
    if (frameType < 1 || frameType > 4) return false; // Frame type 5 is a video command, not a picture.
    if (payload[0] & 128) {
        // NMS 2.7.4 recognizes hvc1 (three composition-time bytes only in type 1) and av01 (type 1).
        // Read as a number, not a string: this runs on every message of the publication (first-media.js flow).
        if (size < 5) return false;
        const fourCC = payload.readUInt32BE(1);
        if (fourCC === HVC1 && (kind === 1 || kind === 3)) {
            return hasPictureNal(payload, kind === 1 ? 8 : 5, size, session.avcSequenceHeader, true);
        }
        return fourCC === AV01 && kind === 1 && size > 5;
    }
    // Legacy AVC/HEVC/AV1 packet types share the 5-byte FLV header; only type 1 carries coded media.
    if (kind === 7 || kind === 12) {
        return payload[1] === 1 && hasPictureNal(payload, 5, size, session.avcSequenceHeader, kind === 12);
    }
    if (kind === 13) return size > 5 && payload[1] === 1;
    return kind >= 1 && kind <= 6;
}

// NMS does not expose an inbound media event. Observe only this publisher's own dispatch, for the whole publication
// (first-media.js keeps when media last came: a connected OBS can stop sending);
// never replace the prototype or affect other publishers. Classify before NMS rewrites Enhanced RTMP
// headers in place, but report after normal processing so a rejected dispatch isn't evidence.
function watchRtmpMediaPayload(session, onPayload) {
    const dispatch = session.rtmpHandler;
    if (typeof dispatch !== 'function') return () => {};
    const own = Object.hasOwn(session, 'rtmpHandler');
    const { publishStreamId, publishStreamPath } = session;
    function observed() {
        const kind = mediaPacket(this, publishStreamId, publishStreamPath)
            ? (this.parserPacket.header.type === 9 ? 'video' : 'audio') : null;
        const result = dispatch.apply(this, arguments);
        if (kind) onPayload(kind);
        return result;
    }
    session.rtmpHandler = observed;
    return () => {
        if (session.rtmpHandler !== observed) return;
        if (own) session.rtmpHandler = dispatch;
        else delete session.rtmpHandler;
    };
}

module.exports = { watchRtmpMediaPayload };

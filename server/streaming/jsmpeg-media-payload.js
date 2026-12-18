'use strict';

// Live ships FFmpeg MPEG-TS with MPEG-1 video and/or MPEG-1 Layer II audio (routes.js, scripts/start-stream.sh).
// Observe only until the first coded picture slice or complete MP2 frame, not until the first POST bytes.
// Linear in input bytes until then; one 188-byte carry buffer and at most four small PES/codec states per request.
const PACKET_BYTES = 188;
const MAX_TRACKS = 4;
const MP2_BIT_RATES = [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 0];
const MP2_SAMPLE_RATES = [44100, 48000, 32000, 0];

function pictureProbe() {
    let word = 0xffffffff;
    let picture = false, header = 0, slice = 0, sliceBits = 0;
    return (buf, offset, end) => {
        for (let i = offset; i < end; i++) {
            const byte = buf[i];
            word = (word << 8) | byte;
            if ((word >>> 8) === 1) {
                if (byte === 0) { // MPEG picture_start_code; sequence/GOP headers are not pictures.
                    picture = false;
                    header = 2;
                    slice = 0;
                } else if (byte <= 0xaf && picture) {
                    slice = 3;
                    sliceBits = 0; // Require coded bits past the quantizer, not a bare slice header and zero fill.
                } else {
                    picture = false;
                    header = slice = 0;
                }
                continue;
            }
            if (header && --header === 0) {
                const type = (byte >> 3) & 7;
                picture = type >= 1 && type <= 3;
            }
            if (slice === 3) {
                slice = (byte >> 3) === 0 ? 0 : 2;
            } else if (slice) {
                if ((word & 0xffffff) !== 1) sliceBits |= byte;
                if (--slice === 0 && sliceBits) return true;
            }
        }
        return false;
    };
}

function audioProbe() {
    let word = 0, remaining = 0;
    return (buf, offset, end) => {
        for (let i = offset; i < end; i++) {
            if (remaining) {
                if (--remaining === 0) return true;
                continue;
            }
            word = (word << 8) | buf[i];
            if ((word >>> 21) !== 0x7ff || ((word >>> 17) & 15) !== 14) continue; // MPEG-1, Layer II.
            const rate = MP2_BIT_RATES[(word >>> 12) & 15];
            const sample = MP2_SAMPLE_RATES[(word >>> 10) & 3];
            if (rate && sample) remaining = Math.floor(144000 * rate / sample) + ((word >>> 9) & 1) - 4;
        }
        return false;
    };
}

function createJsmpegMediaProbe() {
    const carry = Buffer.allocUnsafe(PACKET_BYTES);
    let carried = 0;
    const tracks = new Map();
    let found = false;

    function packet(buf, start) {
        const end = start + PACKET_BYTES;
        const flags = buf[start + 1], info = buf[start + 3];
        const pid = ((flags & 31) << 8) | buf[start + 2];
        const mode = (info >> 4) & 3;
        // PAT/PMT/SDT and MPEG-TS null or adaptation-only packets cannot prove picture or sound.
        if (pid < 0x20 || pid === 0x1fff) return false;
        if ((flags & 0x80) || (info & 0xc0) || !mode) { tracks.delete(pid); return false; }
        let offset = start + 4;
        if (mode & 2) {
            const length = buf[offset++];
            if (length && (buf[offset] & 0x80)) tracks.delete(pid); // Explicit transport discontinuity.
            offset += length;
            if (offset >= end) return false;
        }
        if (!(mode & 1)) return false;

        let track = tracks.get(pid);
        const counter = info & 15;
        if (track && counter === track.counter) return false; // Repeated payload must not complete a split frame.
        if (track && counter !== ((track.counter + 1) & 15)) { tracks.delete(pid); track = null; }
        if (flags & 0x40) { // payload_unit_start_indicator: start a new PES, not a new video/audio decoder.
            if (!track) {
                if (tracks.size === MAX_TRACKS) tracks.delete(tracks.keys().next().value);
                track = { header: Buffer.allocUnsafe(9), type: 0, scan: null };
                tracks.set(pid, track);
            }
            track.read = 0;
            track.skip = 0;
            track.left = 0;
        }
        if (!track) return false;
        track.counter = counter;

        if (track.read < 9) {
            const take = Math.min(9 - track.read, end - offset);
            buf.copy(track.header, track.read, offset, offset + take);
            track.read += take;
            offset += take;
            if (track.read !== 9) return false;
            const h = track.header;
            const type = (h[3] & 0xf0) === 0xe0 ? 1 : (h[3] & 0xe0) === 0xc0 ? 2 : 0;
            const length = h.readUInt16BE(4);
            if (h[0] !== 0 || h[1] !== 0 || h[2] !== 1 || !type || (h[6] & 0xc0) !== 0x80
                || (length ? length < 3 + h[8] : type !== 1)) {
                tracks.delete(pid);
                return false;
            }
            if (track.type !== type) {
                track.type = type;
                track.scan = type === 1 ? pictureProbe() : audioProbe();
            }
            track.skip = h[8];
            track.left = length ? length - 3 - track.skip : Infinity;
        }

        const skip = Math.min(track.skip, end - offset);
        offset += skip;
        track.skip -= skip;
        const bytes = Math.min(track.left, end - offset);
        track.left -= bytes;
        return bytes > 0 && track.scan(buf, offset, offset + bytes);
    }

    return (chunk) => {
        if (found || !Buffer.isBuffer(chunk)) return found;
        for (let offset = 0; offset < chunk.length;) {
            if (!carried) {
                offset = chunk.indexOf(0x47, offset); // MPEG-TS sync byte (covers startup junk before a sender starts).
                if (offset < 0) break;
                if (chunk.length - offset >= PACKET_BYTES) {
                    if (packet(chunk, offset)) { found = true; break; }
                    offset += PACKET_BYTES;
                    continue;
                }
            }
            const bytes = Math.min(PACKET_BYTES - carried, chunk.length - offset);
            chunk.copy(carry, carried, offset, offset + bytes);
            carried += bytes;
            offset += bytes;
            if (carried === PACKET_BYTES) {
                carried = 0;
                if (packet(carry, 0)) { found = true; break; }
            }
        }
        return found;
    };
}

module.exports = { createJsmpegMediaProbe };

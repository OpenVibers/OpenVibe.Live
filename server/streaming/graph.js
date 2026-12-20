'use strict';
/**
 * The codec graph (plan-streaming-core-1218.md, module 4): a part's tracks and the outputs it must feed, and the
 * cheapest path for each one. Pass through when the codec fits, remux when only the container differs, transcode
 * only when nothing else works - and only where this server may transcode at all. Nothing here asks "is it RTMP?":
 * a part is one continuous run of ingest of any kind (the continuity plan), so the question is what codecs the part
 * carries and what an output needs.
 *
 *   plan(part, outputs, { transcode }) -> [{ tech, path, reason, missing, from, to }]
 *
 * `path` is one of the three the streaming contract knows: 'passthrough', 'remux', 'transcode'. An output that
 * cannot be served is refused (path: null) with its reason: it is never dropped quietly.
 */

const PATHS = ['passthrough', 'remux', 'transcode'];
const MAX_OUTPUTS = 64;

// The codecs that are a picture and the codecs that are a sound, so a flat list of codecs can be checked against
// the right track of the part.
const VIDEO = new Set(['h264', 'vp8', 'vp9', 'av1', 'mpeg1', 'mpeg2', 'hevc']);
const AUDIO = new Set(['opus', 'aac', 'mp2', 'mp3', 'pcmu', 'pcma']);

// The containers that can be repacked without touching the codecs. RTP is in its own line: the SFU repackets it.
const REPACK = {
    rtp: ['rtp'],
    mpegts: ['mpegts', 'fmp4', 'mp4', 'flv'],
    fmp4: ['fmp4', 'mp4', 'mpegts'],
    mp4: ['mp4', 'fmp4', 'mpegts'],
    flv: ['flv', 'mpegts'],
};

const codec = (v) => String(v || '').trim().toLowerCase();

/** The codecs the part carries, by kind. */
function carried(part) {
    const video = new Set();
    const audio = new Set();
    for (const track of Array.isArray(part?.tracks) ? part.tracks : []) {
        const c = codec(track?.codec);
        if (!c) continue;
        if (VIDEO.has(c)) video.add(c);
        else if (AUDIO.has(c)) audio.add(c);
    }
    return { video, audio };
}

/** The codecs an output wants that the part does not carry. */
function missing(part, output) {
    const have = carried(part);
    const wanted = Array.isArray(output?.codecs) ? output.codecs.map(codec).filter(Boolean) : [];
    const out = [];
    for (const c of wanted) {
        if (VIDEO.has(c) && have.video.has(c)) continue;
        if (AUDIO.has(c) && have.audio.has(c)) continue;
        out.push(c);
    }
    return { wanted, missing: out };
}

/** A transcode needs the server to allow it and to be allowed to make these codecs. */
function mayTranscode(transcode, needed) {
    if (!transcode || transcode.allowed !== true) return false;
    const targets = Array.isArray(transcode.targets) ? transcode.targets.map(codec).filter(Boolean) : [];
    if (!targets.length) return true;
    return needed.every((c) => targets.includes(c));
}

/**
 * The path for one output: what it costs to feed it from this part.
 *   part:    { kind?, container?, tracks: [{ type, codec }] }
 *   output:  { tech, container?, codecs: [...] }
 */
function pathFor(part, output, { transcode } = {}) {
    const tech = String(output?.tech || '').trim();
    const { wanted, missing: gone } = missing(part, output);
    const from = codec(part?.container);
    const to = codec(output?.container);
    const base = { tech, from: from || null, to: to || null, missing: gone, wanted };
    if (!tech) return { ...base, path: null, reason: 'the output names no tech' };
    if (!wanted.length) return { ...base, path: null, reason: 'the output asks for no codec' };
    if (!carried(part).video.size && !carried(part).audio.size) {
        return { ...base, path: null, reason: 'the part carries no codec' };
    }
    if (gone.length) {
        if (!mayTranscode(transcode, gone)) return { ...base, path: null, reason: 'this server may not transcode to ' + gone.join(', ') };
        return { ...base, path: 'transcode', reason: 'the codec does not fit: ' + gone.join(', ') };
    }
    if (!to || !from || to === from) return { ...base, path: 'passthrough', reason: 'the codec fits' };
    if ((REPACK[from] || []).includes(to)) return { ...base, path: 'remux', reason: 'only the container differs' };
    if (!mayTranscode(transcode, [to])) return { ...base, path: null, reason: 'the container cannot be repacked and this server may not transcode' };
    return { ...base, path: 'transcode', reason: 'the container cannot be repacked' };
}

/**
 * The whole graph: every output this part must feed, with the path for each. The outputs keep their order, and a
 * refused one keeps its place so the caller can say which viewer will not get a picture.
 */
function plan(part, outputs, { transcode } = {}) {
    const list = Array.isArray(outputs) ? outputs.slice(0, MAX_OUTPUTS) : [];
    return list.map((output) => pathFor(part, output, { transcode }));
}

module.exports = { plan, pathFor, PATHS, REPACK, VIDEO, AUDIO };

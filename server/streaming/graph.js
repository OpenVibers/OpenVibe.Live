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
// The refusals for the outputs beyond the cap are bounded too: a list of a million outputs must not become a
// million objects. The first few are named, and the rest are counted in one summary.
const MAX_REFUSALS = 8;

// The codecs that are a picture and the codecs that are a sound, so a flat list of codecs can be checked against
// the right track of the part.
const VIDEO = new Set(['h264', 'vp8', 'vp9', 'av1', 'mpeg1', 'mpeg2', 'hevc']);
const AUDIO = new Set(['opus', 'aac', 'mp2', 'mp3', 'pcmu', 'pcma', 'pcm']);

// H.265 is H.265 under two spellings, and PCM is the family of the two laws of it.
const FAMILY = { h265: 'hevc', pcmu: 'pcm', pcma: 'pcm' };

// The containers that can be repacked without touching the codecs. RTP is in its own line: the SFU repackets it.
const REPACK = {
    rtp: ['rtp'],
    mpegts: ['mpegts', 'fmp4', 'mp4', 'flv'],
    fmp4: ['fmp4', 'mp4', 'mpegts'],
    mp4: ['mp4', 'fmp4', 'mpegts'],
    flv: ['flv', 'fmp4', 'mp4', 'mpegts'],
};

// What each container carries, so a repack that would have to change the codec is not a repack: an FLV carries
// H.264 and AAC, and MPEG-2/MP2 in a TS cannot be carried in one, while an FLV with H.264/AAC can be carried in
// an fMP4 or a TS.
const CARRIES = {
    rtp: null,
    flv: new Set(['h264', 'aac']),
    mpegts: new Set(['h264', 'hevc', 'mpeg1', 'mpeg2', 'aac', 'mp2', 'mp3']),
    fmp4: new Set(['h264', 'hevc', 'av1', 'vp9', 'aac', 'opus', 'mp3']),
    mp4: new Set(['h264', 'hevc', 'av1', 'vp9', 'aac', 'opus', 'mp3']),
};

// The containers the planner knows: an output that names another one is refused, never passed through.
const CONTAINERS = new Set(Object.keys(REPACK));

/** A codec as the family it belongs to: h265 is hevc, pcmu and pcma are pcm. */
const codec = (v) => {
    const c = String(v || '').trim().toLowerCase();
    return FAMILY[c] || c;
};

/** The kind a codec belongs to: a picture, a sound, or neither. */
const kindOf = (c) => (VIDEO.has(c) ? 'video' : AUDIO.has(c) ? 'audio' : null);

/** The codecs the part carries, by kind. */
function carried(part) {
    const video = new Set();
    const audio = new Set();
    for (const track of Array.isArray(part?.tracks) ? part.tracks : []) {
        const c = codec(track?.codec);
        const kind = kindOf(c);
        if (!kind) continue;
        // A track that says one kind and carries another is not a track of that kind.
        const type = String(track?.type || '').trim().toLowerCase();
        if (type && type !== kind) continue;
        (kind === 'video' ? video : audio).add(c);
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

/** Whether the target container can carry every codec the output wants. */
function canCarry(to, codecs) {
    const carried = CARRIES[to];
    if (!carried) return false;
    return codecs.every((c) => carried.has(c));
}

/** A transcode needs the server to allow it and to be allowed to make these codecs. */
function mayTranscode(transcode, needed) {
    if (!transcode || transcode.allowed !== true) return false;
    const targets = Array.isArray(transcode.targets) ? transcode.targets.map(codec).filter(Boolean) : [];
    if (!targets.length) return true;
    return needed.every((c) => targets.includes(c));
}

/**
 * The container this server may make. The codec allowlist says nothing about containers, so a container is checked
 * on its own: a server that names the containers it can make may not make any other one.
 */
function mayMakeContainer(transcode, to) {
    if (!transcode || transcode.allowed !== true) return false;
    const containers = Array.isArray(transcode.containers) ? transcode.containers.map(codec).filter(Boolean) : [];
    if (containers.length && !containers.includes(to)) return false;
    return true;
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
    const have = carried(part);
    if (!have.video.size && !have.audio.size) {
        return { ...base, path: null, reason: 'the part carries no codec' };
    }
    // The container the output names has to be one the planner knows: an unknown container is not a passthrough.
    if (to && !CONTAINERS.has(to)) return { ...base, path: null, reason: 'the output names an unknown container: ' + to };
    if (gone.length) {
        // A codec can only be made from a track of its kind: a part with no picture cannot give a picture.
        for (const c of gone) {
            const kind = kindOf(c);
            if (!kind) return { ...base, path: null, reason: 'this server cannot make ' + c };
            if (kind === 'video' ? !have.video.size : !have.audio.size) {
                return { ...base, path: null, reason: 'the part carries no ' + kind + ' track, so ' + c + ' cannot be made' };
            }
        }
        if (!mayTranscode(transcode, gone)) return { ...base, path: null, reason: 'this server may not transcode to ' + gone.join(', ') };
        // The container the output names has to be one this server may make, the same as on the container-only path:
        // a codec that may be made is not a promise to make it in a container this server may not make.
        if (to && !mayMakeContainer(transcode, to)) return { ...base, path: null, reason: 'this server may not make the ' + to + ' container' };
        return { ...base, path: 'transcode', reason: 'the codec does not fit: ' + gone.join(', ') };
    }
    if (!to || !from || to === from) return { ...base, path: 'passthrough', reason: 'the codec fits' };
    if ((REPACK[from] || []).includes(to) && canCarry(to, wanted)) return { ...base, path: 'remux', reason: 'only the container differs' };
    if (!mayMakeContainer(transcode, to)) return { ...base, path: null, reason: 'the container cannot be repacked and this server may not make it' };
    return { ...base, path: 'transcode', reason: 'the container cannot be repacked' };
}

/**
 * The whole graph: every output this part must feed, with the path for each. The outputs keep their order, and a
 * refused one keeps its place so the caller can say which viewer will not get a picture.
 */
function plan(part, outputs, { transcode } = {}) {
    const list = Array.isArray(outputs) ? outputs : [];
    const out = list.slice(0, MAX_OUTPUTS).map((output) => pathFor(part, output, { transcode }));
    // An output beyond the cap is refused, never dropped: the caller has to know which viewer gets no picture.
    // The refusals are bounded as well, and the ones that are not named are counted, so the plan does not grow with
    // the list it was given.
    const beyond = Math.max(0, list.length - MAX_OUTPUTS);
    const named = Math.min(beyond, MAX_REFUSALS);
    for (let i = 0; i < named; i++) {
        const output = list[MAX_OUTPUTS + i];
        out.push({
            tech: String(output?.tech || '').trim() || null,
            from: null, to: null, missing: [], wanted: [],
            path: null, reason: 'the graph plans at most ' + MAX_OUTPUTS + ' outputs',
        });
    }
    if (beyond > named) {
        out.push({
            tech: null, from: null, to: null, missing: [], wanted: [],
            path: null, reason: 'the graph plans at most ' + MAX_OUTPUTS + ' outputs; ' + (beyond - named) + ' more were not planned',
        });
    }
    return out;
}

module.exports = { plan, pathFor, PATHS, REPACK, VIDEO, AUDIO };

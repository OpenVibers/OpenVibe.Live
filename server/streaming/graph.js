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
// The lists inside one output and inside one part are bounded too: an output that names a million codecs, or a part
// that names a million tracks, must not cost a million steps for every output of the plan.
const MAX_CODECS = 16;
const MAX_TRACKS = 64;

// The codecs that are a picture and the codecs that are a sound, so a flat list of codecs can be checked against
// the right track of the part.
const VIDEO = new Set(['h264', 'vp8', 'vp9', 'av1', 'mpeg1', 'mpeg2', 'hevc']);
const AUDIO = new Set(['opus', 'aac', 'mp2', 'mp3', 'pcmu', 'pcma', 'pcm']);

// H.265 is H.265 under two spellings. PCM is not one codec but a family with two laws, and the law is what
// travels on the wire: u-law is not A-law, so the two are never the same codec.
const FAMILY = { h265: 'hevc' };
const PCM = new Set(['pcm', 'pcmu', 'pcma']);
const LAW = { pcmu: 'pcmu', pcma: 'pcma' };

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
    mpegts: new Set(['h264', 'hevc', 'mpeg1', 'mpeg2', 'aac', 'mp2', 'mp3', 'pcm']),
    fmp4: new Set(['h264', 'hevc', 'av1', 'vp9', 'aac', 'opus', 'mp3', 'pcm']),
    mp4: new Set(['h264', 'hevc', 'av1', 'vp9', 'aac', 'opus', 'mp3', 'pcm']),
};

// The containers the planner knows: an output that names another one is refused, never passed through.
const CONTAINERS = new Set(Object.keys(REPACK));

/** A codec as it is named: h265 is hevc under its other spelling, and the laws of PCM stay apart. */
const codec = (v) => {
    const c = String(v || '').trim().toLowerCase();
    return FAMILY[c] || c;
};

/** The family a codec belongs to: h265 is hevc, and the three spellings of PCM are one family. */
const family = (c) => {
    const s = String(c || '').trim().toLowerCase();
    return PCM.has(s) ? 'pcm' : FAMILY[s] || s;
};

/** The law of a PCM codec: the wire format it travels in, or null when it is not PCM at all. */
const law = (c) => LAW[String(c || '').trim().toLowerCase()] || null;

/**
 * Whether two codecs are the same on the wire. The plain 'pcm' of an output names no law, so it takes the law the
 * part has; a part that names the plain 'pcm' does not, because its law is not known and a named law has to be
 * made. u-law and A-law are two wire formats and never the same.
 */
function sameWire(carried, wanted) {
    const x = family(carried), y = family(wanted);
    if (x !== y) return false;
    if (x !== 'pcm') return true;
    if (!law(wanted)) return true;
    return law(carried) === law(wanted);
}

/** The kind a codec belongs to: a picture, a sound, or neither. */
const kindOf = (c) => (VIDEO.has(family(c)) ? 'video' : AUDIO.has(family(c)) ? 'audio' : null);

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

/** The codecs an output wants that the part does not carry, and the list of what it wants. */
function missing(have, output) {
    const wanted = Array.isArray(output?.codecs) ? output.codecs.map(codec).filter(Boolean) : [];
    const out = [];
    for (const c of wanted) {
        const kind = kindOf(c);
        // A codec nobody knows is missing: the server cannot make it either.
        if (!kind) { out.push(c); continue; }
        const set = kind === 'video' ? have.video : have.audio;
        let fits = false;
        for (const h of set) if (sameWire(h, c)) { fits = true; break; }
        if (!fits) out.push(c);
    }
    return { wanted, missing: out };
}

/**
 * The codecs the target container cannot carry. RTP carries whatever it is given - the SFU repackets it - and a
 * container nobody names carries nothing to check. The PCM family is one entry: a container that carries PCM
 * carries it in whichever law the part has.
 */
function cannotCarry(to, codecs) {
    if (!to || to === 'rtp') return [];
    const carried = CARRIES[to];
    if (!carried) return codecs.slice();
    return codecs.filter((c) => !carried.has(family(c)));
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
    const from = codec(part?.container);
    const to = codec(output?.container);
    const base = { tech, from: from || null, to: to || null, missing: [], wanted: [] };
    const refuse = (reason) => ({ ...base, path: null, reason });
    // The lists are bounded before they are walked: an output that names a million codecs, or a part that names a
    // million tracks, must not cost a million steps for every output of the plan.
    const tracks = Array.isArray(part?.tracks) ? part.tracks : [];
    if (tracks.length > MAX_TRACKS) return refuse('the part names more than ' + MAX_TRACKS + ' tracks');
    const codes = Array.isArray(output?.codecs) ? output.codecs : [];
    if (codes.length > MAX_CODECS) return refuse('the output names more than ' + MAX_CODECS + ' codecs');
    if (!tech) return refuse('the output names no tech');

    const have = carried(part);
    const { wanted, missing: gone } = missing(have, output);
    const entry = { ...base, wanted, missing: gone };
    if (!wanted.length) return { ...entry, path: null, reason: 'the output asks for no codec' };
    if (!have.video.size && !have.audio.size) return { ...entry, path: null, reason: 'the part carries no codec' };
    // The container the output names has to be one the planner knows: an unknown container is not a passthrough.
    if (to && !CONTAINERS.has(to)) return { ...entry, path: null, reason: 'the output names an unknown container: ' + to };

    if (gone.length) {
        // A codec can only be made from a track of its kind: a part with no picture cannot give a picture.
        for (const c of gone) {
            const kind = kindOf(c);
            if (!kind) return { ...entry, path: null, reason: 'this server cannot make ' + c };
            if (kind === 'video' ? !have.video.size : !have.audio.size) {
                return { ...entry, path: null, reason: 'the part carries no ' + kind + ' track, so ' + c + ' cannot be made' };
            }
        }
        if (!mayTranscode(transcode, gone)) return { ...entry, path: null, reason: 'this server may not transcode to ' + gone.join(', ') };
        // The container the output names has to be one this server may make, the same as on the container-only path:
        // a codec that may be made is not a promise to make it in a container this server may not make.
        if (to && !mayMakeContainer(transcode, to)) return { ...entry, path: null, reason: 'this server may not make the ' + to + ' container' };
        // The codecs that travel are the ones the output asked for, so the container has to hold them.
        const unfit = cannotCarry(to, wanted);
        if (unfit.length) return { ...entry, path: null, reason: 'the ' + to + ' container cannot carry ' + unfit.join(', ') };
        return { ...entry, path: 'transcode', reason: 'the codec does not fit: ' + gone.join(', ') };
    }

    // Nothing is missing: the codecs travel as they are, so the container has to hold them.
    if (!to || !from || to === from) {
        const unfit = cannotCarry(to, wanted);
        if (unfit.length) return { ...entry, path: null, reason: 'the ' + to + ' container cannot carry ' + unfit.join(', ') };
        return { ...entry, path: 'passthrough', reason: 'the codec fits' };
    }
    if ((REPACK[from] || []).includes(to) && !cannotCarry(to, wanted).length) {
        return { ...entry, path: 'remux', reason: 'only the container differs' };
    }
    // The container cannot be repacked, so the server encodes into it. The codecs that travel are still the ones
    // the output asked for: a container that cannot hold them is no path either.
    const unfit = cannotCarry(to, wanted);
    if (unfit.length) return { ...entry, path: null, reason: 'the ' + to + ' container cannot carry ' + unfit.join(', ') };
    if (!mayMakeContainer(transcode, to)) return { ...entry, path: null, reason: 'the container cannot be repacked and this server may not make it' };
    return { ...entry, path: 'transcode', reason: 'the container cannot be repacked' };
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

'use strict';
/**
 * Dead air: a browser or WHIP stream whose page still heartbeats while its producers receive nothing. Stream 2718
 * (2026-10-23) stayed live 7.5 hours after its camera and microphone stopped: a channel marked live with nothing to
 * watch, a recording of silence, and every deploy waiting for idle. The heartbeat sweep (server/index.js) reads the
 * bytes its SFU room's producers have received once a minute; a count that has not changed for `limitMs` ends the
 * stream like a stale one. A new producer starts from 0, so any change counts as media.
 *
 *   const dead = createDeadAir({ limitMs });
 *   dead.observe(streamId, mark)    → true once the mark has not changed for limitMs (then forgets the stream)
 *   dead.keep(liveIds)              forget the streams that are no longer live
 *
 * OBS (RTMP) and JSMPEG too (12-31: an OBS connection stayed open 15 to 35 minutes sending nothing, the picture frozen):
 * their mark is the publisher's count of media messages (first-media.js flow) or when the JSMPEG relay last got bytes.
 * Only a connected publisher is measured: one that is gone is the resume grace's, and the stream OpenRestream may be
 * holding for it (LIVE_OPENRE_HOLD) is never ended from here. A silent OBS has its connection closed, so it shows it.
 */
function createDeadAir({ limitMs = 30 * 60 * 1000, now = Date.now } = {}) {
    const seen = new Map();   // streamId → { bytes, at }: when the count last changed
    return {
        limitMs,
        observe(id, bytes) {
            const s = seen.get(id);
            if (!s || s.bytes !== bytes) { seen.set(id, { bytes, at: now() }); return false; }
            if (now() - s.at < limitMs) return false;
            seen.delete(id);
            return true;
        },
        keep(ids) { for (const id of seen.keys()) if (!ids.has(id)) seen.delete(id); },
    };
}

/** An RTMP publication's mark: which publication, and how many media messages it has sent. */
function rtmpMark(info) {
    return info && info.mediaFlow ? `${info.publicationId || info.sessionId}:${info.mediaFlow.count}` : null;
}

/**
 * What a stream has received so far, as one value that changes whenever media comes; null: nothing to measure here
 * (no connected RTMP publisher, no JSMPEG channel). An RTMP publisher's count starts again at each publication, so its
 * mark names the publication too: OBS back on the same stream with as many messages as before is new media, not silence.
 */
async function mediaMark(stream, { sfu, rtmp, jsmpeg, streamKeyOf }) {
    if (stream.protocol === 'rtmp') {
        const found = rtmp.publisherOf(stream.id);
        return found ? rtmpMark(found.info) : null;
    }
    if (stream.protocol === 'jsmpeg') {
        const ch = jsmpeg.channels.get(await streamKeyOf(stream));
        return ch ? Math.max(ch.lastData.video, ch.lastData.audio) : null;
    }
    return sfu.producerBytes(`stream-${stream.id}`);
}

/**
 * One pass of the heartbeat loop over the live streams it measures: a stream OpenRestream holds is left to it (`held`);
 * one with dead air is ended (`end`), then its RTMP connection closed. → the ids ended
 */
async function sweep(streams, { deadAir, held, end, ...sources }) {
    deadAir.keep(new Set(streams.map((x) => x.id)));
    const ended = [];
    for (const stream of streams) {
        if (await held(stream)) continue;
        const mark = await mediaMark(stream, sources);
        if (mark == null || !deadAir.observe(stream.id, mark)) continue;
        // RTMP: the measured publication is marked ending before the end is awaited, so an OBS that reconnects meanwhile
        // (its old connection kept or dropped) is refused and opens no grace, never put on the stream being ended; after
        // the end only that publication's connection is closed, and OBS back then gets a new stream.
        let ending = null;
        if (stream.protocol === 'rtmp') {
            ending = sources.rtmp.beginEnding(stream.id, (info) => rtmpMark(info) === mark);
            if (!ending) continue;   // not the publication that was measured: the grace or the new one decides
        }
        try { await end(stream); } finally { if (ending) ending.close(); }
        ended.push(stream.id);
    }
    return ended;
}

module.exports = { createDeadAir, mediaMark, sweep };

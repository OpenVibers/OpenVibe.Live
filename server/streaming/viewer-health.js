'use strict';
/**
 * Viewer freezes (plan L23, 2026-10-31).
 *
 * A viewer's picture can stop moving while everything else looks fine: the signaling socket is
 * open, the SFU transport says "connected", the audio keeps playing. The owner saw it on stream
 * 2833 (2026-10-31 04:05 UTC): the picture played for a few seconds and then froze, and a reload
 * played fine. Without a number, "it froze" is a story; with one, it is a bug we can find.
 *
 * The player's own decoder reports every 5 s (public/js/ov-viewer-health.js): how many frames it
 * decoded, how many it dropped, how many packets were lost, the jitter, the jitter buffer delay,
 * the codec and the decoder. This module reads those samples and decides what a freeze is:
 *
 *   • no new decoded frame for FREEZE_MS (2 s) while packets keep arriving — the picture is stuck
 *     but the media is flowing, so the fault is in the decode or the display, not in the network;
 *   • the player's own freezeCount went up — the player saw it too.
 *
 * A freeze is logged once (one line: the stream, the peer, the codec, the browser) and counted, per stream and
 * per codec, so /metrics can show it as live_viewer_freezes_total{codec,hold} (hold says whether the
 * source was paused, black, gone or sending nothing at the time).
 *
 * A transport that has not shown a frame yet is starting, not frozen: the player gives its first frame five seconds from
 * its first video packet and says so in its samples (`starting`), and the server's own rule does not count it meanwhile.
 */
const { browserOf } = require('../web/rum');

const FREEZE_MS = 2000;

/** The per-stream rolling count and the last freezes (a ring, so a long night cannot grow). */
const streams = new Map();
const RING = 20;

let counter = null;   // the Prometheus counter, once the registry exists

/** Attach the metric to the metrics registry (server/web/observability.js calls this). */
function attachCounter(registry) {
    if (counter) return counter;
    if (!registry || typeof registry.counter !== 'function') return null;
    counter = registry.counter({
        name: 'live_viewer_freezes_total',
        help: 'Viewer freezes on live streams (a picture that stopped moving while packets kept arriving)',
        // hold separates a freeze the viewer can do something about ('') from one whose source was paused, black, gone or
        // sending nothing at the time.
        labelNames: ['codec', 'hold'],
    });
    return counter;
}

/** The counter itself (null before the registry is attached). */
function freezeCounter() { return counter; }

const num = (v) => (typeof v === 'number' && isFinite(v) ? v : null);
const str = (v, max = 64) => (typeof v === 'string' ? v.slice(0, max) : '');

/**
 * How long, on average, a frame sat in the viewer's jitter buffer since the receiver was created, in ms.
 * `jitterBufferDelay` is the SUM over every frame (seconds) and `jitterBufferEmittedCount` the number of frames, so the
 * sum on its own says nothing: 24 s over 668 frames is 37 ms a frame, not 24 s late (the 48 h to 2026-12-17 logged the
 * sum as if it were the delay). It is an average over the whole session, so it is not how far behind live the viewer
 * is now: that is the `delayMs` the player measures (the frames since its previous sample). Null when the browser
 * does not report the counts.
 */
function bufferMs(sample) {
    const s = sample && typeof sample === 'object' ? sample : {};
    const delay = num(s.jitterBufferDelay);
    const count = num(s.jitterBufferEmittedCount);
    if (delay === null || count === null || !(count > 0)) return null;
    return Math.round((delay / count) * 1000);
}

/**
 * The browser a viewer's socket comes from, for the freeze line: a family and its major version (`chrome/131`,
 * `safari-ios/26`), or `none` for a socket that sends no User-Agent (an automated one). The whole User-Agent is not
 * logged: it carries the device model and the OS build. The family is the site's own (server/web/rum.js), so a freeze
 * and a script error are read the same way.
 *
 * The line needs it because the players' samples carry no decoder: every freeze line since 12-17 reads decoder=unknown,
 * and which browser froze is what is left to tell one decoder from another.
 */
function socketBrowser(ua) {
    const u = typeof ua === 'string' ? ua.trim() : '';
    if (!u) return 'none';
    return browserOf(u).replace(/\s+/g, '/');
}

/** A telemetry sample, cleaned up: the browser is not a trusted source of numbers. */
function normalize(sample) {
    const s = sample && typeof sample === 'object' ? sample : {};
    return {
        framesDecoded: num(s.framesDecoded),
        framesDropped: num(s.framesDropped),
        framesReceived: num(s.framesReceived),
        framesDiscarded: num(s.framesDiscarded),
        keyFramesDecoded: num(s.keyFramesDecoded),
        packetsReceived: num(s.packetsReceived),
        packetsLost: num(s.packetsLost),
        jitter: num(s.jitter),
        jitterBufferDelay: num(s.jitterBufferDelay),
        jitterBufferEmittedCount: num(s.jitterBufferEmittedCount),
        // How far behind live the player measured at this sample, in ms (null when it could not).
        delayMs: num(s.delayMs),
        frameWidth: num(s.frameWidth),
        frameHeight: num(s.frameHeight),
        rttMs: num(s.rttMs),
        path: str(s.path, 24),
        freezeCount: num(s.freezeCount),
        freezeMs: num(s.freezeMs),
        codec: str(s.codec, 32),
        decoder: str(s.decoder, 48),
        // Why the player's ladder was waiting instead of recovering: 'source-paused', 'source-black', 'source-gone',
        // 'source-silent', or '' for a freeze the viewer itself can do something about.
        hold: str(s.hold, 32),
        // The player's last freeze began before its transport showed a frame (a start-up that never got a first frame).
        fresh: s.fresh === true,
        // The player's transport has not shown a frame yet and is inside its first-frame grace.
        starting: s.starting === true,
        // 'device': the pictures arrived but the viewer's device did not draw them (more than a third dropped or not
        // decoded over ten seconds, nothing lost), so the player asked for no keyframe and no transport.
        cause: s.cause === 'device' ? 'device' : '',
    };
}

/**
 * Reads one viewer's samples and says when the picture froze.
 *
 *   tracker.observe(sample)  → { freeze, first, reason, detail, codec }
 */
class ViewerTracker {
    constructor() {
        this.last = null;             // the previous sample
        this.lastFrameAt = 0;         // when a new decoded frame was last seen
        this.inFreeze = false;        // the freeze is already logged
        this.clientFreezeCount = 0;   // the player's own count, to spot a rise
    }

    /**
     * One sample. Returns what the caller should log (nothing when the picture is moving).
     * @param {object} sample the telemetry payload (already normalized or not)
     * @param {number} now
     */
    observe(sample, now = Date.now()) {
        const s = normalize(sample);
        const out = { freeze: false, first: false, reason: '', detail: '', codec: s.codec, decoder: s.decoder, hold: s.hold, cause: s.cause, fresh: false, bufferMs: bufferMs(s), delayMs: s.delayMs };
        const prev = this.last;
        this.last = { ...s, at: now };
        // What tells a decoder waiting for a keyframe (no keyframe decoded) from one that cannot keep up (keyframes
        // decoded, frames still not arriving), and how the viewer's media reaches the server (udp/host, tcp/relay …).
        const more = `delayMs=${s.delayMs ?? '?'} bufferMs=${out.bufferMs ?? '?'} keyFramesDecoded=${s.keyFramesDecoded ?? '?'} framesReceived=${s.framesReceived ?? '?'} framesDiscarded=${s.framesDiscarded ?? '?'} path=${s.path || '?'} rttMs=${s.rttMs ?? '?'}`;

        // The player saw a freeze: that is the strongest signal, and it counts each freeze once.
        const cf = s.freezeCount;
        if (cf !== null && cf > this.clientFreezeCount) {
            this.clientFreezeCount = cf;
            out.freeze = true;
            out.first = true;
            // This marker describes the client's most recent freeze, not a newly inferred stall.
            out.fresh = s.fresh;
            // A freeze that began before the transport showed a frame is a start-up that never got its first frame, not
            // a picture that stopped (12-17: six of the week's freezes began within 15 s of a fresh transport).
            out.reason = s.fresh ? 'the player saw the picture freeze before this transport showed a frame' : 'the player saw the picture freeze';
            out.detail = `freezeCount=${cf} freezeMs=${s.freezeMs ?? '?'} fresh=${s.fresh ? 1 : 0} framesDecoded=${s.framesDecoded ?? '?'} framesDropped=${s.framesDropped ?? '?'} packetsLost=${s.packetsLost ?? '?'} jitter=${s.jitter ?? '?'} jitterBufferDelay=${s.jitterBufferDelay ?? '?'} ${more}`;
            this.inFreeze = true;
            return out;
        }
        if (cf !== null) this.clientFreezeCount = cf;

        if (!prev) { this.lastFrameAt = now; return out; }

        const fd = s.framesDecoded, pfd = prev.framesDecoded;
        const pk = s.packetsReceived, ppk = prev.packetsReceived;
        if (fd !== null && pfd !== null && fd > pfd) {
            this.lastFrameAt = now;
            this.inFreeze = false;
            return out;
        }
        // No new frame — but are packets still arriving? If they are, the media flows and the
        // picture is stuck in the decoder (a lost keyframe, a decode hiccup). If they are not,
        // the network is the problem and the player recovers on its own.
        // A transport that has not shown a frame yet is starting, not frozen: the player gives its first frame five
        // seconds from its first video packet and says so. This rule must not count what the player is waiting out — its
        // silence is measured from the previous sample, which on the first packet-bearing sample is already the whole
        // telemetry interval (12-17: a start-up that took longer than 2 s was logged and counted as a freeze).
        if (!s.starting && pk !== null && ppk !== null && pk > ppk) {
            const silent = now - (this.lastFrameAt || prev.at);
            if (silent >= FREEZE_MS) {
                out.freeze = true;
                out.reason = `no new frame for ${Math.round(silent / 1000)}s while packets keep arriving`;
                out.detail = `framesDecoded=${fd ?? '?'} packetsReceived=${pk} packetsLost=${s.packetsLost ?? '?'} jitter=${s.jitter ?? '?'} jitterBufferDelay=${s.jitterBufferDelay ?? '?'} ${more}`;
                if (!this.inFreeze) { out.first = true; this.inFreeze = true; }
            }
        }
        return out;
    }
}

/**
 * Count a freeze for a stream (and for the metric). A freeze of a device that could not draw what arrived
 * (cause 'device') is not ours: it is kept apart (byHold.device, the metric's hold="device") and not in the total.
 */
function noteFreeze({ streamId, peerId, codec, reason, detail, decoder, hold, cause = '', fresh = false }) {
    const key = String(streamId || 'unknown');
    const c = String(codec || 'unknown').slice(0, 32) || 'unknown';
    const h = cause === 'device' ? 'device' : String(hold || '').slice(0, 32);
    let s = streams.get(key);
    if (!s) { s = { total: 0, byCodec: {}, byHold: {}, recent: [] }; streams.set(key, s); }
    if (h !== 'device') s.total++;
    s.byCodec[c] = (s.byCodec[c] || 0) + 1;
    s.byHold[h || 'none'] = (s.byHold[h || 'none'] || 0) + 1;
    s.recent.push({ at: Date.now(), peerId: String(peerId || ''), codec: c, decoder: String(decoder || ''), hold: h, fresh: !!fresh, reason: String(reason || ''), detail: String(detail || '') });
    if (s.recent.length > RING) s.recent.splice(0, s.recent.length - RING);
    if (counter) counter.inc({ codec: c, hold: h || 'none' });
    return s.total;
}

/** The freezes of one stream (the rolling count). */
function streamFreezes(streamId) {
    const s = streams.get(String(streamId));
    return s ? s.total : 0;
}

/** Every stream's count, for a status endpoint or a test. */
function allStreamFreezes() {
    const out = {};
    for (const [k, v] of streams) out[k] = v.total;
    return out;
}

/** Forget everything (a test, and a fresh process). */
function reset() {
    streams.clear();
}

module.exports = {
    FREEZE_MS,
    ViewerTracker,
    attachCounter,
    freezeCounter,
    normalize,
    bufferMs,
    socketBrowser,
    noteFreeze,
    streamFreezes,
    allStreamFreezes,
    reset,
};

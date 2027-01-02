/**
 * OpenVibe.Live — Restream Manager
 * 
 * Manages FFmpeg processes that forward live streams to external RTMP destinations
 * (YouTube, Twitch, Kick, custom RTMP). Supports RTMP, JSMPEG, and WebRTC input sources.
 * 
 * Input sources:
 *   - RTMP: Reads via HTTP-FLV from node-media-server (codec copy, zero CPU overhead)
 *   - JSMPEG: Taps relay data, pipes combined MPEG-TS → FFmpeg (re-encodes MPEG1 → H.264)
 *   - WebRTC: Consumes via Mediasoup PlainRtpTransport → FFmpeg (re-encodes VP8/Opus → H.264/AAC)
 * 
 * Architecture:
 *   Stream → Restream Manager → FFmpeg child process → External RTMP endpoint
 *   
 *   For RTMP input:   ffmpeg -i http://localhost:9935/live/{key}.flv -c copy -f flv rtmp://dest
 *   For JSMPEG input:  ffmpeg -f mpegts -i pipe:0 -c:v libx264 -preset ultrafast ... -f flv rtmp://dest
 *   For WebRTC input:  ffmpeg -protocol_whitelist file,rtp,udp -i /tmp/openvibe-restream-{key}-{run}.sdp ... -f flv rtmp://dest
 */
const { spawn } = require('child_process');
const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const os = require('os');
const config = require('../config');
const restreamIssues = require('./restream-issues');
const { timestamp, viewerCount, isCurrent, latestMeasurement } = require('./viewer-measurement');
const { RemoteProcess, opensslFfmpegPath } = require('../media-plane/client');

const VIEWER_CACHE_MS = 180000;
const YOUTUBE_POLL_MS = 300000;
const YOUTUBE_SEARCH_MIN_MS = 600000;
const YOUTUBE_SEARCH_MAX_MS = 3600000;

const RESTART_BASE_DELAY = 5000;
const RESTART_MAX_DELAY = 120000;          // 2 min cap (was 60s — too aggressive for persistent outages)
const STABLE_THRESHOLD_MS = 30000;
const MAX_RESTART_ATTEMPTS = 30;           // 30 attempts (was 10 — too few for Twitch connection storms)
const FFMPEG_STARTUP_DELAY_RTMP = 3000;
const RAPID_CRASH_THRESHOLD_MS = 5000;     // If FFmpeg exits within this, apply extra backoff
const RAPID_CRASH_GIVEUP = 4;              // …this many rapid crashes in a row = destination is dead (circuit-break)
// ffmpeg is spawned with `-progress pipe:1`, which prints a key=value block to stdout every
// stats period once the output is open and frames are flowing. That is the live signal: the
// first block with frame>0 (or out_time>0 for a codec copy) means the ingest accepted the
// stream and is taking data. Without it we used to guess after 15s.
const LIVE_ACK_TIMEOUT_MS = 20000;         // no progress at all in this long = the ingest never took our data
const SRT_DEFAULT_LATENCY_MS = 120;        // SRT's own default; enough for a same-continent ingest

/*
 * A static FFmpeg built with OpenSSL (not GnuTLS) is used for RTMPS: GnuTLS drops long-running TLS sessions at a rekey
 * against some CDNs (AWS CloudFront, which Kick uses). opensslFfmpegPath() (media-plane/client.js) finds it, when a
 * restream starts: RESTREAM_OPENSSL_FFMPEG, else <data dir>/bin/ffmpeg, else the checkout's bin/ffmpeg (a release folder
 * holds no binaries, so in production only the data-dir copy is found). Without one, system ffmpeg.
 */

/**
 * Quality presets for restream encoding.
 * Used for JSMPEG and WebRTC sources (RTMP uses codec copy).
 * 
 * Each preset defines video/audio encoding parameters tuned for RTMP output.
 * Key design decisions:
 *   - Uses `-b:v` with CBR-like rate control (not CRF) for stable RTMP delivery
 *   - `-tune zerolatency` — essential for real-time WebRTC/JSMPEG input; eliminates
 *     encoder stalls from lookahead buffering on jittery source data. B-frames are
 *     disabled (implicit with zerolatency) as they add reordering latency.
 *   - `-vsync cfr` forces constant framerate, required for RTMP
 *   - `-sc_threshold 0` prevents excessive keyframes on scene changes
 *   - `nal-hrd=cbr` produces truly CBR output for optimal RTMP ingest compatibility
 *   - `-flags +cgop` — closed GOPs for clean segment boundaries
 *   - `-thread_queue_size` on input prevents demuxer blocking (video/audio interleave)
 *   - `-max_muxing_queue_size` on output prevents FLV muxer stalls
 *
 * Per-destination overrides (custom_video_bitrate, custom_audio_bitrate, custom_fps)
 * are applied on top of the resolved preset to allow fine-tuning without changing preset.
 */
const QUALITY_PRESETS = {
    low: {
        label: 'Low (720p 1500k)',
        videoBitrate: '1500k',
        maxrate: '1800k',
        bufsize: '1500k',      // 1x bitrate VBV: about a second less latency than the old 2x, still CBR-safe
        audioBitrate: '96k',
        preset: 'ultrafast',       // ultrafast: ~50% less CPU than veryfast — critical for multi-dest servers
        scale: '1280:720',
        fps: 30,
        gop: 60,        // 2s keyframe interval at 30fps
    },
    medium: {
        label: 'Medium (720p 2500k)',
        videoBitrate: '2500k',
        maxrate: '3000k',
        bufsize: '2500k',      // 1x bitrate VBV: about a second less latency than the old 2x, still CBR-safe
        audioBitrate: '128k',
        preset: 'ultrafast',       // ultrafast: stream stability > marginal quality gain from veryfast
        scale: '1280:720',
        fps: 30,
        gop: 60,
    },
    high: {
        label: 'High (720p 4000k)',
        videoBitrate: '4000k',
        maxrate: '4500k',
        bufsize: '4000k',      // 1x bitrate VBV: about a second less latency than the old 2x, still CBR-safe
        audioBitrate: '160k',
        preset: 'superfast',       // superfast: good balance for single-dest or beefier servers
        scale: '1280:720',
        fps: 30,
        gop: 60,
    },
    ultra: {
        label: 'Ultra (1080p 6000k)',
        videoBitrate: '6000k',
        maxrate: '6500k',
        bufsize: '6000k',      // 1x bitrate VBV: about a second less latency than the old 2x, still CBR-safe
        audioBitrate: '192k',
        preset: 'veryfast',
        scale: null,     // No scaling — pass through native resolution
        fps: 30,
        gop: 60,
    },
    source: {
        label: 'Source (native 8000k)',
        videoBitrate: '8000k',
        maxrate: '8500k',
        bufsize: '16000k',
        audioBitrate: '192k',
        preset: 'fast',
        scale: null,
        fps: 0,          // 0 = pass through source framerate
        gop: 60,
    },
};

/** Default preset per platform (used when quality_preset='auto') */
const PLATFORM_DEFAULT_PRESET = {
    twitch: 'medium',
    youtube: 'high',
    kick: 'medium',
    custom: 'medium',
};

/** Allowed encoder presets (exposed in UI for custom override) */
const ENCODER_PRESETS = ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow'];

class RestreamManager extends EventEmitter {
    constructor() {
        super();
        /** @type {Map<string, RestreamSession>} key: `${streamId}:${destId}` */
        this.sessions = new Map();
        /** @type {Map<string, Promise>} key → the start running for it (startRestream is one at a time per key) */
        this._starting = new Map();
        this._sfuListenerBound = false;
        /** @type {Map<number, { count: number|null, fetchedAt: number }>} destId → cached viewer count */
        this._viewerCountCache = new Map();
        this._viewerSessions = new WeakMap();
        this._stoppedViewerOutputs = new Map(); // stream:destination → explicit stop; no keys or tokens
        this._nextViewerGeneration = 0;  // generation labels, not restream sessions or credentials
        this._ytLastPoll = new Map();
        this._viewerPollTimer = null;
        /** Twitch Helix App Access Token cache */
        this._twitchToken = null;
        this._twitchTokenExpiry = 0;
        /** Kick Dev API App Access Token cache */
        this._kickToken = null;
        this._kickTokenExpiry = 0;
        /**
         * Source-selection timings in ms. Overridable so tests do not wait in real time.
         */
        this.timings = {
            settleMs: 400,          // gap between the two byte readings that decide which producer is sending
            patienceMs: 3000,       // how long a start waits for a producer that is really sending before taking the room's
            audioWaitMs: 2500,      // how long a start waits for audio (a studio publishes video first, the microphone a moment later)
            sourceRestartMs: 300,   // delay of a restart caused by the source changing, not by the destination failing
            roomCheckMs: 300,       // how long after a producer appears or goes away its sessions are looked at again
            sourceCheckMs: 5000,    // how often a running session looks at whether the room's sending producer moved
            producerWaitMs: 30000,  // how long a start waits for a video producer at all
            exitWaitMs: 2000,       // how long a restart waits for the FFmpeg it replaces to be gone before connecting
        };
        /** @type {Map<string, any>} roomId → the pending "look again in a moment" timer */
        this._roomCheckTimers = new Map();
        /** The last attempt number handed out: every start, restart and FFmpeg run gets a newer one. */
        this._attempts = 0;
        /**
         * Status answers are ordered by when the server read them, not by when a request left or landed: `boot` tells
         * this process from an earlier one (attempts and samples start again at 1 after a restart), `_samples` counts
         * reads and actions within it.
         */
        this.boot = Date.now();
        this._samples = 0;
        /** @type {Map<string, { cancelled: boolean, streamId: number }>} key → the start in flight (Stop or End cancels it) */
        this._startTokens = new Map();
        /** @type {Map<number, Set<{ cancelled: boolean }>>} streamId → its auto-starts and resumes still walking destinations */
        this._streamRuns = new Map();
        /**
         * Start requests still on their way to startRestream (the route reads the destination, the cooldown, the
         * stream and the user first): each holds a ticket in `_actionSeq` order, and a Stop of its destination or the
         * End of its stream after the ticket was issued cancels it. The marks are kept only while a ticket is open.
         */
        this._actionSeq = 0;
        this._openTickets = 0;
        /** @type {Map<number, number>} destId → `_actionSeq` of its last Stop */
        this._destStops = new Map();
        /** @type {Map<number, number>} streamId → `_actionSeq` of its End */
        this._streamEnds = new Map();
        /** @type {Set<string>} media plane runs stopped while the plane was not attached: stopped at the next attach */
        this._planeStops = new Set();
        /** @type {Map<string, { proc, roomId, transports }>} key → the plane's FFmpeg whose read failed at the attach: left alone until an answer */
        this._undecided = new Map();
        this._attaches = 0;
    }

    /** A Start request's place in line, taken as it arrives; release it when the request is answered. */
    startTicket() {
        this._openTickets++;
        return { seq: ++this._actionSeq, open: true };
    }

    releaseTicket(ticket) {
        if (!ticket?.open) return;
        ticket.open = false;
        if (--this._openTickets <= 0) {
            this._openTickets = 0;
            this._destStops.clear();
            this._streamEnds.clear();
        }
    }

    /** Whether a Stop of the destination or the End of the stream came after the ticket: the start is no longer wanted. */
    _ticketStale(ticket, streamId, destId) {
        if (!ticket) return false;
        return (this._destStops.get(Number(destId)) || 0) > ticket.seq || (this._streamEnds.get(Number(streamId)) || 0) > ticket.seq;
    }

    /**
     * The point in this process's order at which a status was read or a Start/Stop took effect. The page shows no
     * answer read before the newest one it has shown, nor before the Start or Stop the streamer pressed.
     */
    statusSample() {
        return { boot: this.boot, sample: ++this._samples };
    }

    /**
     * Stop or End landed while a start was still preparing (reading the cooldown, refreshing the ingest from the
     * linked account): that start must not create a session or spawn FFmpeg afterwards. A later Start begins anew.
     */
    _cancelPendingStart(key) {
        const token = this._startTokens.get(key);
        if (!token) return false;
        token.cancelled = true;
        this._startTokens.delete(key);
        this._starting.delete(key);
        return true;
    }

    /**
     * A newer attempt for this session. The status poll and every status-change carry it, so an answer about an
     * earlier run (a callback, a refresh in flight) can never be read as the current one, and Stop → Start is a
     * new attempt even on the same destination.
     */
    /** The next attempt number of this process, for a run Live does not make itself (OpenRestream's, server/openre/destinations.js). */
    nextAttempt() { return ++this._attempts; }

    _newAttempt(session) {
        session.attempt = ++this._attempts;
        return session.attempt;
    }

    /**
     * Bind to the WebRTC SFU's producer-removed event.
     * Called lazily on first WebRTC restream start to avoid require-time circular deps.
     * When a producer dies (broadcaster disconnect/reconnect), all restream sessions
     * consuming from that room are killed and restarted so they pick up the new producer.
     */
    _bindSfuEvents() {
        if (this._sfuListenerBound) return;
        this._sfuListenerBound = true;

        const webrtcSFU = require('./webrtc-sfu');
        webrtcSFU.on('producer-removed', ({ roomId, producerId, kind }) => {
            if (kind !== 'video') return; // Only restart on video producer loss
            this._handleProducerRemoved(roomId, producerId);
        });
        // An AUDIO producer appearing after we started matters just as much as one
        // going away. FFmpeg's argument list is built once, and `hasAudio` is decided
        // from whether an audio producer existed at that moment — so a broadcaster who
        // goes live video-only and then switches the microphone on (screen-share mic
        // toggle, or a mic granted after the fact) would keep pushing SILENT video to
        // Twitch/Kick for the rest of the session, with nothing in the logs to say why.
        // Restart the session so the SDP and the -map arguments are rebuilt with audio.
        webrtcSFU.on('producer-added', ({ roomId, kind }) => {
            if (kind === 'audio') { this._handleAudioProducerAdded(roomId); return; }
            // A new video producer is the other half of a reconnect: sessions still on the old one (it stays open
            // until its transport closes) are looked at again once the new one has had a moment to send.
            if (kind === 'video') this._checkRoomSoon(roomId);
        });
    }

    /**
     * An audio producer appeared. Restart any running WebRTC restream for that stream
     * that was started without audio; leave the ones that already have it alone, since
     * restarting a healthy session would drop frames on the destination for no reason.
     */
    _handleAudioProducerAdded(roomId) {
        const m = String(roomId).match(/^stream-(\d+)$/);
        if (!m) return;
        const streamId = parseInt(m[1], 10);
        let restarted = 0;
        for (const [key, session] of this.sessions) {
            if (session.streamId !== streamId) continue;
            if (session.streamInfo?.protocol !== 'webrtc') continue;
            if (session.status === 'stopped') continue;
            const state = session.webrtcState;
            if (!state) continue;                        // still choosing its producers: the start looks at audio itself
            if (state.hasAudio) {
                // Already carrying audio — from which producer? A reconnect leaves the old audio producer open
                // while the new one appears, and a run on the old one is silent. Look again in a moment.
                this._checkRoomSoon(roomId);
                continue;
            }
            console.log(`[Restream] Audio producer appeared in ${roomId} — restarting ${key} to include it`);
            this._restartForSourceChange(session, 'Audio source added');
            restarted++;
        }
        if (restarted > 0) {
            console.log(`[Restream] Restarting ${restarted} restream(s) for stream ${streamId} to pick up audio`);
        }
    }

    /**
     * Handle a video producer being removed from the SFU.
     * Kills all WebRTC restream sessions for the affected room and schedules restarts
     * so they re-create consumers from the new producer.
     */
    _handleProducerRemoved(roomId, producerId) {
        // roomId format: 'stream-{streamId}'
        const streamIdMatch = roomId.match(/^stream-(\d+)$/);
        if (!streamIdMatch) return;
        const streamId = parseInt(streamIdMatch[1], 10);

        let restarted = 0;
        for (const [key, session] of this.sessions) {
            if (session.streamId !== streamId) continue;
            if (session.streamInfo?.protocol !== 'webrtc') continue;
            if (session.status === 'stopped') continue;

            const state = session.webrtcState;
            if (state?.videoProducerId && state.videoProducerId !== producerId) {
                // This run is on another producer already, so the one that went away is somebody else's (a
                // reconnect whose old producer outlived its socket). Knocking a healthy output off the air for that
                // is the gap this is meant to remove; look again once the room has settled instead.
                this._checkRoomSoon(roomId);
                continue;
            }
            if (!state && session.status === 'starting') continue;   // still choosing a producer: the start waits by itself

            console.log(`[Restream] Producer removed in ${roomId} — restarting ${key}`);
            // Kill current FFmpeg (it's receiving no data anyway)
            this._restartForSourceChange(session, 'Source producer reconnected');
            restarted++;
        }
        if (restarted > 0) {
            console.log(`[Restream] Restarting ${restarted} WebRTC restream(s) for stream ${streamId} after producer change`);
        }
    }

    /** A start that is no longer wanted — the session was stopped or replaced while it waited — must not spawn anything. */
    _isCurrent(session) {
        return session.status !== 'stopped' && this.sessions.get(session.key) === session;
    }

    /**
     * Which producer of each kind in a room is really sending right now. Two byte readings `settleMs` apart: a
     * producer counts when its byte count rose (or it appeared during the sample), it is not paused and its
     * transport's ICE is up. A broadcaster that reconnects leaves its old producers open on a dead transport for a
     * while, so "the newest one open" is the wrong answer about half the time (stream 3400, 2026-12-16: a restream
     * sat on a producer that sent nothing) — what is on screen is the one whose bytes move.
     * @param {{ video?: string|null, audio?: string|null }} [on] producers to report on: `onVideo` / `onAudio` say
     *   whether each of them was seen sending in this sample.
     * @returns {Promise<{ video: string|null, audio: string|null, onVideo?: boolean, onAudio?: boolean }>} producer ids
     */
    async _sendingProducers(roomId, on = null) {
        const webrtcSFU = require('./webrtc-sfu');
        const read = () => Promise.all([
            webrtcSFU.producerBytesById(roomId, 'video'),
            webrtcSFU.producerBytesById(roomId, 'audio'),
        ]);
        const [videoBefore, audioBefore] = await read();
        await new Promise((r) => setTimeout(r, this.timings.settleMs));
        const [videoAfter, audioAfter] = await read();
        const sending = (id, before, after) => {
            const now = after.get(id);
            if (!now || now.paused) return false;
            if (now.iceState !== 'connected' && now.iceState !== 'completed') return false;
            const then = before.get(id);
            return then ? now.bytes > then.bytes : now.bytes > 0;
        };
        const pick = (kind, before, after) => {
            const ids = [];
            for (const id of after.keys()) {        // oldest producer first
                if (sending(id, before, after)) ids.push(id);
            }
            if (!ids.length) return null;
            // The SFU's own choice (the first producer on the newest healthy transport) wins when it is sending,
            // so a screen share next to the camera does not replace the camera; otherwise the newest sending one.
            const preferred = webrtcSFU.findProducerByKind(roomId, kind)?.id;
            if (preferred && ids.includes(preferred)) return preferred;
            return ids[ids.length - 1];
        };
        const out = { video: pick('video', videoBefore, videoAfter), audio: pick('audio', audioBefore, audioAfter) };
        if (on) {
            out.onVideo = sending(on.video, videoBefore, videoAfter);
            out.onAudio = sending(on.audio, audioBefore, audioAfter);
        }
        return out;
    }

    /**
     * Wait for the producer of one kind that is really sending. Returns its id, or null when the wait was cut short
     * (the session was stopped or replaced) or nothing turned up within `timeoutMs`. After `patienceMs` the room's
     * producer is taken as it is, so a source that sends next to nothing (a paused camera) does not starve a start.
     */
    async _waitForSendingProducer(session, roomId, kind, timeoutMs) {
        const webrtcSFU = require('./webrtc-sfu');
        const began = Date.now();
        for (;;) {
            if (!this._isCurrent(session)) return null;
            const sending = await this._sendingProducers(roomId);
            if (!this._isCurrent(session)) return null;
            if (sending[kind]) return sending[kind];
            const waited = Date.now() - began;
            if (waited >= this.timings.patienceMs) {
                const any = webrtcSFU.findProducerByKind(roomId, kind);
                if (any) return any.id;
            }
            if (waited >= timeoutMs) return null;
        }
    }

    /**
     * The audio producer for a start: the one that is sending; failing that, whatever the room has once
     * `audioWaitMs` has passed (a muted microphone still belongs in the output); null when there is no audio at all
     * — the output then starts without it, and picks the audio up with a quick restart if it appears later.
     */
    async _waitForAudioProducer(session, roomId) {
        const webrtcSFU = require('./webrtc-sfu');
        const began = Date.now();
        for (;;) {
            if (!this._isCurrent(session)) return null;
            const sending = await this._sendingProducers(roomId);
            if (!this._isCurrent(session)) return null;
            if (sending.audio) return sending.audio;
            if (Date.now() - began >= this.timings.audioWaitMs) {
                return webrtcSFU.findProducerByKind(roomId, 'audio')?.id || null;
            }
        }
    }

    /**
     * The source changed under a running output (its producer went away, the room's sending producer moved, audio
     * appeared): stop the run now and start another one in a fraction of a second. This is not a destination
     * failure — it must not go through the crash back-off or count toward the circuit breaker.
     */
    _restartForSourceChange(session, why) {
        this._killProcess(session);
        session.status = 'error';
        session.lastError = why;
        this._scheduleRestart(session, { sourceChange: true })
            .catch((e) => console.warn('[Restream] restart scheduling failed:', e && e.message));
    }

    /** While a run is up, look every few seconds at whether the room's sending producer is still the one it consumes. */
    _startSourceCheck(session) {
        if (session.sourceTimer) return;
        const timer = setInterval(() => {
            this._checkSessionSource(session).catch((e) => console.warn('[Restream] source check failed:', e && e.message));
        }, this.timings.sourceCheckMs);
        timer.unref?.();
        session.sourceTimer = timer;
    }

    /**
     * Has this run's own producer gone quiet while the room sends from another one? A reconnect leaves the old
     * producer open until its transport closes, the new one appears and sends, and nothing else notices that the
     * output is still on the old one. Audio counts as well: a run on an old audio producer is silent.
     */
    async _checkSessionSource(session) {
        if (session.status === 'stopped') return;
        const state = session.webrtcState;
        if (!state || !state.videoProducerId) return;      // between runs: the next start picks the producers itself
        const sending = await this._sendingProducers(state.roomId, { video: state.videoProducerId, audio: state.audioProducerId });
        if (session.status === 'stopped' || session.webrtcState !== state) return;    // it changed while we looked
        // Only a run whose own producer has gone quiet moves. While its picture is still arriving a restart buys
        // nothing and costs the destination a gap, and a newer producer whose transport flaps would otherwise bounce
        // the output between the two every few seconds.
        const videoMoved = !sending.onVideo && !!sending.video && sending.video !== state.videoProducerId;
        const audioMoved = !sending.onAudio && !!sending.audio && sending.audio !== state.audioProducerId;
        if (!videoMoved && !audioMoved) return;
        const kind = videoMoved ? 'video' : 'audio';
        const on = kind === 'video' ? state.videoProducerId : state.audioProducerId;
        console.log(`[Restream] ${session.key}: the ${kind} producer sending in ${state.roomId} is ${sending[kind]}, this run is on ${on} — restarting`);
        this._restartForSourceChange(session, videoMoved ? 'Source producer reconnected' : 'Audio source changed');
    }

    /**
     * A producer appeared or went away in a room: look at its sessions again once it has had a moment to send, so a
     * session on the wrong producer moves within a second instead of waiting for the next periodic look.
     */
    _checkRoomSoon(roomId) {
        if (this._roomCheckTimers.has(roomId)) return;
        const timer = setTimeout(() => {
            this._roomCheckTimers.delete(roomId);
            for (const session of this.sessions.values()) {
                if (`stream-${session.streamId}` !== roomId) continue;
                this._checkSessionSource(session).catch((e) => console.warn('[Restream] source check failed:', e && e.message));
            }
        }, this.timings.roomCheckMs);
        timer.unref?.();
        this._roomCheckTimers.set(roomId, timer);
    }

    _key(streamId, destId) {
        return `${streamId}:${destId}`;
    }

    /**
     * Start restreaming a live stream to a destination.
     * @param {number} streamId 
     * @param {object} destination - DB row from restream_destinations
     * @param {object} streamInfo - { protocol, streamKey }
     * @param {{ ticket?: object }} [opts] - the Start request's ticket (startTicket), when it came from a request
     */
    async startRestream(streamId, destination, streamInfo, { ticket = null } = {}) {
        const key = this._key(streamId, destination.id);
        // A Stop or End that landed while the request was still being prepared (before it got here) cancels it.
        if (this._ticketStale(ticket, streamId, destination.id)) {
            console.log(`[Restream] Start cancelled before it began: ${key}`);
            return null;
        }
        // One start per stream and destination at a time. Going live runs autoStartForStream and resumeForStream
        // together (WHIP resumes too), and each awaits the database before its session exists, so both used to pass
        // the "already active" check below and spawn two FFmpeg pushing the same stream key; the platform then
        // refuses one and the other, and the restream looks broken. A second caller now waits for the first start.
        const running = this._starting.get(key);
        if (running) {
            console.log(`[Restream] Start already in progress: ${key}`);
            return running;
        }
        const token = { cancelled: false, streamId };
        const start = this._startRestream(key, streamId, destination, streamInfo, token);
        this._starting.set(key, start);
        this._startTokens.set(key, token);
        try {
            return await start;
        } finally {
            if (this._starting.get(key) === start) this._starting.delete(key);
            if (this._startTokens.get(key) === token) this._startTokens.delete(key);
        }
    }

    async _startRestream(key, streamId, destination, streamInfo, token = { cancelled: false }) {
        if (this._waitsForAnswer(key)) return null;

        // Already running for this exact stream+dest?
        if (this.sessions.has(key)) {
            const existing = this.sessions.get(key);
            if (existing.status === 'live' || existing.status === 'starting') {
                console.log(`[Restream] Already active: ${key}`);
                return existing;
            }
            this._cleanup(key);
        }

        // Check if another stream is already restreaming to the same destination.
        // Two streams pushing to the same RTMP ingest causes platform disconnects.
        for (const [, session] of this.sessions) {
            if (session.destId === destination.id && session.streamId !== streamId
                && (session.status === 'live' || session.status === 'starting')) {
                console.log(`[Restream] Destination ${destination.id} already active on stream ${session.streamId}, skipping for stream ${streamId}`);
                return session;
            }
        }

        // Circuit breaker: if this destination recently failed to go live repeatedly (e.g. the
        // streamer's YouTube got a strike), don't keep hammering it — skip until cooldown expires.
        // A manual /start (forceIgnoreCooldown) overrides this so users can retry after fixing it.
        try {
            const db = require('../db/database');
            const fresh = await db.getRestreamDestinationById(destination.id) || destination;
            const coolMs = db.restreamDestinationCooldownMs ? db.restreamDestinationCooldownMs(fresh) : 0;
            if (coolMs > 0 && !(streamInfo && streamInfo.forceIgnoreCooldown)) {
                console.warn(`[Restream] Dest ${destination.id} (${destination.platform}) in cooldown after repeated failures — skipping for ~${Math.ceil(coolMs / 60000)}m`);
                this.emit('status-change', { streamId, destId: destination.id, status: 'cooldown', error: restreamIssues.safeText(restreamIssues.issue('paused', destination.platform)), cooldownUntil: fresh.cooldown_until });
                return null;
            }
        } catch { /* */ }
        if (token.cancelled) return null;

        const { protocol, streamKey } = streamInfo;

        if (protocol === 'webrtc') {
            const webrtcSFU = require('./webrtc-sfu');
            if (!webrtcSFU.ready) {
                console.warn('[Restream] WebRTC to RTMP requires Mediasoup SFU. Mediasoup not available.');
                return null;
            }
        }

        // If this destination is linked to an OAuth account (Twitch/YouTube),
        // refresh the ingest URL + stream key from the platform right now so we
        // never push with a stale key — and, for YouTube, spin up the broadcast
        // that makes it actually go live.
        const stoppedOutput = this._stoppedViewerOutputs.get(key);
        // An explicit Stop/Start requires a new upstream broadcast, unlike an automatic FFmpeg
        // retry, which keeps this same session. Capture the floor before YouTube's OAuth setup.
        const viewerReplacement = stoppedOutput && { at: Date.now(), previous: stoppedOutput.previous };
        // Helix timestamps have whole-second precision. With a known prior broadcast ID
        // the replacement can start in this same clock second without reusing that ID.
        if (viewerReplacement?.previous?.id && destination.platform === 'twitch') {
            viewerReplacement.at = Math.floor(viewerReplacement.at / 1000) * 1000;
        }
        destination = await this._refreshDestFromConnection(destination, streamId, token);
        // Stop or End while the ingest was being prepared: nothing may start for it now.
        if (token.cancelled) {
            console.log(`[Restream] Start cancelled while preparing the ingest: ${key}`);
            return null;
        }

        const destUrl = this._buildDestUrl(destination);
        if (!destUrl) {
            console.error(`[Restream] Invalid destination URL for ${destination.platform}:${destination.id}`);
            return null;
        }

        // A media plane's run of this destination taken back meanwhile (adoptPlaneRestreams) is the one: no second FFmpeg.
        const carried = this.sessions.get(key);
        if (carried && (carried.status === 'live' || carried.status === 'starting')) return carried;
        if (this._waitsForAnswer(key)) return null;

        const session = {
            key,
            streamId,
            destId: destination.id,
            destination,
            streamInfo,
            status: 'starting',
            process: null,
            startedAt: null,
            restartAttempts: 0,
            restartDelay: RESTART_BASE_DELAY,
            viewerReplacement,
            restartTimer: null,
            stableTimer: null,
            lastError: null,
            dataTapCleanup: null,
        };
        this.clearDestinationViewerCount(destination.id, null, { keepSubtotal: !(viewerReplacement && destination.platform === 'twitch') });
        this._newAttempt(session);
        this.sessions.set(key, session);
        this.emit('status-change', { streamId, destId: destination.id, status: 'starting', attempt: session.attempt });

        if (protocol === 'rtmp') {
            // Delay to let NMS HTTP-FLV endpoint be ready
            await new Promise(r => setTimeout(r, FFMPEG_STARTUP_DELAY_RTMP));
            // A stop (or a newer start for the same destination) that landed during the delay owns the outcome now:
            // spawning here would leave an output nobody knows about on the stream key.
            if (!this._isCurrent(session)) return null;
            this._startRtmpRestream(session, streamKey, destUrl);
        } else if (protocol === 'jsmpeg') {
            this._startJsmpegRestream(session, streamKey, destUrl);
        } else if (protocol === 'webrtc') {
            await this._startWebrtcRestream(session, destUrl);
        } else {
            console.warn(`[Restream] Unsupported protocol: ${protocol}`);
            this._cleanup(key);
            return null;
        }

        return session;
    }

    /**
     * Build the full RTMP destination URL from server_url + stream_key.
     * Auto-corrects known platform URL issues (e.g. Kick requires /app path).
     */
    _buildDestUrl(dest) {
        if (!dest.server_url || !dest.stream_key) return null;
        // The API validates this on the way in; this is the last gate before the value becomes
        // ffmpeg's output argument, and it also covers rows written before that validation
        // existed. ffmpeg chooses its output protocol from the URL, so anything that is not a
        // live-streaming protocol here means writing a file or opening a socket somewhere.
        if (!/^(rtmps?|srt):\/\/[^\s/]+/i.test(String(dest.server_url).trim())) {
            console.warn(`[Restream] Refusing destination ${dest.id}: server_url is not an rtmp/rtmps/srt address`);
            return null;
        }
        let url = dest.server_url.replace(/\/+$/, '');

        // Twitch is much more stable over RTMPS. Normalize old RTMP configs
        // transparently so existing saved destinations don't need manual edits.
        if (dest.platform === 'twitch' && url.startsWith('rtmp://')) {
            url = url.replace(/^rtmp:\/\//, 'rtmps://');
        }

        // Kick ingest URLs require /app path — auto-add if missing.
        // Without /app, the RTMP handshake sends the wrong app name and Kick
        // closes the connection immediately after TLS (looks like a TLS error).
        if (dest.platform === 'kick' && !url.endsWith('/app')) {
            console.log(`[Restream] Auto-adding /app to Kick server URL`);
            url += '/app';
        }

        if (/^srt:\/\//i.test(url)) return this._buildSrtUrl(url, dest);
        return `${url}/${dest.stream_key}`;
    }

    /**
     * SRT destination: the "stream key" is the SRT streamid, and latency/passphrase travel as
     * URL options. The muxer is MPEG-TS, not FLV, and the caller mode with 1316-byte packets
     * is what every SRT ingest (OBS-style, Haivision, MediaMTX, SRT Live Server) expects.
     */
    _buildSrtUrl(base, dest) {
        const u = new URL(base);
        const q = u.searchParams;
        if (dest.stream_key && !q.has('streamid')) q.set('streamid', dest.stream_key);
        const latency = Number(dest.srt_latency_ms) > 0 ? Number(dest.srt_latency_ms) : SRT_DEFAULT_LATENCY_MS;
        q.set('latency', String(latency * 1000));            // libsrt takes microseconds
        if (dest.srt_passphrase) q.set('passphrase', dest.srt_passphrase);
        if (!q.has('mode')) q.set('mode', 'caller');
        if (!q.has('pkt_size')) q.set('pkt_size', '1316');
        return u.toString();
    }

    /** Is this destination URL an SRT one (MPEG-TS muxer) rather than RTMP/RTMPS (FLV)? */
    static isSrtUrl(url) { return /^srt:\/\//i.test(String(url || '')); }

    /**
     * Muxer + real-time flags for the output. FLV for RTMP(S); MPEG-TS for SRT. Everything that
     * delays a packet on the way out is off: no mux buffering, flush every packet.
     */
    _outputArgs(destUrl) {
        const common = ['-muxdelay', '0', '-muxpreload', '0', '-flush_packets', '1', '-max_muxing_queue_size', '4096'];
        if (RestreamManager.isSrtUrl(destUrl)) {
            return [...common, '-f', 'mpegts', '-mpegts_flags', '+resend_headers', destUrl];
        }
        return [...common, '-rtmp_live', 'live', '-f', 'flv', '-flvflags', 'no_duration_filesize', destUrl];
    }

    /**
     * Turn ffmpeg's last stderr lines into something a streamer can act on. The raw text is kept
     * alongside for the log; this is what the dashboard shows.
     */
    static friendlyFfmpegError(raw, platform = 'the destination') {
        const t = String(raw || '');
        const name = platform === 'custom' ? 'the destination' : platform.charAt(0).toUpperCase() + platform.slice(1);
        if (/NetStream\.Publish\.BadName|Authentication|Unauthorized|403|Access denied|invalid stream key|bad name|not authorized|Publish rejected/i.test(t)) return `${name} rejected the stream key — check the key (and that it is a live key, not an expired one)`;
        if (/Name or service not known|Temporary failure in name resolution|getaddrinfo|could not resolve/i.test(t)) return `Could not resolve the ingest host name — check the server URL`;
        if (/Connection refused|No route to host|Network is unreachable|Connection timed out|timed out|Failed to connect|Cannot open connection/i.test(t)) return `Could not connect to ${name}'s ingest server — it may be down or the URL/port is wrong`;
        // Twitch and Kick (IVS) hang up on an unknown key while the output opens: "Error opening output …
        // Input/output error", after a TLS "End of file" on rtmps://. That is the key, not TLS (both FFmpeg builds
        // fail the same way with a made-up key; the owner's reset Twitch and Kick keys did exactly this, 10-16).
        if (/Error opening output/i.test(t) && /End of file|Input\/output error|pull function/i.test(t)) return `${name} refused the stream as it started — almost always a wrong or reset stream key (or another stream already using it). Copy a fresh key from ${name} and paste it into this restream destination`;
        if (/TLS|SSL|gnutls|handshake|certificate/i.test(t)) return `TLS handshake with ${name} failed — try the plain rtmp:// ingest URL or the platform's rtmps:// address`;
        if (/Broken pipe|Connection reset|End of file|EOF|I\/O error|Input\/output error|Server closed/i.test(t)) return `${name} closed the connection — usually a rejected key, a second stream on the same key, or a platform-side hiccup (auto-retrying)`;
        if (/srt|SRT/.test(t) && /passphrase|encrypt|crypto|Wrong password/i.test(t)) return `SRT passphrase rejected — the passphrase (or its length, 10–79 characters) does not match the receiver`;
        if (/SRT.*(Connection setup failure|rejected|timeout)/i.test(t)) return `SRT receiver did not accept the connection — check host, port, streamid and that the receiver is in listener mode`;
        if (/Unrecognized option|Invalid argument|Option .* not found/i.test(t)) return `Encoder configuration was rejected by ffmpeg (${t.slice(0, 80)})`;
        if (/No such file|not found/i.test(t) && /ffmpeg/i.test(t)) return 'ffmpeg is not installed on the server';
        if (!t.trim()) return 'Restream process stopped without a message';
        return t.slice(0, 160);
    }

    /**
     * Start RTMP → RTMP restream (codec copy, zero CPU overhead).
     */
    _startRtmpRestream(session, streamKey, destUrl) {
        const httpFlvPort = config.rtmp.port + 8000;
        const flvUrl = `http://127.0.0.1:${httpFlvPort}/live/${streamKey}.flv`;

        const args = [
            '-hide_banner',
            '-loglevel', 'warning',
            '-rw_timeout', '10000000',  // 10s read/write timeout (microseconds)
            '-i', flvUrl,
            '-c', 'copy',               // Codec copy — no re-encoding
            '-fflags', '+nobuffer+discardcorrupt',
            ...this._outputArgs(destUrl),
        ];

        this._spawnFFmpeg(session, args);
    }

    /**
     * Start JSMPEG → RTMP restream (re-encodes MPEG1 → H.264/AAC).
     * Uses data tap from jsmpeg-relay to pipe MPEG-TS data into FFmpeg stdin.
     */
    _startJsmpegRestream(session, streamKey, destUrl) {
        const jsmpegRelay = require('./jsmpeg-relay');

        const preset = this._resolvePreset(session.destination);
        const customOverrides = this._getCustomOverrides(session.destination);
        const args = [
            '-hide_banner',
            '-loglevel', 'warning',
            '-thread_queue_size', '1024',
            '-f', 'mpegts',
            '-i', 'pipe:0',             // Read combined MPEG-TS from stdin
            ...this._getEncodingArgs(preset, { customOverrides }),
            ...this._outputArgs(destUrl),
        ];

        this._spawnFFmpeg(session, args);

        // Register data tap — both video and audio chunks go to stdin
        // MPEG-TS packets are PID-multiplexed, so interleaving video+audio is fine
        const tap = (type, chunk) => {
            if (session.process?.stdin?.writable) {
                try {
                    session.process.stdin.write(chunk);
                } catch (err) {
                    // stdin may close if FFmpeg exits — ignore
                }
            }
        };

        const registered = jsmpegRelay.registerDataTap(streamKey, tap);
        if (registered) {
            session.dataTapCleanup = () => jsmpegRelay.unregisterDataTap(streamKey, tap);
            console.log(`[Restream] JSMPEG data tap registered for ${require("../utils/redact").maskKey(streamKey)}`);
        } else {
            console.warn(`[Restream] JSMPEG channel not found for ${require("../utils/redact").maskKey(streamKey)} — tap will miss initial data`);
        }
    }

    /**
     * Start WebRTC to RTMP restream.
     * 
     * Flow:
     *   1. Signal the broadcaster to produce tracks into Mediasoup SFU
     *   2. Wait for video + audio producers to appear in the SFU room
     *   3. Create PlainRtpTransport consumers that send RTP to local ports
     *   4. Build an SDP file describing the RTP streams
     *   5. Spawn FFmpeg reading the SDP, re-encoding VP8/Opus → H.264/AAC, outputting RTMP
     */
    async _startWebrtcRestream(session, destUrl) {
        const webrtcSFU = require('./webrtc-sfu');
        const broadcastServer = require('./broadcast-server');

        // Bind to producer lifecycle events (lazy, once)
        this._bindSfuEvents();

        const roomId = `stream-${session.streamId}`;

        const stopped = () => !this._isCurrent(session);
        const fail = (message) => {
            session.lastError = message;
            session.status = 'error';
            // Nothing was spawned for this attempt, so it says nothing about the destination: it is retried on the
            // normal schedule but must not count as a crash of FFmpeg (the rapid-crash rule).
            session.noSpawnThisAttempt = true;
            this.emit('status-change', {
                streamId: session.streamId, destId: session.destId,
                status: 'error', error: restreamIssues.safeText(restreamIssues.fromStored(session.lastError, session.destination?.platform)),
            });
            this._scheduleRestart(session).catch((e) => console.warn('[Restream] restart scheduling failed:', e && e.message));
        };

        // Step 1: Ask the broadcaster to produce into the SFU. With no producers that is the only way to get a
        // source; with producers that send nothing it is a harmless nudge for a studio that reconnected and has not
        // produced on its new socket yet (a browser that is already producing answers so and does nothing).
        const hasProducers = webrtcSFU.hasProducers(roomId);
        const signaled = broadcastServer.requestSfuProduce(session.streamId);
        if (!signaled && !hasProducers) {
            console.warn(`[Restream] WebRTC: No broadcaster connected for stream ${session.streamId}`);
            fail('Broadcaster not connected');
            return;
        }
        if (signaled && !hasProducers) {
            console.log(`[Restream] WebRTC: Signaled broadcaster to produce into SFU for stream ${session.streamId}`);
        }

        // Step 2: the producer that is really sending. Audio is optional, and waited for only briefly: a studio
        // publishes video first and the microphone a moment later, and restarting the output to add it costs the
        // destination a reconnect.
        const videoProducerId = await this._waitForSendingProducer(session, roomId, 'video', this.timings.producerWaitMs);
        if (videoProducerId === null) {
            if (stopped()) return;      // stopped or replaced while it waited: whoever did that owns what comes next
            console.warn(`[Restream] WebRTC: no video producer in ${roomId} after ${this.timings.producerWaitMs / 1000}s`);
            fail('No video producer available');
            return;
        }
        const audioProducerId = await this._waitForAudioProducer(session, roomId);
        if (stopped()) return;

        // Step 3: Allocate ports and create PlainRtpTransport consumers
        // A stop can only land at an await, so the checks after the wait loops and after each consumer below cover
        // every place one can land: nothing is spawned, and whatever was created is closed first.
        const videoRtpPort = await this._allocateFreePort();
        const videoRtcpPort = videoRtpPort + 1;
        let audioRtpPort, audioRtcpPort;

        let videoConsumer, audioConsumer;
        // A media plane that runs restreams (docs/media-plane.md, step 3) keeps these consumers and the FFmpeg through a
        // Live restart: each transport says whose it is, so the next Live finds it (adoptPlaneRestreams).
        const onPlane = this._planeRestreams(roomId);
        const carry = (kind) => (onPlane ? { appData: { restream: { streamId: session.streamId, destId: session.destId, kind } } } : undefined);
        const closeConsumers = () => {
            if (videoConsumer) webrtcSFU.closePlainConsumer(roomId, videoConsumer.transportId);
            if (audioConsumer) webrtcSFU.closePlainConsumer(roomId, audioConsumer.transportId);
            videoConsumer = null;
            audioConsumer = null;
        };
        try {
            videoConsumer = await webrtcSFU.createPlainConsumer(
                roomId, videoProducerId, '127.0.0.1', videoRtpPort, videoRtcpPort, carry('video')
            );
            console.log(`[Restream] WebRTC: Video consumer created — PT:${videoConsumer.payloadType} SSRC:${videoConsumer.ssrc} port:${videoRtpPort}`);
            if (stopped()) { closeConsumers(); return; }

            if (audioProducerId) {
                audioRtpPort = await this._allocateFreePort();
                audioRtcpPort = audioRtpPort + 1;
                audioConsumer = await webrtcSFU.createPlainConsumer(
                    roomId, audioProducerId, '127.0.0.1', audioRtpPort, audioRtcpPort, carry('audio')
                );
                console.log(`[Restream] WebRTC: Audio consumer created — PT:${audioConsumer.payloadType} SSRC:${audioConsumer.ssrc} port:${audioRtpPort}`);
                if (stopped()) { closeConsumers(); return; }
            }
        } catch (err) {
            console.error(`[Restream] WebRTC: Failed to create PlainRTP consumers: ${err.message}`);
            // Clean up any created consumers
            closeConsumers();
            if (stopped()) return;
            fail(err.message);
            return;
        }

        // Step 4: Build SDP file
        // A file per run: a previous run's cleanup must never delete the file this run is about to read.
        this._sdpSeq = (this._sdpSeq || 0) + 1;
        const sdpContent = this._buildSdp(videoConsumer, audioConsumer, videoRtpPort, audioRtpPort);
        // On a media plane the plane writes it, in a /tmp of its own, where its FFmpeg reads it.
        const sdpPath = onPlane ? require('../media-plane/client').SDP_ARG
            : path.join(os.tmpdir(), `openvibe-restream-${session.key.replace(':', '-')}-${this._sdpSeq}.sdp`);
        if (!onPlane) {
            fs.writeFileSync(sdpPath, sdpContent, 'utf8');
            console.log(`[Restream] WebRTC: SDP written to ${sdpPath}`);
        }

        // Store SFU state for cleanup
        session.webrtcState = {
            roomId,
            sdpPath,
            // Which producers this run consumes: the source check compares them with what the room is really
            // sending, and a producer that goes away restarts only the sessions that are on it.
            videoProducerId,
            audioProducerId: audioProducerId || null,
            videoTransportId: videoConsumer.transportId,
            audioTransportId: audioConsumer?.transportId || null,
            // Whether THIS ffmpeg invocation was built with an audio mapping. Read by
            // _handleAudioProducerAdded to avoid restarting sessions that already have it.
            hasAudio: !!audioConsumer,
            ...(onPlane ? { onPlane: true, sdp: sdpContent } : {}),
        };

        // Step 5: Spawn FFmpeg with SDP input → RTMP output
        const preset = this._resolvePreset(session.destination);
        const customOverrides = this._getCustomOverrides(session.destination);
        const args = [
            '-hide_banner',
            '-loglevel', 'warning',
            '-protocol_whitelist', 'file,rtp,udp',
            '-thread_queue_size', '2048',      // Prevent input queue blocking (video+audio demux interleave)
            // These input flags MUST stay in line with the (proven-working) VOD recorder's
            // RTP input. A previous, tighter config here — `-max_delay 500000` +
            // `-reorder_queue_size 200` — made ffmpeg drop the first VP8 keyframe as an
            // "old packet received too late". Without that keyframe VP8 size is never
            // resolved ("unspecified size"), every interframe is discarded, the input EOFs,
            // and the encoder can't open — so the restream never goes live (all platforms,
            // most visibly YouTube). Give VP8 plenty of time + reorder room to catch a keyframe.
            '-analyzeduration', '10000000',    // 10s — match the recorder; VP8 needs a keyframe to size
            '-probesize', '10000000',          // 10MB — tolerate missed packets / late arrivals
            '-reorder_queue_size', '2048',     // large reorder buffer so a slightly-late keyframe isn't dropped
            '-use_wallclock_as_timestamps', '1',
            '-fflags', '+genpts+discardcorrupt+nobuffer+igndts',
            '-err_detect', 'ignore_err',       // Don't bail on corrupt RTP packets (missed packets → partial frames)
            '-avoid_negative_ts', 'make_zero', // Handle timestamp resets from packet gaps gracefully
            '-i', sdpPath,
            ...this._getEncodingArgs(preset, { hasAudio: !!audioConsumer, customOverrides }),
            ...this._outputArgs(destUrl),
        ];

        this._spawnFFmpeg(session, args);
        this._startSourceCheck(session);

        session.dataTapCleanup = this._webrtcRunCleanup(session, session.webrtcState);
    }

    /** On FFmpeg close, clean up this run's SFU consumers + SDP (never a newer run's). */
    _webrtcRunCleanup(session, runState) {
        const webrtcSFU = require('./webrtc-sfu');
        return () => {
            if (!runState) return;
            const { roomId: rid, videoTransportId, audioTransportId, sdpPath: sdp } = runState;
            if (videoTransportId) webrtcSFU.closePlainConsumer(rid, videoTransportId);
            if (audioTransportId) webrtcSFU.closePlainConsumer(rid, audioTransportId);
            if (sdp && !runState.onPlane) { try { fs.unlinkSync(sdp); } catch {} }
            if (session.webrtcState === runState) session.webrtcState = null;
        };
    }

    /** Does the media plane attached now run restreams (step 3), so a WebRTC restream's FFmpeg outlives Live? */
    _planeRestreams(roomId) {
        const sfu = require('./webrtc-sfu'), worker = sfu.worker;
        return !sfu.onLocal?.(roomId) && !!(worker && worker.attached && Array.isArray(worker.can) && worker.can.includes('restream') && typeof worker.spawn === 'function');
    }

    /**
     * Resolve quality preset for a destination.
     * @param {object} destination - DB row
     * @returns {object} Resolved preset from QUALITY_PRESETS
     */
    _resolvePreset(destination) {
        const presetKey = destination?.quality_preset || 'auto';
        if (presetKey !== 'auto' && QUALITY_PRESETS[presetKey]) {
            return QUALITY_PRESETS[presetKey];
        }
        // Auto: pick per-platform default
        const platform = destination?.platform || 'custom';
        const defaultKey = PLATFORM_DEFAULT_PRESET[platform] || 'medium';
        return QUALITY_PRESETS[defaultKey];
    }

    /**
     * Extract per-destination custom overrides from DB row.
     * These override the preset values for fine-tuning without changing preset.
     * @param {object} destination - DB row
     * @returns {object} Override fields (only those that are set)
     */
    _getCustomOverrides(destination) {
        const overrides = {};
        if (destination?.custom_video_bitrate && Number.isFinite(Number(destination.custom_video_bitrate))) {
            overrides.videoBitrate = `${destination.custom_video_bitrate}k`;
        }
        if (destination?.custom_audio_bitrate && Number.isFinite(Number(destination.custom_audio_bitrate))) {
            overrides.audioBitrate = `${destination.custom_audio_bitrate}k`;
        }
        if (destination?.custom_fps && Number.isFinite(Number(destination.custom_fps)) && destination.custom_fps > 0) {
            overrides.fps = Number(destination.custom_fps);
        }
        if (destination?.custom_encoder_preset && ENCODER_PRESETS.includes(destination.custom_encoder_preset)) {
            overrides.encoderPreset = destination.custom_encoder_preset;
        }
        return overrides;
    }

    /**
     * Build the video + audio encoding args for FFmpeg.
     * Produces stable CBR H.264/AAC output suitable for RTMP ingest.
     * Uses `-tune zerolatency` to prevent encoder stalls on jittery real-time input.
     * 
     * @param {object} preset - Resolved quality preset
     * @param {object} [opts] - { hasAudio: boolean, customOverrides: object }
     * @returns {string[]} FFmpeg args array
     */
    _getEncodingArgs(preset, opts = {}) {
        const { hasAudio = true, customOverrides = {} } = opts;
        const args = [];

        // Apply custom overrides on top of preset
        const videoBitrate = customOverrides.videoBitrate || preset.videoBitrate;
        const audioBitrate = customOverrides.audioBitrate || preset.audioBitrate;
        const fps = customOverrides.fps || preset.fps;
        const encoderPreset = customOverrides.encoderPreset || preset.preset;

        // Compute maxrate/bufsize relative to video bitrate (if custom bitrate overridden)
        let maxrate = videoBitrate;
        let bufsize = preset.bufsize;
        if (customOverrides.videoBitrate) {
            const kbps = parseInt(customOverrides.videoBitrate, 10);
            maxrate = `${kbps}k`;
            bufsize = `${kbps}k`;        // 1x VBV, same as the presets
        }

        // Video encoding — CBR with zerolatency for stable real-time RTMP delivery
        args.push(
            '-map', '0:v:0',
            '-c:v', 'libx264',
            '-preset', encoderPreset,
            '-tune', 'zerolatency',          // Eliminates lookahead buffering; critical for jittery real-time input
            '-b:v', videoBitrate,
            '-minrate', videoBitrate,
            '-maxrate', maxrate,
            '-bufsize', bufsize,
            '-g', String(preset.gop),
            '-keyint_min', String(preset.gop), // Consistent keyframe intervals (min = max)
            '-sc_threshold', '0',            // Prevent random keyframes on scene changes
            '-flags', '+cgop',               // Closed GOPs — clean segment boundaries for RTMP ingest
            '-pix_fmt', 'yuv420p',
            '-threads', '2',                  // Cap per-process threads — prevents N encodes from fighting over all cores
            '-x264-params', 'nal-hrd=cbr:force-cfr=1',   // Truly CBR output for RTMP service compatibility
        );

        // Optional resolution scaling
        if (preset.scale) {
            args.push('-vf', `scale=${preset.scale}:force_original_aspect_ratio=decrease,pad=${preset.scale}:(ow-iw)/2:(oh-ih)/2`);
        }

        // Constant framerate for RTMP (WebRTC/JSMPEG can send variable fps)
        if (fps > 0) {
            args.push('-r', String(fps), '-fps_mode', 'cfr');
        }

        // Audio encoding
        if (hasAudio) {
            // Kick requires 48000 Hz sample rate; use it for all platforms (universally compatible)
            args.push(
                '-map', '0:a:0',
                // 12-19 (the owner, live: "the audio on YouTube specifically, chop, chop, chop"): a WebRTC input is stamped
                // with arrival time (-use_wallclock_as_timestamps), so network jitter became gaps and overlaps in the audio
                // timestamps. Twitch and Kick play through them; YouTube's ingest re-times audio strictly and chops it.
                // aresample=async keeps the audio continuous: it stretches or squeezes by up to 1000 samples a second to
                // follow the clock, pads or trims a real gap (over 0.1 s) at once, and starts at zero with the video.
                '-af', 'aresample=async=1000:min_hard_comp=0.100000:first_pts=0',
                '-c:a', 'aac',
                '-b:a', audioBitrate,
                '-ar', '48000',
                '-ac', '2',
            );
        }

        return args;
    }

    /**
     * Build an SDP file for FFmpeg to receive RTP from Mediasoup PlainTransport consumers.
     * @param {object} videoConsumer - Video consumer info from createPlainConsumer
     * @param {object|null} audioConsumer - Audio consumer info (nullable)
     * @param {number} videoPort - RTP port for video
     * @param {number} [audioPort] - RTP port for audio
     * @returns {string} SDP content
     */
    _buildSdp(videoConsumer, audioConsumer, videoPort, audioPort) {
        const lines = [
            'v=0',
            'o=- 0 0 IN IP4 127.0.0.1',
            's=OpenVibe.Live WebRTC Restream',
            'c=IN IP4 127.0.0.1',
            't=0 0',
        ];

        // Video media line
        const vPT = videoConsumer.payloadType;
        const vCodecName = (videoConsumer.mimeType || 'video/VP8').split('/')[1];
        lines.push(`m=video ${videoPort} RTP/AVP ${vPT}`);
        lines.push(`a=rtpmap:${vPT} ${vCodecName}/${videoConsumer.clockRate}`);
        if (videoConsumer.ssrc) {
            lines.push(`a=ssrc:${videoConsumer.ssrc} cname:restream-video`);
        }
        // Add codec parameters (e.g., profile-level-id for H264)
        if (videoConsumer.codecParameters) {
            const fmtp = Object.entries(videoConsumer.codecParameters)
                .map(([k, v]) => `${k}=${v}`).join(';');
            if (fmtp) lines.push(`a=fmtp:${vPT} ${fmtp}`);
        }
        lines.push('a=recvonly');

        // Audio media line
        if (audioConsumer && audioPort) {
            const aPT = audioConsumer.payloadType;
            const aCodecName = (audioConsumer.mimeType || 'audio/opus').split('/')[1];
            const channels = audioConsumer.channels || 2;
            lines.push(`m=audio ${audioPort} RTP/AVP ${aPT}`);
            lines.push(`a=rtpmap:${aPT} ${aCodecName}/${audioConsumer.clockRate}/${channels}`);
            if (audioConsumer.ssrc) {
                lines.push(`a=ssrc:${audioConsumer.ssrc} cname:restream-audio`);
            }
            if (audioConsumer.codecParameters) {
                const fmtp = Object.entries(audioConsumer.codecParameters)
                    .map(([k, v]) => `${k}=${v}`).join(';');
                if (fmtp) lines.push(`a=fmtp:${aPT} ${fmtp}`);
            }
            lines.push('a=recvonly');
        }

        lines.push('');
        return lines.join('\r\n');
    }

    /**
     * Allocate a pair of sequential ports for RTP/RTCP.
     * Uses even-numbered ports (RTP convention) from a rotating range.
     */
    _allocatePort() {
        if (!this._nextPort) this._nextPort = 20000;
        const port = this._nextPort;
        this._nextPort += 2;
        if (this._nextPort > 30000) this._nextPort = 20000;
        return port;
    }

    /**
     * The next RTP/RTCP pair that nothing on this host holds right now. The rotating counter wraps after 5000 pairs, and
     * a session that has run for days (or another program) may still hold the pair it comes back to: ffmpeg then fails
     * with "bind failed: Address already in use". Each candidate's two ports are bound for a moment on 127.0.0.1 and
     * released; a pair in use is skipped (64 tries, then the plain counter as before).
     */
    async _allocateFreePort() {
        const dgram = require('dgram');
        const free = (port) => new Promise((resolve) => {
            const sock = dgram.createSocket('udp4');
            sock.once('error', () => { try { sock.close(); } catch {} resolve(false); });
            sock.bind(port, '127.0.0.1', () => sock.close(() => resolve(true)));
        });
        for (let i = 0; i < 64; i++) {
            const port = this._allocatePort();
            if (await free(port) && await free(port + 1)) return port;
        }
        return this._allocatePort();
    }

    /**
     * Spawn an FFmpeg child process and monitor its lifecycle.
     * Automatically uses the OpenSSL-based static FFmpeg for RTMPS destinations
     * to avoid GnuTLS TLS session invalidation issues.
     */
    _spawnFFmpeg(session, args) {
        // One FFmpeg per session. A second on the same stream key is refused by the platform as a second publisher,
        // and the first, orphaned, kept the key (10-19: Twitch refused goosely's restream for 13 minutes).
        if (session.process) {
            console.warn(`[Restream] ${session.key}: an FFmpeg was still attached at spawn — stopping it first`);
            const old = session.process;
            session.process = null;
            // As every stop: a plane's run while the plane's socket is down is stopped at the next attach (review of #2128).
            this._kill(old);
            setTimeout(() => { try { old.kill('SIGKILL'); } catch { /* */ } }, 5000).unref?.();
        }
        this._disposeTransientSessionState(session);

        // Use OpenSSL FFmpeg binary for RTMPS destinations (GnuTLS has TLS rekeying issues)
        const destUrl = args[args.length - 1] || '';
        const isRtmps = destUrl.startsWith('rtmps://');
        const opensslBin = isRtmps ? opensslFfmpegPath() : null;
        const useOpenSslBinary = !!opensslBin;
        const ffmpegBin = opensslBin || 'ffmpeg';

        if (isRtmps && !useOpenSslBinary) {
            console.warn(`[Restream] RTMPS destination but no OpenSSL FFmpeg (${require('../paths').dir('RESTREAM_OPENSSL_FFMPEG', 'bin', 'ffmpeg')}) — using system ffmpeg (GnuTLS TLS rekeying issues likely)`);
        }

        // Masks rtmp(s)/srt keys, SRT passphrases and the local /live/<key>.flv source, not just rtmp URLs.
        const maskedArgs = args.map(a => require('../utils/redact').redactUrl(a));
        const binLabel = useOpenSslBinary ? 'ffmpeg(openssl)' : 'ffmpeg';
        console.log(`[Restream] Spawning FFmpeg for ${session.key}: ${binLabel} ${maskedArgs.join(' ')}`);

        // `-progress pipe:1` is inserted after the global flags (args start with -hide_banner):
        // ffmpeg then reports frame/fps/bitrate/speed on stdout, which is both the live ACK and
        // the health line the dashboard shows.
        const spawnArgs = args[0] === '-hide_banner' ? ['-hide_banner', '-progress', 'pipe:1', '-stats_period', '1', ...args.slice(1)] : ['-progress', 'pipe:1', ...args];
        // On a media plane the plane runs it (its stand-in has a ChildProcess's shape), tagged with what the next Live
        // needs to find it: never the destination's address or key.
        const state = session.webrtcState;
        const proc = state?.onPlane && require('./webrtc-sfu').worker?.spawn
            // The plane finds the program's path in its own settings: Live only says which one (RTMPS: the OpenSSL one).
            // `bin` is for a plane one release older (before step 3b), which runs the path it is given; a plane that
            // knows `program` ignores it. It goes one release after every plane knows `program`.
            ? require('./webrtc-sfu').worker.spawn({ program: isRtmps ? 'ffmpeg-openssl' : 'ffmpeg', bin: ffmpegBin, args: spawnArgs, sdp: state.sdp, appData: { restream: {
                streamId: session.streamId, destId: session.destId, platform: session.destination?.platform || null,
                videoProducerId: state.videoProducerId, audioProducerId: state.audioProducerId, videoTransportId: state.videoTransportId,
                audioTransportId: state.audioTransportId, hasAudio: !!state.hasAudio } } })
            : spawn(ffmpegBin, spawnArgs, {
                stdio: ['pipe', 'pipe', 'pipe'],
            });
        this._runFFmpeg(session, proc);
    }

    /**
     * Watch one FFmpeg run: its progress (the live signal), its exit (the restart rules) and the ACK window. `adopted`:
     * a media plane's run that this Live took back after its start ({ startedAt, sending }), watched the same way.
     */
    _runFFmpeg(session, proc, adopted = null) {
        session.process = proc;
        this._newAttempt(session);
        session.startedAt = adopted ? adopted.startedAt : Date.now();
        session.liveAt = null;
        session.liveConfirmedThisRun = false; // reset per ffmpeg run; set true once this run reaches 'live'
        session.noSpawnThisAttempt = false;
        session.progress = null;
        session.lastErrorRaw = null;

        let stderrBuf = '';
        let liveConfirmed = false;
        let ackTimedOut = false;      // this run was killed because the ingest never took its data

        const confirmLive = () => {
            if (liveConfirmed) return;
            if (session.process !== proc || session.status !== 'starting') return;
            liveConfirmed = true;
            session.liveConfirmedThisRun = true;
            session.everLive = true;         // this destination CAN accept our stream → not a dead endpoint
            session.rapidCrashCount = 0;
            // A confirmed-live restream is definitively healthy — lift any stale failure cooldown
            // immediately (don't wait for the stable timer), so a brief earlier blip can't leave a
            // working destination showing "paused / failed". Not awaited: the state flips now, so an
            // exit that lands while the write is in flight still ends the run (idle/error), not live.
            require('../db/database').clearRestreamDestinationCooldown(session.destId).catch(() => {});

            session.status = 'live';
            session.liveAt = Date.now();
            session.lastError = null;
            this.emit('status-change', {
                streamId: session.streamId, destId: session.destId, status: 'live', attempt: session.attempt,
            });

            // Reset backoff after stable period
            session.stableTimer = setTimeout(async () => {
                if (session.process === proc && session.status === 'live') {
                    session.restartAttempts = 0;
                    session.restartDelay = RESTART_BASE_DELAY;
                    session.rapidCrashCount = 0;
                    // Successfully stayed live → destination is healthy again; lift any cooldown.
                    try { await require('../db/database').clearRestreamDestinationCooldown(session.destId); } catch { /* */ }
                    console.log(`[Restream] Session ${session.key} stable — reset backoff`);
                }
            }, STABLE_THRESHOLD_MS);
        };

        proc.stderr.on('data', (data) => {
            const chunk = data.toString();
            stderrBuf += chunk;
            if (stderrBuf.length > 4096) stderrBuf = stderrBuf.slice(-4096);
        });

        // Progress blocks: one key=value per line, terminated by `progress=continue|end`.
        let progressBuf = '';
        let progressSeenAt = 0;
        proc.stdout.on('data', (data) => {
            progressBuf += data.toString();
            if (progressBuf.length > 8192) progressBuf = progressBuf.slice(-8192);
            let nl;
            const cur = session.progress || {};
            while ((nl = progressBuf.indexOf('\n')) >= 0) {
                const line = progressBuf.slice(0, nl).trim(); progressBuf = progressBuf.slice(nl + 1);
                const eq = line.indexOf('='); if (eq <= 0) continue;
                const k = line.slice(0, eq), v = line.slice(eq + 1).trim();
                if (k === 'frame') cur.frame = +v || 0;
                else if (k === 'fps') cur.fps = +v || 0;
                else if (k === 'bitrate') cur.bitrate_kbps = v.endsWith('kbits/s') ? +parseFloat(v) || 0 : null;
                else if (k === 'speed') cur.speed = v === 'N/A' ? null : +parseFloat(v) || 0;
                else if (k === 'drop_frames') cur.dropped = +v || 0;
                else if (k === 'out_time_us' || k === 'out_time_ms') cur.out_ms = Math.round((+v || 0) / 1000);
                else if (k === 'progress') {
                    progressSeenAt = Date.now();
                    cur.at = progressSeenAt;
                    session.progress = cur;
                    // Frames (or, for a codec copy, output time) advancing means the ingest is taking data.
                    if (!liveConfirmed && ((cur.frame || 0) > 0 || (cur.out_ms || 0) > 0)) confirmLive();
                }
            }
        });

        proc.on('error', (err) => {
            const current = session.process === proc;
            this._disposeTransientSessionState(session, proc);
            console.error(`[Restream] FFmpeg spawn error for ${session.key}:`, err.message);
            if (!current) return; // killed on purpose or replaced: whoever did that owns the restart
            session.lastError = err.message;
            session.status = 'error';
            this.emit('status-change', {
                streamId: session.streamId, destId: session.destId,
                status: 'error', error: restreamIssues.safeText(restreamIssues.fromStored(err.message, session.destination?.platform)), attempt: session.attempt,
            });
            this._scheduleRestart(session).catch((e) => console.warn('[Restream] restart scheduling failed:', e && e.message));
        });

        proc.on('close', (code) => {
            // A run killed on purpose (_killProcess clears session.process first) or replaced by a newer one is not
            // this session's failure: whoever stopped it scheduled what comes next. Restarting here too queued a second
            // restart, and two FFmpeg ended up on one stream key.
            const current = session.process === proc;
            this._disposeTransientSessionState(session, proc);
            if (session.status === 'stopped') return; // intentional stop
            if (!current) {
                console.log(`[Restream] FFmpeg exited for ${session.key} (stopped for a restart): code=${code}`);
                return;
            }

            const duration = Date.now() - (session.startedAt || Date.now());
            // ffmpeg names the output URL in its errors ("Error opening output rtmps://…/app/<key>"): keys never reach a log.
            const lastLines = require('../utils/redact').redactUrl(stderrBuf.split('\n').filter(Boolean).slice(-5).join(' | '));
            console.log(`[Restream] FFmpeg exited for ${session.key}: code=${code}, ran ${(duration / 1000).toFixed(1)}s`);
            if (lastLines) console.log(`[Restream]   stderr: ${lastLines.slice(0, 300)}`);

            if (code === 0 && !ackTimedOut) {
                session.status = 'idle';
                this.emit('status-change', {
                    streamId: session.streamId, destId: session.destId, status: 'idle', attempt: session.attempt,
                });
            } else {
                // A run killed because the ingest never took its data exits 0, like a clean end. That is a failure,
                // not an idle restream: both outputs of stream 3400 went idle that way on 2026-12-17 and never came
                // back while the stream was still live. Its message is already set; a real crash gets the friendly one.
                if (!ackTimedOut) {
                    session.lastErrorRaw = lastLines || `FFmpeg exit code ${code}`;
                    session.lastError = RestreamManager.friendlyFfmpegError(session.lastErrorRaw, session.destination?.platform);
                }
                session.status = 'error';
                this.emit('status-change', {
                    streamId: session.streamId, destId: session.destId,
                    status: 'error', error: restreamIssues.safeText(restreamIssues.fromStored(session.lastError, session.destination?.platform)), attempt: session.attempt,
                });
                this._scheduleRestart(session).catch((e) => console.warn('[Restream] restart scheduling failed:', e && e.message));
            }
        });

        // No progress at all within the ACK window means the output never opened (an ingest that
        // accepts the TCP connection and then sits on the handshake, a key that is silently
        // ignored): kill this run so the restart/back-off machinery — and the dashboard — see a
        // real error instead of a "Starting…" that never ends.
        setTimeout(async () => {
            if (liveConfirmed || session.process !== proc || session.status !== 'starting') return;
            if (progressSeenAt) { confirmLive(); return; }      // progress arrived but no frames yet: treat as connected
            ackTimedOut = true;
            session.lastErrorRaw = require('../utils/redact').redactUrl(stderrBuf.split('\n').filter(Boolean).slice(-3).join(' | ')) || 'no output progress';
            session.lastError = `No response from the ingest within ${LIVE_ACK_TIMEOUT_MS / 1000}s — ${RestreamManager.friendlyFfmpegError(session.lastErrorRaw, session.destination?.platform)}`;
            console.warn(`[Restream] ${session.key}: ${session.lastError}`);
            this._kill(proc);
        }, LIVE_ACK_TIMEOUT_MS).unref?.();
        if (adopted?.sending) confirmLive();
    }

    /**
     * Schedule a restart with exponential backoff.
     */
    async _scheduleRestart(session, { sourceChange = false } = {}) {
        if (session.status === 'stopped') return;
        if (sourceChange) {
            // The source changed under the output, so the run that just ended says nothing about the destination:
            // it must not count as a crash (the rapid-crash rule doubled the wait to 10 s on every video-first
            // start — stream 3407, 2026-12-16) nor toward the circuit breaker, and it goes out in a fraction of a
            // second. A restart already waiting on a back-off is replaced, never joined.
            if (session.restartTimer) { clearTimeout(session.restartTimer); session.restartTimer = null; }
            session.restartAttempts = 0;
            session.restartDelay = RESTART_BASE_DELAY;
            session.rapidCrashCount = 0;
            const delay = this.timings.sourceRestartMs;
            console.log(`[Restream] Scheduling restart for ${session.key} in ${(delay / 1000).toFixed(1)}s (source changed)`);
            session.nextRestartAt = Date.now() + delay;
            session.restartTimer = setTimeout(() => {
                this._runRestart(session).catch((e) => console.warn('[Restream] restart failed:', e && e.message));
            }, delay);
            return;
        }
        // One pending restart per session: a second timer would start a second FFmpeg alongside the first.
        if (session.restartTimer) return;

        // Stop this session. Only persist a destination-level cooldown when the destination is
        // genuinely dead (never once accepted our stream this session) — otherwise a healthy but
        // flappy restream would get falsely "paused".
        const _circuitBreak = async (reason, { cooldown } = {}) => {
            session.status = 'failed';
            let cooldownMinutes = null;
            const diagnostic = restreamIssues.fromStored(session.lastError || reason, session.destination?.platform);
            if (cooldown) {
                try { cooldownMinutes = (await require('../db/database').markRestreamDestinationFailure(session.destId, restreamIssues.toStored(diagnostic)))?.cooldownMinutes; } catch { /* */ }
            }
            this.emit('status-change', { streamId: session.streamId, destId: session.destId, status: 'failed', error: restreamIssues.safeText(diagnostic), cooldownMinutes });
            console.warn(`[Restream] ${session.key} stopped (${reason})${cooldownMinutes ? ` — cooling down destination ${cooldownMinutes}m` : ''}`);
        };

        if (session.restartAttempts >= MAX_RESTART_ATTEMPTS) {
            // Cool the destination down only if it never worked this session (a dead endpoint).
            await _circuitBreak(`max restart attempts (${MAX_RESTART_ATTEMPTS})`, { cooldown: !session.everLive });
            return;
        }

        // Rapid-crash detection: FFmpeg died within 5s. This only signals a broken DESTINATION when
        // the run never confirmed live — a run that went live and then dropped ("End of file") is a
        // transient disconnect on a working ingest, NOT a connection failure, so it must never count
        // toward the circuit breaker (that was falsely pausing live Twitch/Kick restreams).
        const runtime = Date.now() - (session.startedAt || Date.now());
        // A start that never got as far as spawning FFmpeg (no broadcaster, no producer yet, the SFU refused the
        // consumers) is not a crash of FFmpeg and says nothing about the destination: it is retried on the normal
        // schedule, with no doubling and no circuit breaker.
        if (!session.noSpawnThisAttempt && !session.liveConfirmedThisRun && runtime < RAPID_CRASH_THRESHOLD_MS) {
            session.rapidCrashCount = (session.rapidCrashCount || 0) + 1;
            session.restartDelay = Math.min(session.restartDelay * 2, RESTART_MAX_DELAY);
        } else {
            session.rapidCrashCount = 0; // went live, or ran a while → not a persistent connect failure
        }
        // Repeated failures to EVER connect = the destination is genuinely broken (bad key, a
        // platform strike, ingest rejecting us). Cool it down across future go-lives so we stop
        // hammering it. Guarded by !everLive so a destination that has worked is never cooled down.
        if ((session.rapidCrashCount || 0) >= RAPID_CRASH_GIVEUP && !session.everLive) {
            await _circuitBreak(`${session.rapidCrashCount} rapid crashes without ever going live`, { cooldown: true });
            return;
        }

        const delay = session.restartDelay;
        session.restartDelay = Math.min(session.restartDelay * 1.5, RESTART_MAX_DELAY);
        session.restartAttempts++;

        console.log(`[Restream] Scheduling restart for ${session.key} in ${(delay / 1000).toFixed(1)}s (attempt ${session.restartAttempts}/${MAX_RESTART_ATTEMPTS}, ran ${(runtime / 1000).toFixed(1)}s)`);
        session.nextRestartAt = Date.now() + delay;

        session.restartTimer = setTimeout(() => {
            this._runRestart(session).catch((e) => console.warn('[Restream] restart failed:', e && e.message));
        }, delay);
    }

    /**
     * Resolve once an FFmpeg this session replaced has really exited, or after `exitWaitMs` (SIGKILL follows 5 s
     * after the SIGTERM). Two FFmpeg on one stream key make the platform refuse both, so the next run waits for the
     * old one instead of racing it — normally a few milliseconds.
     */
    _waitForExit(proc) {
        if (!proc || proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
        return new Promise((resolve) => {
            const done = () => {
                clearTimeout(timer);
                proc.removeListener('exit', done);
                proc.removeListener('close', done);
                resolve();
            };
            // The timeout is only a permission to SIGKILL: it does not resolve this promise. A replacement stays
            // pending until the old process has really exited, so two FFmpeg can never own one destination.
            const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* gone */ } }, this.timings.exitWaitMs);
            timer.unref?.();
            proc.once('exit', done);
            proc.once('close', done);
        });
    }

    /**
     * The restart itself: the destination and the stream are looked at again, then the right start runs. A stop
     * that lands while the database answers must end here — otherwise the session would be started again after the
     * user (or the end of the stream) stopped it, leaving an output nobody knows about.
     */
    async _runRestart(session) {
        session.restartTimer = null;
        session.nextRestartAt = null;
        if (!this._isCurrent(session)) return;

        // Lazy-require db to avoid circular dependency at module load
        const db = require('../db/database');

        // Re-check destination still exists and is enabled
        const dest = await db.getRestreamDestinationById(session.destId);
        if (!dest || !dest.enabled) {
            console.log(`[Restream] Destination ${session.destId} disabled/deleted — not restarting`);
            this._cleanup(session.key);
            return;
        }

        // Re-check stream is still live
        const stream = await db.getStreamById(session.streamId);
        if (!stream?.is_live) {
            console.log(`[Restream] Stream ${session.streamId} no longer live — not restarting`);
            this._cleanup(session.key);
            return;
        }

        const destUrl = this._buildDestUrl(dest);
        if (!destUrl) return;
        // The snapshot must name the output actually (re)started below (review, 12-20): a destination
        // edited or re-keyed while the session was down binds by this row at restart, never the stale one.
        session.destination = dest;

        // One output per destination: the run this one replaces has to be gone before the next one connects, and a
        // stop can have landed while the database answered or while that run was ending. A crash path may still hold
        // the old process in session.process; stop it and wait there too rather than racing a second FFmpeg.
        if (session.process) {
            const old = session.process;
            try { old.stdin?.end(); } catch {}
            this._kill(old);
            await this._waitForExit(old);
            if (session.process === old) session.process = null;
        }
        await this._waitForExit(session.replaced);
        session.replaced = null;
        if (!this._isCurrent(session)) return;

        session.status = 'starting';
        this._newAttempt(session);
        this.emit('status-change', {
            streamId: session.streamId, destId: session.destId, status: 'starting', attempt: session.attempt,
        });

        if (session.streamInfo.protocol === 'rtmp') {
            this._startRtmpRestream(session, session.streamInfo.streamKey, destUrl);
        } else if (session.streamInfo.protocol === 'jsmpeg') {
            this._startJsmpegRestream(session, session.streamInfo.streamKey, destUrl);
        } else if (session.streamInfo.protocol === 'webrtc') {
            this._startWebrtcRestream(session, destUrl).catch(err => {
                console.warn(`[Restream] WebRTC restart failed for ${session.key}:`, err.message);
                session.lastError = err.message;
                session.status = 'error';
                this._scheduleRestart(session).catch((e) => console.warn('[Restream] restart scheduling failed:', e && e.message));
            });
        }
    }

    /**
     * Stop a specific restream.
     */
    stopRestream(streamId, destId) {
        const key = this._key(streamId, destId);
        this._dropUndecided(key);
        // A Start request for this destination still on its way to startRestream is cancelled too.
        if (this._openTickets > 0) this._destStops.set(Number(destId), ++this._actionSeq);
        const cancelled = this._cancelPendingStart(key);
        const session = this.sessions.get(key);
        if (!session) {
            if (cancelled) this.emit('status-change', { streamId, destId, status: 'idle' });
            return;
        }

        if (['kick', 'youtube', 'twitch'].includes(session.destination?.platform)) {
            const last = this._viewerCountCache.get(destId)?.provider;
            const previous = last && Number(last.streamId) === Number(streamId)
                ? { id: last.id, start: last.start } : session.viewerReplacement?.previous;
            this._stoppedViewerOutputs.set(key, { streamId, previous });
        }
        session.status = 'stopped';
        this._killProcess(session);
        this._cleanup(key);
        this.emit('status-change', { streamId, destId, status: 'idle' });
    }

    /**
     * Stop all restreams for a stream. `lost`: its source went without an end (an encoder's socket gone without a
     * goodbye, a stall Live gives up on): the feed to OpenRestream is let go without an end, so it holds (live-feed.js).
     */
    stopAllForStream(streamId, { lost = false } = {}) {
        for (const [key, stop] of this._stoppedViewerOutputs) {
            if (Number(stop.streamId) === Number(streamId)) this._stoppedViewerOutputs.delete(key);
        }
        // The stream ended: starts still preparing for it, and any auto-start or resume still walking its
        // destinations, start nothing more; nor does a Start request still on its way to startRestream.
        if (this._openTickets > 0) this._streamEnds.set(Number(streamId), ++this._actionSeq);
        for (const run of this._streamRuns.get(streamId) || []) run.cancelled = true;
        this._streamRuns.delete(streamId);
        const feed = require('../openre/live-feed');
        (lost ? feed.release(streamId) : feed.stop(streamId)).catch((err) => console.warn(`[Restream] feed stop for stream ${streamId} failed:`, err.message));
        let cancelled = 0;
        for (const [key, token] of [...this._startTokens]) {
            if (token.streamId === streamId && this._cancelPendingStart(key)) cancelled++;
        }
        for (const key of [...this._undecided.keys()]) if (Number(key.split(':')[0]) === Number(streamId)) this._dropUndecided(key);
        const stopped = [];
        for (const [key, session] of this.sessions) {
            if (session.streamId === streamId) {
                session.status = 'stopped';
                this._killProcess(session);
                stopped.push(key);
            }
        }
        for (const key of stopped) {
            const session = this.sessions.get(key);
            if (session) this.clearDestinationViewerCount(session.destId, session.streamId, { keepSubtotal: true });
            this.sessions.delete(key);
        }
        if (stopped.length > 0 || cancelled > 0) {
            console.log(`[Restream] Stopped ${stopped.length} restream(s) for stream ${streamId}${cancelled ? `, cancelled ${cancelled} starting` : ''}`);
            this.emit('status-change', { streamId, destId: null, status: 'idle' });
        }
    }

    /**
     * Kill the FFmpeg process and clean up timers/taps.
     */
    _killProcess(session) {
        if (session.restartTimer) { clearTimeout(session.restartTimer); session.restartTimer = null; }
        if (session.stableTimer) { clearTimeout(session.stableTimer); session.stableTimer = null; }
        if (session.sourceTimer) { clearInterval(session.sourceTimer); session.sourceTimer = null; }
        if (session.dataTapCleanup) { session.dataTapCleanup(); session.dataTapCleanup = null; }
        if (session.process) {
            try { session.process.stdin?.end(); } catch {}
            this._kill(session.process);
            // Force kill after 5s if SIGTERM doesn't work
            const proc = session.process;
            setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} }, 5000);
            session.process = null;
            session.replaced = proc;      // the next run waits for this one to be gone before it connects
        }
    }

    /** SIGTERM to a run. A media plane's run while the plane is not attached is stopped at the next attach (adoptPlaneRestreams). */
    _kill(proc) {
        if (proc instanceof RemoteProcess && proc.closed) this._planeStops.add(proc.id);
        try { proc.kill('SIGTERM'); } catch { /* gone */ }
    }

    /**
     * Clear per-run resources after an FFmpeg exit/error without removing the session.
     * This prevents stale stable timers, leaked JSMPEG taps, and leaked WebRTC
     * PlainRtpTransport consumers from surviving into restart attempts.
     */
    _disposeTransientSessionState(session, proc = null) {
        if (session.stableTimer) {
            clearTimeout(session.stableTimer);
            session.stableTimer = null;
        }

        if (proc && session.process && session.process !== proc) return;

        if (session.dataTapCleanup) {
            try { session.dataTapCleanup(); } catch {}
            session.dataTapCleanup = null;
        }

        if (proc) {
            try { proc.stdin?.destroy(); } catch {}
            try { proc.stdout?.destroy(); } catch {}
            try { proc.stderr?.destroy(); } catch {}
        }

        if (!proc || session.process === proc) {
            session.process = null;
        }
    }

    /**
     * Remove session from the map and clean up.
     */
    _cleanup(key) {
        const session = this.sessions.get(key);
        if (session) {
            this._killProcess(session);
            this.clearDestinationViewerCount(session.destId, session.streamId, { keepSubtotal: true });
        }
        this.sessions.delete(key);
    }

    // ── Viewer Count Polling ─────────────────────────────────

    /**
     * Get a cached viewer count for a destination.
     * Returns the count if fresh (<180s), otherwise null.
     */
    getCachedViewerCount(destId) {
        const cached = this._viewerCountCache.get(destId);
        if (!cached || Date.now() - cached.fetchedAt > VIEWER_CACHE_MS) return null;
        return cached.count;
    }

    /**
     * Check if a platform has confirmed the restream is actually live.
     * Returns true/false if we have a recent signal, null if unknown.
     */
    isPlatformLive(destId, { since = null } = {}) {
        const cached = this._viewerCountCache.get(destId);
        if (!cached || Date.now() - cached.fetchedAt > VIEWER_CACHE_MS) return null;
        // A platform answer read before `since` (the current attempt's confirmation) is about an earlier run: it says
        // nothing about this one (nor does one read in the same millisecond). A throttled poll keeps `fetchedAt` fresh,
        // never `liveSampledAt`.
        if (since && !((cached.liveSampledAt || 0) > since)) return null;
        if (cached.platformLive != null) return cached.platformLive;
        return null;
    }

    _viewerGeneration(session) {
        if (!session) return null;
        if (!this._viewerSessions.has(session)) this._viewerSessions.set(session, ++this._nextViewerGeneration);
        return this._viewerSessions.get(session);
    }

    clearDestinationViewerCount(destId, streamId = null, { keepSubtotal = false } = {}) {
        for (const session of this.sessions.values()) {
            if (Number(session.destId) === Number(destId)
                && (streamId == null || Number(session.streamId) === Number(streamId))) this._viewerSessions.delete(session);
        }
        const entry = this._viewerCountCache.get(destId);
        if (streamId == null || Number(entry?.measurement?.streamId) === Number(streamId)) {
            if (keepSubtotal && entry) {
                const { count, fetchedAt, platformLive } = entry;
                this._viewerCountCache.set(destId, { count, fetchedAt, platformLive });
            } else this._viewerCountCache.delete(destId);
        }
        const poll = this._ytLastPoll.get(destId);
        if (streamId == null || Number(poll?.streamId) === Number(streamId)) this._ytLastPoll.delete(destId);
    }

    /**
     * Set the number and its proof together; a late provider response cannot replace the
     * number independently of its evidence. Browser/legacy values are never proof on their own.
     */
    setViewerCount(destId, count, platformLive, sample, { keepLegacy = false, liveSampledAt = null } = {}) {
        const existing = this._viewerCountCache.get(destId);
        if (sample && latestMeasurement(existing?.measurement, sample) !== sample) return false;
        const key = sample && this._key(sample.streamId, destId);
        const session = key && this.sessions.get(key);
        if (sample?.providerRequired) {
            if (!session && (this._stoppedViewerOutputs.has(key)
                || [...this.sessions.values()].some((s) => Number(s.destId) === Number(destId) && s.status !== 'stopped'))) return false;
            // The relay chat connection can outlive a manual output stop. Bind its evidence to
            // the output that owns this stream/destination, not to that long-lived socket alone.
            if (session) sample = { ...sample, sessionKey: key, generation: this._viewerGeneration(session) };
        }
        let provider = existing?.provider;
        let providerStart = timestamp(sample?.providerStart);
        if (sample && provider && (Number(provider.streamId) !== Number(sample.streamId) || provider.destination !== sample.destination)) provider = null;
        if (sample?.providerRequired) {
            // Only a relay event already bound to this provider broadcast may omit its start.
            // A stop can never create or replace that binding.
            const sameProvider = !!sample.providerId && provider && String(sample.providerId) === provider.id;
            if (!Number.isFinite(providerStart) && sameProvider) {
                providerStart = provider.start;
                sample = { ...sample, providerStart };
            }
            const broadcastStart = timestamp(sample.broadcastStartedAt);
            if (!sample.providerId || !Number.isFinite(providerStart)
                || providerStart > (sample.observedAt ?? sample.sampledAt)
                || (Number.isFinite(broadcastStart) ? providerStart < broadcastStart : !sameProvider)
                || (sample.platformLive === false && (!sameProvider || providerStart !== provider.start))) return false;
        }
        if (sample && session?.destination?.platform === 'kick' && session.viewerReplacement
            && (!this._belongsToReplacement(session.viewerReplacement, sample, providerStart)
                || providerStart > (sample.observedAt ?? sample.sampledAt)
                || (sample.platformLive === false && providerStart !== provider?.start))) return false;
        if (sample?.providerId && Number.isFinite(providerStart) && providerStart <= (sample.observedAt ?? sample.sampledAt)
            && typeof sample.platformLive === 'boolean') {
            // A Kick bridge can see a new upstream broadcast while its OpenVibe stream is unchanged.
            // Keep the most recent identifiable broadcast even through incomplete samples.
            // Kick's official response can identify a broadcast only by its start. Once the
            // relay names that same dated broadcast, retain the explicit ID for later sparse events.
            const sameStart = provider?.start === providerStart;
            const datedAlias = sameStart && (provider.idFromStart || sample.providerIdFromStart);
            if (provider && (providerStart < provider.start || (sameStart
                && ((!datedAlias && String(sample.providerId) !== provider.id) || (provider.ended && sample.platformLive))))) return false;
            const keepExplicit = datedAlias && !provider.idFromStart;
            provider = { id: keepExplicit ? provider.id : String(sample.providerId), start: providerStart,
                idFromStart: !keepExplicit && !!sample.providerIdFromStart, ended: !sample.platformLive,
                streamId: sample.streamId, destination: sample.destination };
        }
        const now = Date.now();
        this._viewerCountCache.set(destId, {
            count: keepLegacy ? existing?.count ?? null : viewerCount(count) ?? count,
            fetchedAt: keepLegacy ? existing?.fetchedAt ?? now : now,
            measurement: sample || existing?.measurement,
            // Preserve existing platformLive (and when it was read) if not explicitly provided
            platformLive: platformLive ?? existing?.platformLive ?? null,
            liveSampledAt: platformLive != null ? liveSampledAt ?? now : (existing?.liveSampledAt ?? null),
            provider,
        });
        return true;
    }

    _belongsToReplacement(replacement, reading, start) {
        if (!replacement) return true;
        if (!reading?.providerId || !Number.isFinite(start) || start < replacement.at) return false;
        const previous = replacement.previous;
        if (previous && (String(reading.providerId) === previous.id || start === previous.start)) return false;
        return true;
    }

    /**
     * External (Twitch/Kick/YouTube) viewer counts for one of a user's stream slots:
     * { total, breakdown: [{ platform, name, count, destId, url }] }; count is null when the
     * platform is live but its viewer count is unavailable. Slot-only, like control: a slot
     * counts only its own destinations and no slot (a legacy session) counts only the
     * unbound ones, so one slot's platform viewers never show on another.
     */
    async getExternalViewerCountsForUser(userId, managedStreamId = null, stream = null) {
        const { placeUrl } = require('./viewer-places');
        // Live's rows, or the person's on OpenRestream (kept 15 s: server/openre/destinations.js slotRows).
        const dests = await require('../openre/destinations').slotRows(userId, managedStreamId || null);
        const breakdown = [];
        let total = 0;
        let complete = true;
        for (const d of dests) {
            if (!d.enabled) continue;
            const rawCount = this.getCachedViewerCount(d.id);
            const count = viewerCount(rawCount) ?? (Number.isFinite(rawCount) ? rawCount : null);
            const platformLive = this.isPlatformLive(d.id);
            const place = { platform: d.platform, name: d.name || d.platform, destId: d.id, url: placeUrl(d.platform, d.channel_url) };
            const countIncluded = count != null && platformLive !== false;
            const liveWithoutCount = platformLive === true || (platformLive == null && this._restreamLiveTo(d.id));
            if (stream) {
                const expected = this._restreamLiveTo(d.id, stream.id);
                if (expected || countIncluded || liveWithoutCount) {
                    const sample = this._viewerCountCache.get(d.id)?.measurement;
                    const maxAge = d.platform === 'youtube' ? YOUTUBE_POLL_MS + 60000 : VIEWER_CACHE_MS;
                    const currentSession = !sample?.sessionKey || this._viewerGeneration(this.sessions.get(sample.sessionKey)) === sample.generation;
                    const currentDestination = !!d.channel_url && d.channel_url === sample?.destination;
                    const providerStart = timestamp(sample?.providerStart);
                    const belongs = !!sample?.providerId && providerStart >= timestamp(stream.started_at)
                        && providerStart <= (sample.observedAt ?? sample.sampledAt);
                    const measured = currentSession && currentDestination && isCurrent(sample, stream, maxAge) && (sample.platformLive === false
                        ? !countIncluded && (!sample.providerRequired || belongs)
                        : sample.platformLive === true && belongs && countIncluded
                            && viewerCount(sample.count) != null && viewerCount(sample.count) === count);
                    if (!measured) complete = false;
                }
            }
            if (countIncluded) {
                // A restream nobody watches yet is 0 there, not "no count".
                breakdown.push({ ...place, count });
                total += count;
            } else if (liveWithoutCount) {
                // Live on the platform, which gives no viewer count (YouTube without an API key, Kick without OAuth).
                breakdown.push({ ...place, count: null });
                if (!stream) complete = false;
            }
        }
        return { total, breakdown, complete };
    }

    /** Whether a restream session to this destination is sending now. */
    _restreamLiveTo(destId, streamId) {
        for (const s of this.sessions.values()) {
            if (s.destId !== destId) continue;
            if (streamId == null && s.status === 'live') return true;
            if (Number(s.streamId) === Number(streamId) && (s.status === 'live' || s.status === 'starting')) return true;
        }
        return false;
    }

    async getViewerPollingConfig() {
        const db = require('../db/database');
        const hasKickApi = !!(await db.getSetting('kick_client_id') && await db.getSetting('kick_client_secret'));
        const hasYoutubeApi = !!await db.getSetting('youtube_api_key');
        return {
            kick: {
                serverFetchEnabled: hasKickApi,
            },
            youtube: {
                serverFetchEnabled: hasYoutubeApi,
            },
        };
    }

    /**
     * Start periodic viewer count polling for active restream destinations.
     * Called from server/index.js on startup.
     */
    startViewerCountPolling() {
        if (this._viewerPollTimer) return;
        // Sequential external calls with 8s timeouts each: with several destinations a run can outlast
        // the minute, so it is single-flight and measured from the end of the previous run.
        this._viewerPollTimer = require('../utils/jobs').every('restream-viewer-counts', 60000, () => this._pollViewerCounts().catch((e) => console.warn('[Restream] viewer-count poll failed:', e && e.message)), { initialDelayMs: 5000, jitterMs: 5000 });
    }

    stopViewerCountPolling() {
        if (this._viewerPollTimer) {
            this._viewerPollTimer();   // jobs.every() returns its stop function
            this._viewerPollTimer = null;
        }
    }

    /**
     * Poll viewer counts for all active restream destinations.
     */
    async _pollViewerCounts() {
        const db = require('../db/database');
        const chatRelayService = require('../integrations/chat-relay-service');
        const activeDests = new Map();

        for (const [, session] of this.sessions) {
            if (session.status === 'live' || session.status === 'starting') {
                activeDests.set(session.destId, session);
                // Self-heal: a destination with a currently-live restream must never show a failure
                // cooldown. Clears any stale "paused" state left by an earlier transient blip.
                if (session.status === 'live') {
                    try { await db.clearRestreamDestinationCooldown(session.destId); } catch { /* */ }
                }
            }
        }

        if (activeDests.size === 0) return;

        const pollCfg = await this.getViewerPollingConfig();

        // Get destination details from DB
        for (const [destId, session] of activeDests) {
            try {
                const generation = this._viewerGeneration(session);
                const ownsReading = () => this.sessions.get(session.key) === session
                    && ['live', 'starting'].includes(session.status) && this._viewerGeneration(session) === generation;
                const dest = await db.getRestreamDestinationById(destId);
                if (!dest?.channel_url || dest.enabled === 0 || dest.enabled === false || !ownsReading()) continue;
                const { channel_url: channelUrl, platform, managed_stream_id: slotId, user_id: userId } = dest;
                // When this destination's platform was asked: the answer describes the platform at that moment, so it
                // cannot speak for an attempt confirmed while the request was out (see isPlatformLive's `since`).
                const sampledAt = Date.now();
                let result;
                let count = null;
                let platformLive = null;
                if (dest.platform === 'kick') {
                    // Primary: Kick official API (requires client_id + client_secret)
                    if (pollCfg.kick.serverFetchEnabled) {
                        result = await this._fetchKickViewerCount(dest.channel_url);
                        if (result != null) {
                            count = result.count;
                            platformLive = result.platformLive;
                        }
                    }
                    // Fallback: chat relay Pusher viewer count
                    if (count == null) {
                        count = chatRelayService.getViewerCount(destId, session.streamId, channelUrl);
                        platformLive = chatRelayService.getPlatformLive(destId, session.streamId, channelUrl);
                        if (count != null && platformLive == null) platformLive = true;
                    }
                } else if (dest.platform === 'twitch') {
                    // Twitch Helix API — returns { count, platformLive }
                    result = await this._fetchTwitchViewerCount(dest.channel_url);
                    if (session.viewerReplacement) {
                        const start = timestamp(result?.providerStart);
                        const existing = this._viewerCountCache.get(destId)?.provider;
                        // Only the replacement's first identified broadcast may establish proof.
                        // Helix's ordinary empty response can confirm the channel going offline
                        // once that broadcast is known, but not offer a zero while it is unbound.
                        const confirmedOffline = !result?.providerId && result?.measuredLive === false
                            && existing?.streamId === session.streamId && existing.destination === channelUrl
                            && this._belongsToReplacement(session.viewerReplacement, { providerId: existing.id }, existing.start);
                        if (!confirmedOffline && (!this._belongsToReplacement(session.viewerReplacement, result, start)
                            || start > Date.now() || result?.platformLive !== true || viewerCount(result?.count) == null)) continue;
                    }
                    if (result != null) {
                        count = result.count;
                        platformLive = result.platformLive;
                    }
                } else if (dest.platform === 'youtube') {
                    // YouTube API quota is precious (10k units/day). Poll at most every
                    // 5 min per destination; between polls the cached count persists.
                    if (pollCfg.youtube.serverFetchEnabled) {
                        const lastPoll = this._ytLastPoll.get(destId);
                        if (lastPoll?.generation !== generation || lastPoll.destination !== dest.channel_url || sampledAt - lastPoll.at >= YOUTUBE_POLL_MS) {
                            this._ytLastPoll.set(destId, { generation, streamId: session.streamId, destination: dest.channel_url, at: sampledAt });
                            const stream = await db.getStreamById(session.streamId);
                            if (!ownsReading()) continue;
                            result = await this._fetchYouTubeViewerCount(channelUrl, session.streamId, stream?.started_at, generation, session.viewerReplacement);
                            if (result != null) {
                                count = result.count;
                                platformLive = result.platformLive;
                            }
                        } else {
                            // Throttled: the last answer stands until the next poll. Without this it went stale after
                            // 180 s (getCachedViewerCount), so YouTube's count dropped out for 2 of every 5 minutes.
                            const last = this._viewerCountCache.get(destId);
                            if (last) last.fetchedAt = Date.now();
                        }
                    }
                }

                // A settings edit can leave a session running. Check both its generation
                // (including a move away and back) and the current saved configuration.
                if (!ownsReading()) continue;
                const current = await db.getRestreamDestinationById(destId);
                if (!ownsReading() || !current || current.enabled === 0 || current.enabled === false
                    || current.channel_url !== channelUrl || current.platform !== platform
                    || current.managed_stream_id !== slotId || current.user_id !== userId) continue;
                const existing = this._viewerCountCache.get(destId);
                const saved = existing?.measurement;
                // An old relay subtotal cannot replace a more recent official or Pusher reading.
                // Once its evidence expires the fallback number can still be shown, unverified.
                if (platform === 'kick' && result == null && saved?.streamId === session.streamId
                    && saved.destination === channelUrl && Date.now() - saved.sampledAt <= VIEWER_CACHE_MS
                    && (saved.platformLive === false || (saved.platformLive === true && viewerCount(saved.count) != null
                        && viewerCount(saved.count) === viewerCount(existing.count)))) continue;
                // Kick's relay records measurements on arrival. Reading its retained value adds no evidence.
                const sample = result !== undefined && !result?.retained && (dest.platform !== 'kick' || result != null) ? {
                    streamId: session.streamId,
                    sampledAt,
                    observedAt: Date.now(),
                    sessionKey: session.key,
                    generation,
                    destination: dest.channel_url,
                    providerId: result?.providerId,
                    providerIdFromStart: result?.providerIdFromStart,
                    providerStart: result?.providerStart,
                    count: result && (Object.hasOwn(result, 'measuredCount') ? result.measuredCount : result.count),
                    platformLive: result && (Object.hasOwn(result, 'measuredLive') ? result.measuredLive : result.platformLive),
                } : null;
                if (count != null || platformLive != null) {
                    this.setViewerCount(destId, count ?? existing?.count ?? null, platformLive, sample, { liveSampledAt: sampledAt });
                } else if (sample || !existing) {
                    this.setViewerCount(destId, null, null, sample, { keepLegacy: true });
                }
            } catch (e) {
                // Silent — don't spam logs for polling failures
            }
        }

        // Don't discard an output that started while a different provider was responding.
        const stillActive = new Set([...this.sessions.values()].filter(s => ['live', 'starting'].includes(s.status)).map(s => s.destId));
        for (const destId of this._viewerCountCache.keys()) {
            if (!stillActive.has(destId)) this._viewerCountCache.delete(destId);
        }
        for (const destId of this._ytLastPoll.keys()) {
            if (!stillActive.has(destId)) this._ytLastPoll.delete(destId);
        }
    }

    /**
     * Get a Kick App Access Token via Client Credentials grant.
     * Uses the official Kick Developer API (https://docs.kick.com).
     * Caches the token and refreshes 5 minutes before expiry.
     * @returns {Promise<{accessToken: string}|null>}
     */
    async _getKickToken() {
        const db = require('../db/database');
        const clientId = await db.getSetting('kick_client_id');
        const clientSecret = await db.getSetting('kick_client_secret');
        if (!clientId || !clientSecret) return null;

        // Return cached token if still valid (5 min buffer)
        if (this._kickToken && Date.now() < this._kickTokenExpiry - 300000) {
            return { accessToken: this._kickToken };
        }

        const https = require('https');
        return new Promise((resolve) => {
            const body = `client_id=${encodeURIComponent(clientId)}&client_secret=${encodeURIComponent(clientSecret)}&grant_type=client_credentials`;
            const req = https.request('https://id.kick.com/oauth/token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) },
                timeout: 8000,
            }, (res) => {
                let data = '';
                res.on('data', (chunk) => data += chunk);
                res.on('end', () => {
                    if (res.statusCode !== 200) {
                        console.warn(`[Restream] Kick token request failed: HTTP ${res.statusCode}`);
                        return resolve(null);
                    }
                    try {
                        const parsed = JSON.parse(data);
                        if (parsed.access_token) {
                            this._kickToken = parsed.access_token;
                            this._kickTokenExpiry = Date.now() + (parsed.expires_in || 7200) * 1000;
                            resolve({ accessToken: parsed.access_token });
                        } else {
                            resolve(null);
                        }
                    } catch { resolve(null); }
                });
            });
            req.on('error', () => resolve(null));
            req.on('timeout', () => { req.destroy(); resolve(null); });
            req.write(body);
            req.end();
        });
    }

    /**
     * Fetch viewer count from the official Kick API.
     * GET https://api.kick.com/public/v1/channels?slug[]={slug}
     * @param {string} channelUrl - e.g. https://kick.com/OpenVibe.Live?chatroom=123
     * @returns {Promise<{count: number, platformLive: boolean}|null>}
     */
    async _fetchKickViewerCount(channelUrl) {
        const https = require('https');
        try {
            const url = new URL(channelUrl);
            const slug = url.pathname.split('/').filter(Boolean)[0];
            if (!slug) return null;

            const auth = await this._getKickToken();
            if (!auth) return null;

            return new Promise((resolve) => {
                const reqUrl = `https://api.kick.com/public/v1/channels?slug[]=${encodeURIComponent(slug)}`;
                const req = https.get(reqUrl, {
                    headers: {
                        'Authorization': `Bearer ${auth.accessToken}`,
                        'Accept': 'application/json',
                    },
                    timeout: 8000,
                }, (res) => {
                    let data = '';
                    res.on('data', (chunk) => data += chunk);
                    res.on('end', () => {
                        if (res.statusCode === 401) {
                            // Token expired — clear cache so next poll refreshes
                            this._kickToken = null;
                            this._kickTokenExpiry = 0;
                            return resolve(null);
                        }
                        if (res.statusCode >= 400) return resolve(null);
                        try {
                            const parsed = JSON.parse(data);
                            const channel = parsed?.data?.[0];
                            if (channel?.stream) {
                                const isLive = channel.stream.is_live === true;
                                const viewers = typeof channel.stream.viewer_count === 'number' ? channel.stream.viewer_count : 0;
                                resolve({ count: isLive ? viewers : 0, platformLive: isLive,
                                    measuredCount: channel.stream.viewer_count, measuredLive: channel.stream.is_live,
                                    providerId: channel.stream.id || channel.stream.start_time,
                                    providerIdFromStart: !channel.stream.id, providerStart: channel.stream.start_time });
                            } else {
                                // Preserve the display fallback. Missing channel data cannot confirm it.
                                resolve({ count: 0, platformLive: false, measuredCount: null, measuredLive: null });
                            }
                        } catch { resolve(null); }
                    });
                });
                req.on('error', () => resolve(null));
                req.on('timeout', () => { req.destroy(); resolve(null); });
            });
        } catch {
            return null;
        }
    }

    /**
     * Get a Twitch App Access Token via Client Credentials grant.
     * Caches the token and refreshes 5 minutes before expiry.
     * @returns {Promise<{accessToken: string, clientId: string}|null>}
     */
    async _getTwitchToken() {
        const db = require('../db/database');
        const clientId = await db.getSetting('twitch_client_id');
        const clientSecret = await db.getSetting('twitch_client_secret');
        if (!clientId || !clientSecret) return null;

        // Return cached token if still valid (5 min buffer)
        if (this._twitchToken && Date.now() < this._twitchTokenExpiry - 300000) {
            return { accessToken: this._twitchToken, clientId };
        }

        const https = require('https');
        return new Promise((resolve) => {
            const body = `client_id=${encodeURIComponent(clientId)}&client_secret=${encodeURIComponent(clientSecret)}&grant_type=client_credentials`;
            const req = https.request('https://id.twitch.tv/oauth2/token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) },
                timeout: 8000,
            }, (res) => {
                let data = '';
                res.on('data', (chunk) => data += chunk);
                res.on('end', () => {
                    if (res.statusCode !== 200) {
                        console.warn(`[Restream] Twitch token request failed: HTTP ${res.statusCode}`);
                        return resolve(null);
                    }
                    try {
                        const parsed = JSON.parse(data);
                        if (parsed.access_token) {
                            this._twitchToken = parsed.access_token;
                            this._twitchTokenExpiry = Date.now() + (parsed.expires_in || 3600) * 1000;
                            resolve({ accessToken: parsed.access_token, clientId });
                        } else {
                            resolve(null);
                        }
                    } catch { resolve(null); }
                });
            });
            req.on('error', () => resolve(null));
            req.on('timeout', () => { req.destroy(); resolve(null); });
            req.write(body);
            req.end();
        });
    }

    /**
     * Fetch viewer count from Twitch Helix API.
     * @param {string} channelUrl - e.g. https://twitch.tv/OpenVibeLive
     * @returns {Promise<number|null>}
     */
    async _fetchTwitchViewerCount(channelUrl) {
        const https = require('https');
        try {
            const url = new URL(channelUrl);
            const login = url.pathname.split('/').filter(Boolean)[0];
            if (!login) return null;

            const auth = await this._getTwitchToken();
            if (!auth) return null;

            return new Promise((resolve) => {
                const req = https.get(`https://api.twitch.tv/helix/streams?user_login=${encodeURIComponent(login.toLowerCase())}`, {
                    headers: {
                        'Authorization': `Bearer ${auth.accessToken}`,
                        'Client-Id': auth.clientId,
                        'Accept': 'application/json',
                    },
                    timeout: 8000,
                }, (res) => {
                    let data = '';
                    res.on('data', (chunk) => data += chunk);
                    res.on('end', () => {
                        if (res.statusCode === 401) {
                            // Token expired — clear cache so next poll refreshes
                            this._twitchToken = null;
                            this._twitchTokenExpiry = 0;
                            return resolve(null);
                        }
                        if (res.statusCode >= 400) return resolve(null);
                        try {
                            const parsed = JSON.parse(data);
                            const stream = parsed?.data?.[0];
                            if (stream && typeof stream.viewer_count === 'number') {
                                resolve({ count: stream.viewer_count, platformLive: true, providerId: stream.id, providerStart: stream.started_at });
                            } else {
                                resolve({ count: 0, platformLive: false, measuredCount: stream?.viewer_count,
                                    providerId: stream?.id, providerStart: stream?.started_at,
                                    measuredLive: stream ? true : (Array.isArray(parsed?.data) && parsed.data.length === 0 ? false : null) });
                            }
                        } catch { resolve(null); }
                    });
                });
                req.on('error', () => resolve(null));
                req.on('timeout', () => { req.destroy(); resolve(null); });
            });
        } catch {
            return null;
        }
    }

    /**
     * Fetch YouTube live viewer count using the YouTube Data API v3.
     * Requires 'youtube_api_key' in site settings.
     * Extracts channel handle or ID from channel URL, searches for live broadcasts,
     * and reads concurrentViewers from liveStreamingDetails.
     */
    async _fetchYouTubeViewerCount(channelUrl, streamId, streamStartedAt, generation = null, replacement = null) {
        const db = require('../db/database');
        try {
            const apiKey = await db.getSetting('youtube_api_key');
            if (!apiKey) return null;

            // Extract channel identifier from URL
            const url = new URL(channelUrl);
            const parts = url.pathname.split('/').filter(Boolean);
            let channelId = null;

            // youtube.com/channel/UC... → direct channel ID
            if (parts[0] === 'channel' && parts[1]) {
                channelId = parts[1];
            } else {
                // youtube.com/@handle or youtube.com/c/name → resolve to channel ID (cached)
                const handle = parts[0]?.startsWith('@') ? parts[0] : parts[1] || parts[0];
                if (!handle) return null;
                channelId = await this._resolveYouTubeChannelId(apiKey, handle);
                if (!channelId) return null;
            }

            // The YouTube search endpoint costs 100 quota units per call — polling it
            // every minute exhausts the entire 10k/day project quota within an hour,
            // which then 403s the go-live broadcast bind and breaks auto-start. So we
            // find the live videoId with ONE search, cache it for this destination session,
            // and poll cheap videos.list (1 unit) for the concurrent-viewer count.
            this._ytLiveVideo = this._ytLiveVideo || new Map();
            const now = Date.now();
            const key = JSON.stringify([channelId, streamId, generation]);
            const entry = this._ytLiveVideo.get(key);
            const current = (reading) => {
                const start = timestamp(reading?.providerStart);
                return reading?.platformLive && start >= timestamp(streamStartedAt) && start <= Date.now()
                    && this._belongsToReplacement(replacement, reading, start);
            };
            const unknown = { count: 0, platformLive: false, measuredLive: null, measuredCount: null };
            if (entry?.videoId) {
                const reading = await this._fetchYouTubeVideoViewers(apiKey, entry.videoId);
                if (current(reading)) return reading;
                // The pinned video ended or ceased to match. Re-enter discovery without
                // spending another 100 units inside this broadcast's existing cooldown.
                delete entry.videoId;
                // An old video's end does not prove there isn't a replacement on this channel.
                entry.fallback = { ...(reading || unknown), measuredLive: null };
                return entry.fallback;
            }
            if (entry && now < entry.retryAt) return { ...(entry.fallback || unknown), retained: true };
            for (const [cachedKey, cached] of this._ytLiveVideo) {
                if (cachedKey !== key && now - cached.searchedAt >= YOUTUBE_SEARCH_MAX_MS) this._ytLiveVideo.delete(cachedKey);
            }

            const ids = await this._searchYouTubeLiveVideoIds(apiKey, channelId);
            const reads = ids?.length ? await this._fetchYouTubeVideoViewers(apiKey, ids) : null;
            const readings = Array.isArray(reads) ? reads : [];
            const fresh = readings.filter(current).sort((a, b) => timestamp(b.providerStart) - timestamp(a.providerStart))[0];
            const wait = fresh ? YOUTUBE_SEARCH_MIN_MS : Math.min(YOUTUBE_SEARCH_MAX_MS, (entry?.wait || YOUTUBE_SEARCH_MIN_MS / 2) * 2);
            // A still-listed previous output can remain an explicitly unverified subtotal,
            // but must never become the pinned video or supply this generation's evidence.
            const old = readings.find((one) => one.platformLive);
            const fallback = fresh || (old ? { ...old, measuredLive: null, measuredCount: null } : {
                ...unknown, measuredLive: Array.isArray(ids) && ids.length === 0 ? false : null,
            });
            this._ytLiveVideo.set(key, { videoId: fresh?.providerId, searchedAt: now, retryAt: now + wait, wait, fallback });
            return fallback;
        } catch {
            return null;
        }
    }

    /** Find a bounded set of live candidates in one 100-unit search. */
    async _searchYouTubeLiveVideoIds(apiKey, channelId) {
        const https = require('https');
        return new Promise((resolve) => {
            const searchUrl = `https://www.googleapis.com/youtube/v3/search?part=id&channelId=${encodeURIComponent(channelId)}&type=video&eventType=live&order=date&maxResults=5&key=${encodeURIComponent(apiKey)}`;
            const req = https.get(searchUrl, { timeout: 8000 }, (res) => {
                let data = '';
                res.on('data', (chunk) => data += chunk);
                res.on('end', () => {
                    if (res.statusCode >= 400) return resolve(null);
                    try {
                        const items = JSON.parse(data)?.items;
                        if (!Array.isArray(items)) return resolve(null);
                        const ids = [...new Set(items.slice(0, 5).map((item) => item?.id?.videoId)
                            .filter((id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id)))];
                        return resolve(items.length && !ids.length ? null : ids);
                    }
                    catch { resolve(null); }
                });
            });
            req.on('error', () => resolve(null));
            req.on('timeout', () => { req.destroy(); resolve(null); });
        });
    }

    /**
     * Resolve a YouTube handle/username to a channel ID, cached (a channel's ID never
     * changes). Uses channels?forHandle / forUsername — 1 quota unit each — instead of
     * search (100 units), and never falls back to search so it can't drain the quota.
     */
    async _resolveYouTubeChannelId(apiKey, handle) {
        const cleanHandle = handle.startsWith('@') ? handle.slice(1) : handle;
        this._ytChannelIdCache = this._ytChannelIdCache || new Map();
        if (this._ytChannelIdCache.has(cleanHandle)) return this._ytChannelIdCache.get(cleanHandle);

        const https = require('https');
        const getJson = (url) => new Promise((resolve) => {
            const req = https.get(url, { timeout: 8000 }, (res) => {
                let data = '';
                res.on('data', (chunk) => data += chunk);
                res.on('end', () => {
                    if (res.statusCode >= 400) return resolve(null);
                    try { resolve(JSON.parse(data)); } catch { resolve(null); }
                });
            });
            req.on('error', () => resolve(null));
            req.on('timeout', () => { req.destroy(); resolve(null); });
        });

        let id = null;
        const byHandle = await getJson(`https://www.googleapis.com/youtube/v3/channels?part=id&forHandle=${encodeURIComponent('@' + cleanHandle)}&key=${encodeURIComponent(apiKey)}`);
        id = byHandle?.items?.[0]?.id || null;
        if (!id) {
            const byUser = await getJson(`https://www.googleapis.com/youtube/v3/channels?part=id&forUsername=${encodeURIComponent(cleanHandle)}&key=${encodeURIComponent(apiKey)}`);
            id = byUser?.items?.[0]?.id || null;
        }
        if (id) this._ytChannelIdCache.set(cleanHandle, id); // cache positive results only
        return id;
    }

    /** Fetch concurrent viewers for a live YouTube video */
    async _fetchYouTubeVideoViewers(apiKey, videoId) {
        const https = require('https');
        const batch = Array.isArray(videoId);
        const ids = batch ? videoId : [videoId];
        return new Promise((resolve) => {
            const url = `https://www.googleapis.com/youtube/v3/videos?part=liveStreamingDetails&id=${encodeURIComponent(ids.join(','))}&key=${encodeURIComponent(apiKey)}`;
            const req = https.get(url, { timeout: 8000 }, (res) => {
                let data = '';
                res.on('data', (chunk) => data += chunk);
                res.on('end', () => {
                    if (res.statusCode >= 400) return resolve(null);
                    try {
                        const list = JSON.parse(data)?.items;
                        if (!Array.isArray(list)) return resolve(null);
                        const readings = ids.map((id) => {
                            const item = list.find((entry) => entry?.id === id);
                            const details = item?.liveStreamingDetails;
                            if (!item || details?.actualEndTime) return { count: 0, platformLive: false,
                                measuredCount: null, measuredLive: !item && list.length ? null : false };
                            return { count: parseInt(details?.concurrentViewers, 10) || 0, platformLive: true,
                                measuredCount: details?.concurrentViewers, providerId: id, providerStart: details?.actualStartTime };
                        });
                        resolve(batch ? readings : readings[0]);
                    } catch { resolve(null); }
                });
            });
            req.on('error', () => resolve(null));
            req.on('timeout', () => { req.destroy(); resolve(null); });
        });
    }

    /**
     * Cross-checks platform API signals — if the platform reports not-live but
     * our session says 'live', downgrade to 'error' and note the discrepancy.
     * @returns {Array<{destId, status, startedAt, restartAttempts, lastError}>}
     */
    getStreamStatus(streamId) {
        const statuses = [];
        for (const [, session] of this.sessions) {
            if (session.streamId === streamId) {
                let effectiveStatus = session.status;
                let effectiveError = session.lastError;

                // If we think we're live, cross-check cached platform signal — one read after this attempt went live:
                // an older "offline" (taken before a restart or a new Start was confirmed) never downgrades it.
                if (effectiveStatus === 'live') {
                    const platformLive = this.isPlatformLive(session.destId, { since: session.liveAt || session.startedAt || 0 });
                    const platform = session.destination?.platform || null;
                    // Kick live-state signals can lag or be unavailable even when ingest is healthy.
                    // Do not force-downgrade Kick to error based solely on platform polling.
                    if (platformLive === false && platform !== 'kick') {
                        // Platform API says not live — flag as stale
                        effectiveStatus = 'error';
                        effectiveError = 'FFmpeg running but platform reports offline';
                    }
                }

                // Retrying is runtime state, not something a diagnostic can promise. Keep the
                // compatibility string, but generate it from the same safe public issue.
                const platformId = session.destination?.platform || null;
                const restartScheduled = effectiveStatus === 'error' && !!session.restartTimer && Number.isFinite(session.nextRestartAt);
                let diagnostic = null;
                if (effectiveStatus === 'cooldown') diagnostic = restreamIssues.issue('paused', platformId);
                else if (/^No response from the ingest/i.test(effectiveError || '')) diagnostic = restreamIssues.issue('no_ack', platformId);
                else if (effectiveError === session.lastError && session.lastErrorRaw) diagnostic = restreamIssues.fromFfmpeg(session.lastErrorRaw, platformId);
                else if (effectiveError || effectiveStatus === 'failed' || effectiveStatus === 'error') diagnostic = restreamIssues.fromStored(effectiveError, platformId);
                const issue = restreamIssues.forStatus(diagnostic, { status: effectiveStatus, restartScheduled });
                statuses.push({
                    destId: session.destId,
                    platform: session.destination?.platform || null,
                    attempt: session.attempt || null,
                    status: effectiveStatus,
                    issue,
                    startedAt: session.startedAt,
                    liveAt: session.liveAt || null,
                    uptimeMs: session.liveAt && effectiveStatus === 'live' ? Date.now() - session.liveAt : 0,
                    restartAttempts: session.restartAttempts,
                    maxRestartAttempts: MAX_RESTART_ATTEMPTS,
                    nextRestartAt: restartScheduled ? session.nextRestartAt : null,
                    lastError: restreamIssues.safeText(issue),
                    transport: RestreamManager.isSrtUrl(session.destination?.server_url) ? 'srt' : 'rtmp',
                    progress: session.progress ? {
                        fps: session.progress.fps ?? null, bitrate_kbps: session.progress.bitrate_kbps ?? null,
                        speed: session.progress.speed ?? null, dropped: session.progress.dropped ?? 0, frame: session.progress.frame ?? 0,
                    } : null,
                });
            }
        }
        return statuses;
    }

    /**
     * Resume all enabled restreams for a live stream.
     * Unlike autoStartForStream, this does NOT require auto_start=1.
     * Used on broadcaster reconnect (e.g. after server restart) so manually-started
     * restreams also resume — the stream is live, so they should be running.
     * Skips destinations that already have an active session.
     */
    /**
     * For OAuth-linked destinations (Twitch/YouTube), fetch the current ingest URL
     * + stream key from the platform and persist it, so go-live always uses a valid
     * key. YouTube additionally gets an auto-start broadcast created. No-op for
     * unlinked destinations or Kick (no API key). Failures fall back to stored values.
     */
    async _refreshDestFromConnection(destination, streamId, token = { cancelled: false }) {
        if (!destination || !['twitch', 'youtube', 'kick'].includes(destination.platform)) return destination;
        const db = require('../db/database');
        const conn = await db.getPlatformConnection(destination.user_id, destination.platform);
        // Stop or End while this was being read: the start is over, so no broadcast is made and nothing is marked.
        if (!conn || token.cancelled) return destination;
        // Only refresh the ingest/broadcast ONCE per go-live. For YouTube this creates+
        // binds a live broadcast (costly on the YouTube Data API quota); re-running it on
        // every ffmpeg restart/resume drains the daily quota and then 403s the bind —
        // which is exactly what breaks auto-start. Restarts reuse the stored key.
        this._ingestRefreshedAt = this._ingestRefreshedAt || new Map();
        const rkey = `${streamId || 0}:${destination.id}`;
        const REFRESH_TTL = 30 * 60 * 1000;
        this._ingestRefreshing = this._ingestRefreshing || new Map();
        let waited = null;
        while (Date.now() - (this._ingestRefreshedAt.get(rkey) || 0) < REFRESH_TTL) {
            // This go-live's refresh may still be out: a Start stopped while it ran leaves it running, and a new
            // Start then must push the key it brings back, not the stored one it is replacing.
            const inflight = this._ingestRefreshing.get(rkey);
            if (inflight && inflight !== waited) {
                waited = inflight;
                const fresh = await inflight.catch(() => null);
                if (token.cancelled) return destination;
                if (fresh) return { ...destination, ...fresh };
                // It brought nothing: the platform failed (still marked: the stored key below), or its Start was
                // stopped before the platform was asked (unmarked: this Start refreshes the ingest itself).
                continue;
            }
            // The refresh is over and wrote its key to the database, possibly after the caller read this row.
            return await this._storedIngest(destination);
        }
        const marked = Date.now();
        this._ingestRefreshedAt.set(rkey, marked); // mark now so restarts don't re-run it
        // Opportunistic cleanup of old entries.
        if (this._ingestRefreshedAt.size > 200) {
            const cutoff = Date.now() - REFRESH_TTL;
            for (const [k, t] of this._ingestRefreshedAt) if (t < cutoff) this._ingestRefreshedAt.delete(k);
        }
        // In flight from the moment it is marked, so a Start that sees the mark always waits for its outcome.
        const refresh = (async () => {
            const platformOAuth = require('../integrations/platform-oauth');
            const stream = streamId ? await db.getStreamById(streamId) : null;
            if (token.cancelled) {
                // Cancelled before the platform was asked: the next Start refreshes the ingest itself, not the
                // stored key this one skipped.
                if (this._ingestRefreshedAt.get(rkey) === marked) this._ingestRefreshedAt.delete(rkey);
                return null;
            }
            const title = (stream && stream.title) || destination.name || 'OpenVibe.Live';
            const ingest = await platformOAuth.resolveIngestForConnection(conn, { title });
            if (!ingest || !ingest.stream_key) return null;
            await db.updateRestreamDestination(destination.id, {
                server_url: ingest.server_url, stream_key: ingest.stream_key, connection_id: conn.id,
            });
            console.log(`[Restream] Refreshed ${destination.platform} ingest from linked account for dest ${destination.id}`);
            return { server_url: ingest.server_url, stream_key: ingest.stream_key };
        })();
        this._ingestRefreshing.set(rkey, refresh);
        try {
            const fresh = await refresh;
            if (fresh) return { ...destination, ...fresh };
        } catch (e) {
            console.warn(`[Restream] Could not refresh ${destination.platform} ingest from connection:`, e.message);
        } finally {
            if (this._ingestRefreshing.get(rkey) === refresh) this._ingestRefreshing.delete(rkey);
        }
        return destination;
    }

    /** The destination with the ingest stored now (a refresh may have replaced it after the row was read). */
    async _storedIngest(destination) {
        try {
            const row = await require('../db/database').getRestreamDestinationById(destination.id);
            if (row && row.server_url && row.stream_key) return { ...destination, server_url: row.server_url, stream_key: row.stream_key };
        } catch { /* the row as read */ }
        return destination;
    }

    /**
     * Slot-only: a stream on a slot restreams to that slot's destinations; a legacy stream with
     * no slot restreams only to the owner's unbound destinations. Merging in every destination
     * the account owns meant going live on slot B auto-started slot A's destinations.
     */
    async _getDestinationsForStream(streamId, userId) {
        const db = require('../db/database');
        const stream = await db.getStreamById(streamId);
        if (!stream) return [];
        return await db.getRestreamDestinationsForSlot(stream.user_id || userId, stream.managed_stream_id || null) || [];
    }

    /**
     * Run `fn(run)` as one walk over a stream's destinations; the end of the stream (stopAllForStream) sets
     * `run.cancelled`, so the walk starts nothing after it.
     */
    async _streamRun(streamId, fn) {
        const run = { cancelled: false };
        if (!this._streamRuns.has(streamId)) this._streamRuns.set(streamId, new Set());
        this._streamRuns.get(streamId).add(run);
        try {
            return await fn(run);
        } finally {
            const runs = this._streamRuns.get(streamId);
            if (runs) { runs.delete(run); if (!runs.size) this._streamRuns.delete(streamId); }
        }
    }

    autoStartForStream(streamId, userId, streamInfo) {
        return this._streamRun(streamId, (run) => this._autoStartForStream(streamId, userId, streamInfo, run));
    }

    /**
     * A stream whose owner restreams through OpenRestream (server/openre/restream-by.js) gets its one feed there and
     * no FFmpeg here (server/openre/live-feed.js); an RTMP or JSMPEG stream is read there from Live's loopback copy.
     * Only a stream that cannot be handed over (Live's own worker, no slot, OpenRestream takes no feed from an address)
     * is restreamed by Live as before.
     */
    async _fedToOpenre(streamId, userId, run) {
        const move = require('../openre/move');
        await move.settled(userId);   // its owner is being moved: the way they restream is known once that is done
        await require('../openre/way-back').settled(userId);   // or goes back to Live: from Live's rows once they are put back
        if (await require('../openre/restream-by').restreamBy(userId) !== 'openre') return false;
        if (run && run.cancelled) return true;   // the stream ended meanwhile: nothing starts, here or there
        const r = await require('../openre/live-feed').start(streamId);
        move.watch(streamId, userId, r);   // a moved person's first streams: the same destinations live, or back to Live
        if (r !== null) return true;
        console.log(`[Restream] stream ${streamId} cannot be handed to OpenRe.Stream (no feed it takes); Live restreams it`);
        return false;
    }

    async _autoStartForStream(streamId, userId, streamInfo, run) {
        if (await this._fedToOpenre(streamId, userId, run)) return;
        const destinations = await this._getDestinationsForStream(streamId, userId);
        if (!destinations?.length) return;

        for (const dest of destinations) {
            if (run.cancelled) return;   // the stream ended meanwhile
            if (!dest.enabled || !dest.auto_start) continue;
            if (!dest.server_url || !dest.stream_key) continue;

            console.log(`[Restream] Auto-starting ${dest.platform} restream for stream ${streamId}`);
            try {
                await this.startRestream(streamId, dest, streamInfo);
            } catch (err) {
                console.warn(`[Restream] Auto-start failed for dest ${dest.id}:`, err.message);
            }
        }
    }

    resumeForStream(streamId, userId, streamInfo) {
        return this._streamRun(streamId, (run) => this._resumeForStream(streamId, userId, streamInfo, run));
    }

    async _resumeForStream(streamId, userId, streamInfo, run) {
        if (await this._fedToOpenre(streamId, userId, run)) return;
        const destinations = await this._getDestinationsForStream(streamId, userId);
        if (!destinations?.length) return;

        let resumed = 0;
        for (const dest of destinations) {
            if (run.cancelled) break;   // the stream ended meanwhile
            if (!dest.enabled || !dest.server_url || !dest.stream_key) continue;

            // Skip if already running
            const key = this._key(streamId, dest.id);
            const existing = this.sessions.get(key);
            if (existing && (existing.status === 'live' || existing.status === 'starting')) continue;

            console.log(`[Restream] Resuming ${dest.platform} restream for stream ${streamId}`);
            try {
                await this.startRestream(streamId, dest, streamInfo);
                resumed++;
            } catch (err) {
                console.warn(`[Restream] Resume failed for dest ${dest.id}:`, err.message);
            }
        }
        if (resumed > 0) {
            console.log(`[Restream] Resumed ${resumed} restream(s) for stream ${streamId}`);
        }
    }

    /**
     * Shutdown — stop all active restreams.
     */
    stopAll() {
        console.log(`[Restream] Stopping all ${this.sessions.size} active restream(s)`);
        this._attaches++;   // the plane's runs that wait for an answer go on; the next Live asks
        this._undecided.clear();
        for (const key of [...this._startTokens.keys()]) this._cancelPendingStart(key);
        for (const runs of this._streamRuns.values()) for (const run of runs) run.cancelled = true;
        this._streamRuns.clear();
        let left = 0;
        for (const [, session] of this.sessions) {
            session.status = 'stopped';
            if (session.process instanceof RemoteProcess && !session.process.closed) {
                // The media plane runs it: it goes on, with its consumers, and the next Live takes it back. Only timers end.
                for (const t of ['restartTimer', 'stableTimer']) if (session[t]) { clearTimeout(session[t]); session[t] = null; }
                if (session.sourceTimer) { clearInterval(session.sourceTimer); session.sourceTimer = null; }
                left++;
                continue;
            }
            this._killProcess(session);
        }
        if (left) console.log(`[Restream] Left ${left} restream(s) to the media plane`);
        this.sessions.clear();
        this._stoppedViewerOutputs.clear();
    }

    /**
     * After Live (re)attaches to a media plane (webrtc-sfu.js _adoptPlane): each FFmpeg the plane still runs is a session
     * of this process again, with its plain consumers, so the boot's resume finds it running and starts no second one.
     * One that ended while Live was away is handled as an exit is (the restart rules); one whose destination was turned
     * off or deleted, or whose stream is no longer live, is stopped. A run of this process that the plane no longer
     * holds (the plane restarted) has ended.
     * @param {Array<RemoteProcess>} processes
     * @param {Map<string, { roomId: string }>} plains transport id → a restream's plain transport the plane carried
     */
    async adoptPlaneRestreams(processes = [], plains = new Map()) {
        const { readOnce, askAgain } = require('../media-plane/ask-again');
        const db = require('../db/database');
        const webrtcSFU = require('./webrtc-sfu');
        const used = new Set(), seen = new Set(), attach = ++this._attaches;
        this._undecided.clear();   // asked again by this attach, if the plane still runs them
        for (const proc of processes) {
            const tag = proc.appData.restream || {};
            const streamId = Number(tag.streamId), key = this._key(streamId, Number(tag.destId));
            const transports = [tag.videoTransportId, tag.audioTransportId].filter(Boolean);
            const roomId = plains.get(tag.videoTransportId)?.roomId || `stream-${streamId}`;
            const had = this.sessions.get(key);
            // Attached again, same Live: its own stand-in goes on (a run it was replacing is stopped, its consumers swept).
            const mine = had && [had.process, had.replaced].find((p) => p instanceof RemoteProcess && p.id === proc.id);
            if (mine) {
                seen.add(proc.id);
                if (mine === had.process) transports.forEach((id) => used.add(id));
                proc._plane.objects.set(proc.id, mine);
                Object.assign(mine, { _plane: proc._plane, closed: false });
                if (proc.state === 'ended') mine._exit(proc.exitCode, proc.signalCode);
                else if (mine !== had.process || this._planeStops.has(proc.id)) mine.kill('SIGTERM');
                continue;
            }
            const fits = transports.length > 0 && transports.every((id) => plains.has(id));
            const read = () => Promise.all([db.getRestreamDestinationById(Number(tag.destId)), db.getStreamById(streamId)]);
            const answer = had || this._planeStops.has(proc.id) || !fits ? { value: [] } : await readOnce(read);
            if ('error' in answer) {
                // A failed read is no answer: the FFmpeg goes on in the plane, with its consumers, untouched until the
                // database gives one. Meanwhile a start for its destination (the boot's resume) makes no second one.
                transports.forEach((id) => used.add(id));
                this._undecided.set(key, { proc, roomId, transports });
                askAgain(read, { label: `[Restream] ${key}: the media plane's FFmpeg`, firstError: answer.error,
                    stillAsking: () => this._attaches === attach && this._undecided.get(key)?.proc === proc })
                    .then((again) => {
                        if (!again || proc.closed) return;   // closed: the plane's connection dropped, the next attach asks
                        this._undecided.delete(key);
                        if (!this._takeBack(proc, roomId, again.value)) transports.forEach((id) => webrtcSFU.closePlainConsumer(roomId, id));
                    })
                    .catch((err) => console.warn(`[Restream] ${key}: attach check failed:`, err && err.message));
                continue;
            }
            if (!this._takeBack(proc, roomId, answer.value)) continue;
            transports.forEach((id) => used.add(id));
            seen.add(proc.id);
        }
        for (const [id, { roomId }] of plains) if (!used.has(id)) webrtcSFU.closePlainConsumer(roomId, id);
        this._planeStops.clear();
        for (const session of this.sessions.values()) {
            for (const p of [session.process, session.replaced]) if (p instanceof RemoteProcess && !seen.has(p.id)) p._exit(null, 'SIGKILL');
        }
    }

    /** With the database's answer: the plane's FFmpeg is a live session of this process again (→ true), or is stopped. */
    _takeBack(proc, roomId, [dest, stream] = []) {
        const tag = proc.appData.restream || {};
        const streamId = Number(tag.streamId), key = this._key(streamId, Number(tag.destId));
        if (!dest?.enabled || !stream?.is_live || this.sessions.has(key)) {
            console.log(`[Restream] ${key}: the media plane's FFmpeg is no longer wanted — stopping it`);
            proc.close();
            return false;
        }
        const session = {
            key, streamId, destId: dest.id, destination: dest, streamInfo: { protocol: 'webrtc' }, status: 'starting', process: null,
            startedAt: null, restartAttempts: 0, restartDelay: RESTART_BASE_DELAY, viewerReplacement: null, restartTimer: null,
            stableTimer: null, lastError: null, dataTapCleanup: null,
            webrtcState: { roomId, onPlane: true, videoProducerId: tag.videoProducerId, audioProducerId: tag.audioProducerId || null,
                videoTransportId: tag.videoTransportId, audioTransportId: tag.audioTransportId || null, hasAudio: !!tag.hasAudio },
        };
        this.sessions.set(key, session);
        this._bindSfuEvents();
        this._runFFmpeg(session, proc, { startedAt: Number(proc.startedAt) || Date.now(), sending: !!proc.sendingAt });
        session.dataTapCleanup = this._webrtcRunCleanup(session, session.webrtcState);
        this._startSourceCheck(session);
        console.log(`[Restream] ${key}: carried on by the media plane (FFmpeg ${proc.pid}, ${proc.state})`);
        proc.release();   // an end heard meanwhile, or one listed as ended, now reaches _runFFmpeg's listeners
        return true;
    }

    /** A start for a destination whose carried FFmpeg still waits for the database's answer makes no second one. */
    _waitsForAnswer(key) {
        if (!this._undecided.has(key)) return false;
        console.log(`[Restream] ${key}: the media plane's FFmpeg for it waits for the database — no second one is started`);
        return true;
    }

    /** Stopped (its destination, or its stream ended): that is an answer, for the plane's FFmpeg that waited for one too. */
    _dropUndecided(key) {
        const waiting = this._undecided.get(key);
        if (!waiting) return;
        this._undecided.delete(key);
        waiting.proc.close();
        const webrtcSFU = require('./webrtc-sfu');
        for (const id of waiting.transports) webrtcSFU.closePlainConsumer(waiting.roomId, id);
        console.log(`[Restream] ${key}: the media plane's FFmpeg that waited for the database is stopped`);
    }

    /**
     * Get available quality presets for the client UI.
     * @returns {Object} presetKey → { label }
     */
    static getQualityPresets() {
        const presets = { auto: { label: 'Auto (per-platform default)' } };
        for (const [key, val] of Object.entries(QUALITY_PRESETS)) {
            presets[key] = { label: val.label };
        }
        return presets;
    }

    /**
     * Get available encoder presets for the client UI.
     * @returns {string[]} encoder preset names
     */
    static getEncoderPresets() {
        return ENCODER_PRESETS;
    }
}

module.exports = new RestreamManager();

/**
 * OpenVibe.Live — Stream Recorder (OpenVibe.Media backed)
 *
 * The old in-process recorder spawned ffmpeg locally (RTMP pull / PlainRTP → file).
 * Recording is now owned by the OpenVibe.Media service; this module keeps the same
 * call surface for the streaming stack but delegates the heavy lifting:
 *
 *   RTMP        → media.createVod() + media.ingestRtmp(rtmp://127.0.0.1:1935/live/<key>)
 *                 (Media pulls the local RTMP endpoint with its own ffmpeg)
 *   WebRTC/WHIP → media.createVod() + media.ingestRtpStart() → mediasoup PlainRTP
 *                 consumers pointed at 127.0.0.1:<ports Media allocated (12000-12199)>
 *   Browser MediaRecorder chunks → chunk sessions proxied to Media's chunks endpoints
 *                 (driven by server/media-proxy/vods.js; session state tracked here)
 *   JSMPEG      → media.createVod() + media.ingestMpegts({ url, audio_url? }): Media pulls the relay's loopback
 *                 `GET http://127.0.0.1:<port>/<key>/` (jsmpeg-relay.js) and encodes H.264/AAC. Started at the first
 *                 coded media the relay sees (startOnJsmpegMedia), not when someone opens the endpoint page.
 *
 * On stream end: ingestRtpStop / finalizeVod. Media probes, thumbnails, and fires the
 * vod.ready outcome (see server/media-proxy/outcomes.js).
 */
'use strict';
const db = require('../db/database');
const media = require('../media-client');
const utcTimeline = require('../media-proxy/utc-timeline');

const WEBRTC_PROTOCOLS = new Set(['webrtc', 'browser', 'screen', 'whip']);

/** A timing override from the environment, or its default when the value is not a whole number
 * of milliseconds within bounds (1..default): a negative/zero/NaN override would expire every
 * wait at once (late camera/mic tracks missed) or erase the retry cooldown; a fractional one
 * is reduced by Node timers to 1ms with the same effect; and an oversized one stretches a
 * single poll/probe past the wait it serves. Anything outside whole milliseconds in bounds
 * falls back to the default instead of being honoured. */
function envPositiveMs(value, fallback) {
    const n = Number(value);
    return Number.isInteger(n) && n > 0 && n <= fallback ? n : fallback;
}

class StreamRecorder {
    constructor() {
        /**
         * streamId → {
         *   vodId, protocol, mode, clipsOnly, startedAt, part, baseTitle,
         *   type: 'rtmp' | 'mpegts' | 'rtp' | 'chunks' | 'external',   (external: another service records it, e.g. OpenRestream)
         *   webrtcState?: { roomId, videoTransportId, audioTransportId },
         *   _cancel?: boolean
         * }
         */
        this.activeRecordings = new Map();
        this._finalizing = new Map();   // streamId → set of exact older recordings still closing in Media
        this._healAttempts = new Map();
        this._produceStarts = new Map();   // streamId → exact preflight waiting on the recording mode
        this._startClaims = new Map();    // streamId → exact start awaiting the DB/OpenRestream preflight
        // streamId → timer for a recording start that Media refused for lack of disk;
        // retried while the stream stays live so the drain freeing space still yields
        // a (partial) recording instead of none at all.
        this._diskRetryTimers = new Map();
        // streamId → the part a roll is waiting to start (it found nothing to record yet): the next start takes its number.
        this._pendingParts = new Map();
        this._jsmpegStarts = new Set();   // stream keys whose first-media start is settling
        // streamId → () => boolean: a publisher still connected that sent nothing lately, so the heal made no part. The
        // 15 s check asks it again and heals at once when media is back (checkActiveRecordings).
        this._awaitingMedia = new Map();
        this._mpegtsMissingUntil = 0;     // a Media without /ingest/mpegts is asked again after this (no VOD shell a minute)
    }

    _title(stream, opts = {}) {
        const part = opts.part || 1;
        const baseTitle = opts.baseTitle || stream.title || 'Stream Recording';
        return part > 1 ? `${baseTitle} (Part ${part})` : baseTitle;
    }

    /**
     * Start a server-side recording for a stream via OpenVibe.Media.
     * @param {number} streamId
     * @param {string} protocol - 'rtmp' | 'jsmpeg' | 'webrtc' | 'browser' | 'screen' | 'whip'
     * @param {{ streamKey?: string, videoPort?: number }} endpoint
     * @param {{ mode?: 'vod'|'clips', part?: number, baseTitle?: string, stillWanted?: () => boolean }} opts
     */
    /**
     * A browser broadcaster that reconnects (new WS, new transport, new producers) leaves an
     * RTP recording bound to producers that are about to die: the PlainRTP consumers feeding
     * Media keep "recording" nothing and the stream ends as a zero-byte VOD. Watch for a video
     * producer arriving on a DIFFERENT transport than the one we recorded from, and roll the
     * recording to a new part on the new producer. A second video source on the same transport
     * (screen share next to the camera) is not a reconnect and is left alone. Likewise a microphone
     * that arrives after the recording started without sound rolls it to a part with sound.
     */
    _installProducerWatch() {
        if (this._producerWatch) return;
        let webrtcSFU;
        try { webrtcSFU = require('./webrtc-sfu'); } catch (e) { console.warn('[VOD] producer watch not installed:', e.message); return; }
        this._producerWatch = ({ roomId, producerId, kind }) => {
            if (kind !== 'video' && kind !== 'audio') return;
            const m = /^stream-(\d+)$/.exec(String(roomId || ''));
            if (!m) return;
            const streamId = Number(m[1]);
            const rec = this.activeRecordings.get(streamId);
            if (!rec || rec.type !== 'rtp' || !rec.mediaStartedAt || rec._rolling) return;
            if (kind === 'video' && rec.audioOnly) {
                // The recording has only sound so far: a camera that arrives rolls it to a part with the picture — once
                // it really sends (_watchForSending), not when it is merely there.
                return;
            }
            const room = webrtcSFU.rooms?.get(roomId);
            const healthy = (kind) => webrtcSFU.producerEvidenceCurrent(roomId, rec.sources?.[kind]);
            if (kind === 'audio') {
                // A microphone that arrives after the recorded one died: the recording rolls to a part that has the
                // sound. A second microphone beside a live one is not followed. A first microphone is left to
                // _watchForSending, which rolls once it sends.
                if (!rec.audioSettled || !rec.audioProducerId || rec.audioProducerId === producerId || healthy('audio')) return;
                this._queueTrackReplacement(streamId, rec, kind, producerId, 'a microphone arrived while the recording had no live one');
                return;
            }
            if (!rec.videoProducerId || rec.videoProducerId === producerId) return;
            const oldEntry = room?.producers?.get(rec.videoProducerId);
            const newEntry = room?.producers?.get(producerId);
            const sameTransport = !!(oldEntry && newEntry && oldEntry.transportId === newEntry.transportId);
            if (healthy('video') && sameTransport) return;
            this._queueTrackReplacement(streamId, rec, kind, producerId, 'the broadcaster re-produced video on a new transport');
        };
        webrtcSFU.on('producer-added', this._producerWatch);
    }

    /**
     * A recording that started without a picture (or without sound) because no producer of that kind was sending yet
     * watches for one that starts sending, and rolls to a part that has it — like a camera or microphone that arrives
     * later (_installProducerWatch). A camera the browser paused and resumed sends on the producer that is already
     * there, so no new producer arrives to roll on; without this the rest of the stream would be recorded without it.
     */
    _watchForSending(streamId, rec) {
        if (rec.type !== 'rtp' || rec._sendingWatch) return;
        const missing = [];
        if (!rec.videoProducerId) missing.push('video');
        if (rec.audioSettled && !rec.audioProducerId) missing.push('audio');
        if (!missing.length) return;
        const roomId = `stream-${streamId}`;
        const samples = new Map();
        const webrtcSFU = require('./webrtc-sfu');
        let busy = false;
        let retryAt = 0;
        const timer = setInterval(async () => {
            if (busy || rec._replacementWorker || Date.now() < retryAt) return;
            busy = true;
            try {
                if (rec._cancel || rec._rolling || this.activeRecordings.get(streamId) !== rec) return this._stopWatching(rec);
                for (const kind of missing) {
                    let list = [];
                    try { list = await webrtcSFU.producerLiveness(roomId, kind, samples); } catch { continue; }
                    const target = list.find((p) => p.state !== 'dead');
                    if (target?.state !== 'sending') continue;
                    webrtcSFU.closeProducerProbes(samples);
                    await this._replaceWithRecoveredTrack(streamId, rec, kind, target);
                    retryAt = Date.now() + StreamRecorder.SENDING_RETRY_MS;   // a failed provisional ingest must not spawn Media shells every poll
                    return;
                }
            } finally { busy = false; }
        }, StreamRecorder.SENDING_WATCH_MS);
        if (timer.unref) timer.unref();
        rec._sendingWatch = timer;
        rec._closeSendingProbes = () => webrtcSFU.closeProducerProbes(samples);
    }

    /** Keep already-recorded media flowing until a late microphone or camera is wired into its new part. */
    async _replaceWithRecoveredTrack(streamId, rec, kind, target, why = null, stillWanted = () => true, siblingSamples = null) {
        if (rec._handoff) return;
        rec._handoff = true;
        try { await this._prepareReplacement(streamId, rec, kind, target, why, stillWanted, siblingSamples); }
        finally { rec._handoff = false; }
    }

    async _prepareReplacement(streamId, rec, kind, target, why, stillWanted, siblingSamples) {
        const webrtcSFU = require('./webrtc-sfu');
        const roomId = `stream-${streamId}`;
        const stream = await db.getStreamById(streamId).catch(() => null);
        if (this.activeRecordings.get(streamId) !== rec || rec._rolling || !stream?.is_live || !stillWanted() ||
            !webrtcSFU.producerEvidenceCurrent(roomId, target)) return;
        const next = {
            vodId: null, protocol: rec.protocol, endpoint: rec.endpoint, mode: rec.mode, clipsOnly: rec.clipsOnly,
            startedAt: Date.now(), part: (rec.part || 1) + 1, baseTitle: rec.baseTitle, type: 'rtp', webrtcState: null,
            why: why || (kind === 'video' ? 'a camera started sending while the recording had only sound'
                : 'a microphone started sending while the recording had no live one'),
        };
        try {
            await this._startRtpRecording(streamId, stream, next, { old: rec, kind, target, stillWanted, siblingSamples });
        } catch (err) {
            if (next.vodId) await media.ingestRtpStop(next.vodId).catch(() => {});
            await this._abort(streamId, next);
            console.warn(`[VOD] Could not prepare a replacement recording for stream ${streamId}:`, err.message);
        }
    }

    _stopWatching(rec) {
        if (rec && rec._sendingWatch) {
            clearInterval(rec._sendingWatch);
            rec._sendingWatch = null;
            rec._closeSendingProbes?.();
            rec._closeSendingProbes = null;
        }
    }

    /** A producer-added signal is not media. Keep the current part until the new source is proven and staged. */
    _queueTrackReplacement(streamId, rec, kind, producerId, why) {
        if (!rec._replacementRequests) rec._replacementRequests = new Map();
        rec._replacementRequests.set(kind, { kind, producerId, why });
        if (rec._replacementWorker) return;
        rec._replacementWorker = true;
        this._prepareTrackReplacements(streamId, rec).catch((err) => {
            rec._replacementRequests.clear();
            console.warn(`[VOD] Could not verify a replacement for stream ${streamId}:`, err.message);
        }).finally(() => {
            rec._replacementWorker = false;
            if (rec._cancel || this.activeRecordings.get(streamId) !== rec) return;
            const next = rec._replacementRequests.values().next().value;
            if (next) this._queueTrackReplacement(streamId, rec, next.kind, next.producerId, next.why);
        });
    }

    async _prepareTrackReplacements(streamId, rec) {
        const roomId = `stream-${streamId}`;
        const requests = rec._replacementRequests;
        const webrtcSFU = require('./webrtc-sfu');
        let carry = null;
        try {
            while (!rec._cancel && this.activeRecordings.get(streamId) === rec && requests.size) {
                const req = requests.values().next().value;
                const siblingKind = req.kind === 'video' ? 'audio' : 'video';
                const carriedSamples = carry?.request === req ? carry.samples : null;
                const siblingCarry = carry && carry.request === requests.get(siblingKind) ? carry : null;
                if (carry && !carriedSamples && !siblingCarry) webrtcSFU.closeProducerProbes(carry.samples);
                carry = null;
                const timeoutMs = req.kind === 'video' ? StreamRecorder.VIDEO_WAIT_MS : StreamRecorder.AUDIO_WAIT_MS;
                const incumbent = rec.sources?.[siblingKind];
                let siblingRequest = siblingCarry?.request ?? null;
                const siblingSamples = siblingCarry?.samples ?? new Map();
                const carrySibling = () => {
                    if (!siblingRequest || requests.get(siblingKind) !== siblingRequest) return false;
                    carry = { request: siblingRequest, samples: siblingSamples };
                    return true;
                };
                const deadline = Date.now() + timeoutMs +
                    (siblingKind === 'video' ? StreamRecorder.VIDEO_WAIT_MS : StreamRecorder.AUDIO_WAIT_MS);
                try {
                    const target = await this._waitForSendingProducer(roomId, req.kind, timeoutMs, rec, streamId, {
                        targetId: req.producerId, stillWanted: () => requests.get(req.kind) === req,
                        sharedSamples: carriedSamples,
                        // Observe the sibling during this wait: a static track may send its only RTP
                        // payload before the primary track sends anything (or times out).
                        onPoll: async () => {
                            if (incumbent && !webrtcSFU.producerMayRecover(roomId, incumbent)) {
                                const currentSibling = requests.get(siblingKind);
                                if (siblingRequest && siblingRequest !== currentSibling) webrtcSFU.closeProducerProbes(siblingSamples);
                                siblingRequest = currentSibling;
                                await webrtcSFU.producerLiveness(roomId, siblingKind, siblingSamples, {
                                    deadline, targetId: siblingRequest?.producerId,
                                }).catch(() => {});
                            }
                        },
                    });
                    if (requests.get(req.kind) !== req) {
                        carrySibling();
                        continue;
                    }
                    requests.delete(req.kind);
                    if (rec._cancel || this.activeRecordings.get(streamId) !== rec) return;
                    if (target) {
                        await this._replaceWithRecoveredTrack(streamId, rec, req.kind, target, req.why,
                            () => !requests.has(req.kind), siblingSamples);
                        // A preflight or staged cutover can lose ownership while awaiting I/O.
                        // If the old part still owns the stream, retry its exact queued sibling
                        // without forgetting an RTP payload that may never be repeated.
                        if (!rec._cancel && !rec._rolling && this.activeRecordings.get(streamId) === rec) carrySibling();
                    } else if (!carrySibling() && !requests.size && !rec._handoff && !Object.values(rec.sources || {}).some(
                        (p) => webrtcSFU.producerMayRecover(roomId, p))) {
                        // A temporarily disconnected or paused source still owns this part.
                        rec._rolling = true;
                        this._pendingParts.set(streamId, { mode: rec.mode, part: (rec.part || 1) + 1, baseTitle: rec.baseTitle, why: req.why });
                        this.stopRecording(streamId);
                    }
                } finally {
                    webrtcSFU.closeProducerProbes(carriedSamples);
                    if (carry?.samples !== siblingSamples) webrtcSFU.closeProducerProbes(siblingSamples);
                }
            }
        } finally {
            webrtcSFU.closeProducerProbes(carry?.samples);
        }
    }

    async startRecording(streamId, protocol, endpoint = {}, opts = {}) {
        // A media plane from before step 2 carries no PlainRTP (docs/media-plane.md): no Media VOD is made that could get nothing.
        // Only a stream on the plane: on Live's own worker (the plane away when it began) it records as with the switch off.
        if (protocol !== 'rtmp' && protocol !== 'jsmpeg' && this._onMediaPlane() && this._planeCannotRecord(`stream-${streamId}`)) {
            console.warn(`[VOD] Stream ${streamId} is not recorded by the server: the media plane attached carries no recorder`);
            return;
        }
        const stillWanted = opts.stillWanted || (() => true);
        if (!stillWanted() || this.activeRecordings.has(streamId) || this._startClaims.has(streamId)) return;
        // Every RTMP start (the first picture or its 20 s timeout, the heal, a disk-space retry) asks the same question.
        if (protocol === 'rtmp' && this._awaitRtmpMedia(streamId, opts.mediaFlow, stillWanted)) return;
        // All callers (produce, reconcile, WHIP/RTMP, disk retry) claim the same slot before either await.
        const claim = {};
        this._startClaims.set(streamId, claim);
        let stream;
        try {
            this._installProducerWatch();
            stream = await db.getStreamById(streamId);
            if (!stream) {
                console.error(`[VOD] Cannot record — stream ${streamId} not found`);
                return;
            }
            // A caller can have seen this stream live before its recording-mode/owner lookup yielded.
            if (!stillWanted() || Number(stream.is_live) !== 1 || this._startClaims.get(streamId) !== claim) return;
            // OpenRestream records its own ingest (including robot and WHIP slots). Live adopts that recording.
            if (await this._recordedElsewhere(streamId)) return;
            // A stop can cancel this claim, and an external or chunk recording can claim the active slot meanwhile.
            if (!stillWanted() || this._startClaims.get(streamId) !== claim || this.activeRecordings.has(streamId)) return;
            // The lookups waited: an RTMP publisher can have gone quiet meanwhile (no part; the 15 s check waits for it).
            if (protocol === 'rtmp' && this._awaitRtmpMedia(streamId, opts.mediaFlow, stillWanted)) return;
        } finally {
            // A canceled caller must not clear a replacement caller's claim.
            if (this._startClaims.get(streamId) === claim) this._startClaims.delete(streamId);
        }
        // There is no await between handing off the claim and installing the active recording below.
        const pending = this._pendingParts.get(streamId);
        if (pending && opts.part == null) opts = { mode: pending.mode, baseTitle: pending.baseTitle, ...opts, part: pending.part, why: pending.why };
        const mode = opts.mode || 'vod';
        const rec = {
            vodId: null,
            protocol,
            endpoint,
            mode,
            clipsOnly: mode === 'clips',
            startedAt: Date.now(),
            part: opts.part || 1,
            why: opts.why || null,
            baseTitle: opts.baseTitle || stream.title || 'Stream Recording',
            type: protocol === 'rtmp' ? 'rtmp' : protocol === 'jsmpeg' ? 'mpegts' : 'rtp',
            webrtcState: null,
            _cancel: false,
        };
        this.activeRecordings.set(streamId, rec);

        const run = protocol === 'rtmp' ? this._startRtmpRecording(streamId, stream, rec, endpoint, opts)
            : protocol === 'jsmpeg' ? this._startMpegtsRecording(streamId, stream, rec, endpoint, opts)
                : this._startRtpRecording(streamId, stream, rec);

        run.catch((err) => {
            console.error(`[VOD] Recording start failed for stream ${streamId} (${protocol}):`, err.message);
            // _createVod may already have made the VOD row in Media before ingest failed
            // (e.g. "Disk critically low — recording refused"). Leaving it behind creates a
            // ghost with no file that shows up as a 0:00 VOD and — worse — clogs Media's
            // offload sweep, which is exactly what needs to run when the disk is full.
            this._abort(streamId, rec).catch(() => {});
            this._maybeRetryAfterDiskRefusal(streamId, protocol, endpoint, opts, err);
            // The person streaming hears it now, not from a missing replay afterwards (11-17).
            if (/disk/i.test(String(err && err.message || ''))) {
                this._tellBroadcaster(streamId, { type: 'recording-status', state: 'refused', reason: 'disk',
                    message: 'This stream is not being recorded right now: the server is short of space. You are still live, and it keeps trying.' });
            }
        });
    }

    /** A recording's state to the stream's broadcaster (broadcast-server.notifyBroadcaster); never throws. */
    _tellBroadcaster(streamId, msg) {
        try { require('./broadcast-server').notifyBroadcaster(streamId, msg); } catch { /* the recording matters more than the notice */ }
    }

    static get AUDIO_WAIT_MS() { return envPositiveMs(process.env.VOD_AUDIO_WAIT_MS, 5000); }
    // How long a recording waits for the camera before it records the sound alone (it rolls to a part with the picture
    // when the camera arrives). Was 60 s with no fallback, so a stream whose camera never arrived had no VOD at all.
    static get VIDEO_WAIT_MS() { return envPositiveMs(process.env.VOD_VIDEO_WAIT_MS, 20000); }
    /** How often a WebRTC recording asks the broadcaster for a keyframe (webrtc-sfu.js createPlainConsumer); 0 turns it off. */
    /** How often a recording that lacks a picture or sound looks for a producer of that kind that started sending. */
    static get SENDING_WATCH_MS() { return envPositiveMs(process.env.VOD_SENDING_WATCH_MS, 500); }
    /** After a failed provisional ingest from the watch, how long before it tries again (no Media shells every poll). */
    static get SENDING_RETRY_MS() { return envPositiveMs(process.env.VOD_SENDING_RETRY_MS, 3000); }
    /** How often a starting recording re-checks whether a producer has started sending. */
    static get MEDIA_POLL_MS() { return envPositiveMs(process.env.VOD_MEDIA_POLL_MS, 150); }
    static get KEYFRAME_SEC() { const v = process.env.VOD_KEYFRAME_SEC; const n = Number(v); return v != null && v !== '' && Number.isFinite(n) && n >= 0 ? n : 4; }
    /** After a JSMPEG publisher's first media, how long to wait for sound on the audio port before the recording starts. */
    static get JSMPEG_SETTLE_MS() { return envPositiveMs(process.env.VOD_JSMPEG_SETTLE_MS, 1500); }
    static get MPEGTS_MISSING_RETRY_MS() { return 10 * 60 * 1000; }
    /** After Media accepts an MPEG-TS ingest, how long to wait for its pull to learn where the VOD's time 0 is. */
    static get MPEGTS_PULL_WAIT_MS() { return 2000; }
    static get DISK_RETRY_DELAY_MS() { return 5 * 60 * 1000; }
    static get DISK_RETRY_MAX() { return 12; } // ≈ 1 h of a still-live stream

    /**
     * Media refuses to start a recording while its VOD volume is critically low. Its
     * offload sweep frees space within minutes, so keep trying while the stream is live
     * — a recording that starts 10 minutes in beats no recording at all.
     */
    _maybeRetryAfterDiskRefusal(streamId, protocol, endpoint, opts, err) {
        if (!/disk/i.test(String(err?.message || ''))) return;
        if (opts.stillWanted && !opts.stillWanted()) return;
        const attempt = (opts._diskRetries || 0) + 1;
        if (attempt > StreamRecorder.DISK_RETRY_MAX) {
            console.error(`[VOD] Giving up on recording stream ${streamId} — Media still refusing for disk space after ${attempt - 1} retries`);
            return;
        }
        this._clearDiskRetry(streamId);
        const timer = setTimeout(async () => {
            this._diskRetryTimers.delete(streamId);
            const live = await db.getStreamById(streamId);
            if (!live || !live.is_live) return;
            console.log(`[VOD] Retrying recording start for stream ${streamId} (disk-space retry ${attempt}/${StreamRecorder.DISK_RETRY_MAX})`);
            this.startRecording(streamId, protocol, endpoint, { ...opts, _diskRetries: attempt }).catch((e) => console.warn(`[VOD] disk-retry start failed for stream ${streamId}:`, e.message));
        }, StreamRecorder.DISK_RETRY_DELAY_MS);
        if (timer.unref) timer.unref();
        this._diskRetryTimers.set(streamId, timer);
        console.warn(`[VOD] Will retry recording for stream ${streamId} in ${StreamRecorder.DISK_RETRY_DELAY_MS / 60000} min (disk-space refusal, attempt ${attempt}/${StreamRecorder.DISK_RETRY_MAX})`);
    }

    _clearDiskRetry(streamId) {
        const timer = this._diskRetryTimers.get(streamId);
        if (timer) { clearTimeout(timer); this._diskRetryTimers.delete(streamId); }
    }

    async _createVod(streamId, stream, rec, opts) {
        // A reconnect can reuse a previously selected VOD mode. Do not admit new
        // timeline retention after policy was disabled or cannot be verified. The
        // ordinary recorder still gets its existing visibility fallback.
        const policy = utcTimeline.enabled() && rec.mode === 'vod' && !rec.clipsOnly &&
            (rec.type === 'rtmp' || rec.type === 'rtp') &&
            await utcTimeline.readPolicy(streamId).catch(() => null);
        const requestTimeline = policy && Number(policy.user_id) === Number(stream.user_id);
        let visibility = requestTimeline ? policy.visibility : await db.resolveStreamVodVisibility(stream);
        const { id } = await media.createVod({
            title: this._title(stream, opts),
            stream_id: streamId,
            stream_key: rec.endpoint?.streamKey || stream.managed_stream_key || undefined,
            managed_stream_id: stream.managed_stream_id || undefined,
            user_id: stream.user_id,
            clips_only: rec.clipsOnly || undefined,
            visibility,
            meta: {
                protocol: rec.protocol,
                mode: rec.mode,
                clips_only: rec.clipsOnly,
                part: rec.part,
                // Only admission intent. The Live stream id and this Media VOD establish lineage;
                // a verified, sample-aligned Media epoch supplies time. Never send Live's start as an anchor.
                ...(requestTimeline ? { timeline_v1_requested: true } : {}),
            },
        });
        rec.vodId = id;
        rec.visibility = visibility;   // what a live card may preview (media-proxy/live-preview.js)
        // Asked again once Media answered (the timeline branch too): an agent stream made private while its VOD was
        // being made records private (plan 319). A narrowing Media refused is written down for the agent sweep, which
        // tries it again even after the stream ended or the process restarted.
        if (visibility !== 'private' && stream.managed_stream_id
            && await db.resolveStreamVodVisibility(stream) === 'private') {
            visibility = rec.visibility = 'private';
            await media.updateVod(id, { visibility }).catch(async (err) => {
                console.warn(`[VOD] stream ${streamId}: vod ${id} not made private yet:`, err.message);
                await require('../agent-streams/recording-privacy').queue(stream.managed_stream_id, id)
                    .catch((e) => console.warn(`[VOD] stream ${streamId}: vod ${id} narrowing not written down:`, e.message));
            });
        }
        // Remember what the recording was created with: a missing mirror row must not let a private-at-creation
        // recording look public to later readers (the AI viewer memory fold, Rundown episode audiences). Seed only:
        // a later part never overwrites the audience the stream's recording already has.
        if (!rec.clipsOnly) {
            try { await require('../rundown/visibility').seedVodVisibility(streamId, visibility); } catch { /* best effort */ }
        }
        return id;
    }

    async _startRtmpRecording(streamId, stream, rec, endpoint, opts = {}) {
        if (!endpoint.streamKey) throw new Error('RTMP recording needs a stream key');
        const config = require('../config');
        rec.container = 'mp4';   // Media's RTMP pull writes a fragmented MP4
        await this._createVod(streamId, stream, rec, rec);
        if (rec._cancel || (opts.stillWanted && !opts.stillWanted())) return this._abort(streamId, rec);
        // Media's answer waited too: a publisher that sent nothing meanwhile gets no pull of the server's cached last
        // seconds. The empty part goes and the 15 s check waits for media again.
        if (this._awaitRtmpMedia(streamId, opts.mediaFlow, opts.stillWanted || (() => true))) return this._abort(streamId, rec);
        const rtmpUrl = `rtmp://127.0.0.1:${config.rtmp.port}/live/${endpoint.streamKey}`;
        await media.ingestRtmp(rec.vodId, rtmpUrl);
        if (rec._cancel) return; // The old part is already being finalized; do not announce it as started.
        this._partStarted(stream, rec);
        console.log(`[VOD] Media RTMP ingest started: stream ${streamId} to vod ${rec.vodId} (${rec.mode})`);
    }

    /**
     * JSMPEG: Media pulls the relay's MPEG-TS from 127.0.0.1 (the URLs hold the stream key: never log them). A Media
     * without the route (404) is one clear line and no ghost VOD.
     */
    async _startMpegtsRecording(streamId, stream, rec, endpoint, opts = {}) {
        if (!endpoint.streamKey) throw new Error('JSMPEG recording needs a stream key');
        const sources = require('./jsmpeg-relay').recordingSources(endpoint.streamKey);
        if (!sources) {
            console.warn(`[VOD] No JSMPEG publisher is sending for stream ${streamId}: recording not started`);
            return this._abort(streamId, rec);
        }
        if (Date.now() < this._mpegtsMissingUntil) return this._abort(streamId, rec);   // said once already
        rec.container = 'mp4';   // encoded to H.264 + AAC in a fragmented MP4 by Media
        await this._createVod(streamId, stream, rec, rec);
        if (rec._cancel || (opts.stillWanted && !opts.stillWanted())) return this._abort(streamId, rec);
        const askedAt = Date.now();
        try {
            await media.ingestMpegts(rec.vodId, sources);
        } catch (err) {
            if (err?.status !== 404) throw err;
            this._mpegtsMissingUntil = Date.now() + StreamRecorder.MPEGTS_MISSING_RETRY_MS;
            console.error(`[VOD] OpenVibe.Media has no MPEG-TS ingest (404 on /ingest/mpegts): JSMPEG stream ${streamId} is not recorded; asking again in ${StreamRecorder.MPEGTS_MISSING_RETRY_MS / 60000} min`);
            return this._abort(streamId, rec);
        }
        // The VOD's time 0 is where the relay's bytes for Media start (the kept head of the publisher's request, or when
        // Media's pull came): wait up to 2 s for that pull, which mostly comes just after the 202.
        const relay = require('./jsmpeg-relay');
        let from = relay.readerStartedAt(endpoint.streamKey, sources.url, askedAt);
        for (let i = 0; from == null && !rec._cancel && i < StreamRecorder.MPEGTS_PULL_WAIT_MS / 100; i++) {
            await new Promise((resolve) => { const t = setTimeout(resolve, 100); if (t.unref) t.unref(); });
            from = relay.readerStartedAt(endpoint.streamKey, sources.url, askedAt);
        }
        if (rec._cancel) return;
        rec.mediaStartedAt = from ?? (sources.from && Date.now() - sources.from <= relay.HEAD_MS ? sources.from : Date.now());
        this._partStarted(stream, rec);
        console.log(`[VOD] Media MPEG-TS ingest started: stream ${streamId} to vod ${rec.vodId} (${sources.audioUrl ? 'picture and sound ports' : 'one port'}, ${rec.mode})`);
        this._tellBroadcaster(streamId, { type: 'recording-status', state: 'recording' });
    }

    /**
     * Wait for a producer of one kind that is really sending (transport up, new RTP observed), polling every 150 ms.
     * The newest producer is the one to record — a roll exists to move to it — so while it may still come up an older
     * one that still sends is not taken; a newest producer that is dead does not hold the start up. Null on timeout
     * (or when the recording was stopped meanwhile) with nothing sending.
     */
    async _waitForSendingProducer(roomId, kind, timeoutMs, rec, streamId, { stopIfAbsent = false, targetId, stillWanted, onPoll, sharedSamples } = {}) {
        // Each start/roll must see new media of its own. One packet within the wait suffices even on a static screen.
        const samples = sharedSamples || new Map();
        const webrtcSFU = require('./webrtc-sfu');
        const deadline = Date.now() + timeoutMs;
        try {
            for (;;) {
                if (rec._cancel || this.activeRecordings.get(streamId) !== rec || (stillWanted && !stillWanted())) return null;
                if (onPoll) await onPoll();
                let list = [];
                try { list = await webrtcSFU.producerLiveness(roomId, kind, samples, { deadline, targetId }); } catch { list = []; }   // newest first
                if (targetId) list = list.filter((p) => p.id === targetId);
                const newest = list.find((p) => p.state !== 'dead');
                if (!newest && (list.length || stopIfAbsent)) return null;
                const stillSending = (p) => p.state === 'sending' && webrtcSFU.producerEvidenceCurrent(roomId, p);
                if (newest && stillSending(newest)) return newest;
                const older = list.find(stillSending) || null;
                if (Date.now() >= deadline) return older;
                // Cap the poll at the time left: a long poll must not outlast the wait it serves
                // (the deadline check above runs on the next loop, so an uncapped sleep would
                // overshoot the caller's timeout by up to a whole poll).
                await new Promise((resolve) => { const t = setTimeout(resolve, Math.min(StreamRecorder.MEDIA_POLL_MS, Math.max(0, deadline - Date.now()))); if (t.unref) t.unref(); });
            }
        } finally {
            if (!sharedSamples) webrtcSFU.closeProducerProbes(samples);
        }
    }

    async _startRtpRecording(streamId, stream, rec, replacement = null) {
        const webrtcSFU = require('./webrtc-sfu');
        const roomId = `stream-${streamId}`;

        // Wait for a producer that is really sending: its transport is up and a new RTP media payload has arrived. waitForProducer
        // and findProducerByKind answer with the newest producer open even when none is up, and a part started on a
        // producer whose transport is dead, or never connected, records nothing and ends as a zero-byte VOD (8 streams
        // in the week to 2026-12-17, 3400 and 3309 for their whole length). Without a picture, a stream that has sound
        // records its sound (stream 2827, 2026-10-30, had no VOD at all: the camera never reached the server, and this
        // gave up), and the recording rolls to a part with the picture when a camera arrives (_installProducerWatch).
        const ownsStart = () => !rec._cancel && this.activeRecordings.get(streamId) === (replacement?.old || rec)
            && !replacement?.old._rolling;
        const current = (p) => webrtcSFU.producerEvidenceCurrent(roomId, p);
        let videoProducer, audioProducer;
        if (replacement) {
            const retainedKind = replacement.kind === 'video' ? 'audio' : 'video';
            let retained = replacement.old.sources[retainedKind];
            if (retained && !current(retained)) {
                const incumbent = retained;
                const mayRecover = () => webrtcSFU.producerMayRecover(roomId, incumbent);
                const timeoutMs = retainedKind === 'video' ? StreamRecorder.VIDEO_WAIT_MS : StreamRecorder.AUDIO_WAIT_MS;
                const stillWanted = () => replacement.stillWanted() && current(replacement.target);
                // A stale epoch is not a dead track. If it can still recover, protect that exact
                // producer while the old part stays on, even when it doesn't send before timeout.
                retained = mayRecover() ? await this._waitForSendingProducer(roomId, retainedKind, timeoutMs, replacement.old, streamId, {
                    targetId: incumbent.id, stopIfAbsent: true, stillWanted,
                }) : null;
                if (!current(retained)) {
                    if (mayRecover()) return;
                    // The former sibling is definitively gone. Prefer a newly proven sibling, but
                    // permit a single-track part when there is none rather than strand the good track.
                    retained = await this._waitForSendingProducer(roomId, retainedKind, timeoutMs, replacement.old, streamId, {
                        stopIfAbsent: true, stillWanted, sharedSamples: replacement.siblingSamples,
                    });
                    if (!current(retained) && mayRecover()) return;
                }
            }
            videoProducer = replacement.kind === 'video' ? replacement.target : retained;
            audioProducer = replacement.kind === 'audio' ? replacement.target : retained;
        } else {
            videoProducer = await this._waitForSendingProducer(roomId, 'video', StreamRecorder.VIDEO_WAIT_MS, rec, streamId);
            if (!ownsStart()) return;
            // Audio can show up a few seconds after video. If there is no video, wait only on audio that exists.
            audioProducer = await this._waitForSendingProducer(roomId, 'audio', StreamRecorder.AUDIO_WAIT_MS, rec, streamId, { stopIfAbsent: !videoProducer });
        }
        if (!ownsStart() || (replacement && (!replacement.stillWanted() || !current(replacement.target)))) return;
        if (!current(videoProducer)) videoProducer = null;
        if (!current(audioProducer)) audioProducer = null;
        if (!videoProducer && !audioProducer) {
            console.warn(`[VOD] No producer is sending for stream ${streamId}: recording not started`);
            return this._abort(streamId, rec);
        }
        if (!videoProducer) {
            console.warn(`[VOD] No video producer is sending for stream ${streamId}: recording its sound alone until a camera arrives`);
            rec.audioOnly = true;
        }
        rec.videoProducerId = videoProducer ? videoProducer.id : null;
        rec.audioProducerId = audioProducer ? audioProducer.id : null;
        rec.audioSettled = true;

        // Codec info for Media's SDP: mimeType/clockRate from the producer; payload type
        // from the router's preferred PT (that's what the PlainRTP consumer will emit).
        // TODO(contract): rtp/start wants codec params before the consumer exists — the
        // payloadType is predicted from router capabilities and verified after consume.
        const room = webrtcSFU.rooms?.get(roomId);
        const routerCodecs = room?.router?.rtpCapabilities?.codecs || [];
        const codecInfo = (producerInfo, kind) => {
            if (!producerInfo || !room) return null;
            const entry = room.producers.get(producerInfo.id);
            const pCodec = entry?.producer?.rtpParameters?.codecs?.[0];
            if (!pCodec) return null;
            const routerMatch = routerCodecs.find(rc => rc.mimeType.toLowerCase() === pCodec.mimeType.toLowerCase());
            return {
                payloadType: routerMatch?.preferredPayloadType || pCodec.payloadType,
                codec: (pCodec.mimeType || `${kind}/unknown`).split('/')[1],
                clockRate: pCodec.clockRate,
                ...(kind === 'audio' && pCodec.channels ? { channels: pCodec.channels } : {}),
            };
        };
        const video = videoProducer ? codecInfo(videoProducer, 'video') : null;
        const audio = codecInfo(audioProducer, 'audio');
        if (videoProducer && !video) {
            console.warn(`[VOD] Could not resolve video codec info for stream ${streamId} — recording not started`);
            return this._abort(streamId, rec);
        }
        if (!audio) {
            if (!video || (replacement && audioProducer)) {
                console.warn(`[VOD] Could not resolve audio codec info for stream ${streamId} — recording not started`);
                return this._abort(streamId, rec);
            }
            audioProducer = null;
            rec.audioProducerId = null;
        }

        rec.container = this.rtpContainer(video);
        const sourcesCurrent = () => ownsStart() && (!replacement || replacement.stillWanted())
            && (!videoProducer || current(videoProducer)) && (!audioProducer || current(audioProducer));
        await this._createVod(streamId, stream, rec, rec);
        if (!sourcesCurrent()) return this._abort(streamId, rec);

        const { videoPort, audioPort } = await media.ingestRtpStart(rec.vodId, { video: video || undefined, audio: audio || undefined });

        const webrtcState = { roomId, videoTransportId: null, audioTransportId: null };
        // On a media plane each plain transport carries the recording, so the next Live takes it back (adoptPlaneRecordings).
        const carry = (kind, producer, every = 0) => (!this._onMediaPlane() ? {} : { appData: { recording: {
            streamId, vodId: rec.vodId, part: rec.part, mode: rec.mode, why: rec.why, baseTitle: rec.baseTitle,
            protocol: rec.protocol, startedAt: rec.startedAt, audioOnly: !!rec.audioOnly, container: rec.container, visibility: rec.visibility, kind, producerId: producer.id, keyframeEverySec: every,
        } } });
        let oldPauseAttempted = false;
        let cutoverAt;
        try {
            if (!sourcesCurrent() || (video && !videoPort) || (audio && !audioPort)) throw new Error('recording sources or ingest ports unavailable');
            // Media listens on 127.0.0.1:<port> (RTCP on port+1 — Media allocates its
            // ingest pool in rtp/rtcp pairs, mirroring the inherited recorder).
            if (videoProducer && videoPort) {
                const videoConsumer = await webrtcSFU.createPlainConsumer(
                    roomId, videoProducer.id, '127.0.0.1', videoPort, videoPort + 1,
                    { keyframeEverySec: StreamRecorder.KEYFRAME_SEC, paused: true, ...carry('video', videoProducer, StreamRecorder.KEYFRAME_SEC) }
                );
                webrtcState.videoTransportId = videoConsumer.transportId;
                if (video.payloadType !== videoConsumer.payloadType) {
                    console.warn(`[VOD] stream ${streamId}: predicted video PT ${video.payloadType} != consumer PT ${videoConsumer.payloadType} — Media ingest may mis-map`);
                }
            }
            if (audio && audioPort) {
                if (!sourcesCurrent()) throw new Error('recording sources changed during video wiring');
                const audioConsumer = await webrtcSFU.createPlainConsumer(
                    roomId, audioProducer.id, '127.0.0.1', audioPort, audioPort + 1, { paused: true, ...carry('audio', audioProducer) }
                );
                webrtcState.audioTransportId = audioConsumer.transportId;
            }
            if (!sourcesCurrent()) throw new Error('recording sources changed during ingest wiring');
            if (replacement) {
                oldPauseAttempted = true;
                await this._setPlainConsumersPaused(replacement.old.webrtcState, true);
                if (!sourcesCurrent()) throw new Error('recording sources changed before cutover');
            }
            // Start clocks at the transfer, not at Media's provisional VOD/start call or consumer construction.
            cutoverAt = Date.now();
            await this._setPlainConsumersPaused(webrtcState, false);
            if (!sourcesCurrent()) throw new Error('recording sources changed during activation');
        } catch (err) {
            console.error(`[VOD] PlainRTP wiring to Media failed for stream ${streamId}:`, err.message);
            this._closePlainConsumers(webrtcState);
            if (oldPauseAttempted && ownsStart()) {
                await this._setPlainConsumersPaused(replacement.old.webrtcState, false).catch(() => {});
            }
            await media.ingestRtpStop(rec.vodId).catch(() => {});
            return this._abort(streamId, rec);
        }

        if (replacement) {
            this.stopRecording(streamId, cutoverAt);
            this.activeRecordings.set(streamId, rec);
        }
        rec.mediaStartedAt = cutoverAt;
        if (this._onMediaPlane()) {
            for (const id of [webrtcState.videoTransportId, webrtcState.audioTransportId].filter(Boolean)) {
                webrtcSFU.tagPlainTransport(roomId, id, { mediaStartedAt: cutoverAt })
                    .catch((e) => console.warn(`[VOD] stream ${streamId}: start time not written to the media plane: ${e.message}`));
            }
        }
        rec.sources = { video: videoProducer, audio: audioProducer };
        rec.webrtcState = webrtcState;
        this._partStarted(stream, rec);
        this._watchForSending(streamId, rec);
        for (const req of replacement?.old._replacementRequests?.values() || []) {
            if (rec.sources[req.kind]?.id !== req.producerId) this._queueTrackReplacement(streamId, rec, req.kind, req.producerId, req.why);
        }
        console.log(`[VOD] Media RTP ingest started: stream ${streamId} to vod ${rec.vodId} (${videoPort ? `v:${videoPort}` : 'audio only'}${audioPort ? ` a:${audioPort}` : ''}, ${rec.mode})`);
        this._tellBroadcaster(streamId, { type: 'recording-status', state: 'recording' });
    }

    /**
     * The recording's footage starts now (Media is ingesting): mediaStartedAt is its time 0, which a live clip measures
     * from (startedAt is earlier by the VOD creation and the wait for the microphone), and the stream's history notes the
     * part (stream-history.js), so stream time can be turned into this VOD's time later.
     */
    _partStarted(stream, rec) {
        this._pendingParts.delete(stream.id);
        if (!rec.mediaStartedAt) rec.mediaStartedAt = Date.now();
        if (rec.clipsOnly) return;
        require('./stream-history').partStarted(stream, { vodId: rec.vodId, part: rec.part, why: rec.why, atMs: rec.mediaStartedAt }).catch(() => {});
    }

    /** The file Media writes for an RTP recording (OpenVibe.Media vod/recorder.js startRtp): H.264 is copied into a
     *  fragmented MP4, VP8/VP9 (or sound alone) into WebM. Only the MP4 has a DVR playlist (media-proxy/live-preview.js). */
    rtpContainer(video) {
        return video && /h264/i.test(String(video.codec || '')) ? 'mp4' : 'webm';
    }

    async _setPlainConsumersPaused(state, paused) {
        if (!state) return;
        const sfu = require('./webrtc-sfu');
        const ids = [state.videoTransportId, state.audioTransportId].filter(Boolean);
        const results = await Promise.allSettled(ids.map((id) => sfu.setPlainConsumerPaused(state.roomId, id, paused)));
        const error = results.find((result) => result.status === 'rejected');
        if (error) throw error.reason;
    }

    _closePlainConsumers(webrtcState) {
        if (!webrtcState) return;
        try {
            const webrtcSFU = require('./webrtc-sfu');
            if (webrtcState.videoTransportId) { try { webrtcSFU.closePlainConsumer(webrtcState.roomId, webrtcState.videoTransportId); } catch { /* */ } }
            if (webrtcState.audioTransportId) { try { webrtcSFU.closePlainConsumer(webrtcState.roomId, webrtcState.audioTransportId); } catch { /* */ } }
        } catch { /* */ }
    }

    async _abort(streamId, rec) {
        this._stopWatching(rec);
        if (this.activeRecordings.get(streamId) === rec) this.activeRecordings.delete(streamId);
        if (rec.vodId) {
            // Recording never really started — drop the empty VOD shell in Media.
            await media.deleteVod(rec.vodId).catch(() => {});
        }
    }

    /**
     * Register a browser-chunk-upload recording (driven by media-proxy/vods.js) so
     * finalize/stale-cleanup and the live auto-clip job can see it.
     */
    registerChunkSession(streamId, vodId, visibility) {
        if (this.activeRecordings.has(streamId)) return this.activeRecordings.get(streamId);
        const rec = {
            vodId, protocol: 'browser', endpoint: {}, mode: 'vod', clipsOnly: false, container: 'webm', visibility,
            startedAt: Date.now(), part: 1, baseTitle: null, type: 'chunks', webrtcState: null,
        };
        this.activeRecordings.set(streamId, rec);
        rec.mediaStartedAt = rec.startedAt;
        db.getStreamById(streamId).then((stream) => { if (stream) this._partStarted(stream, rec); }).catch(() => {});
        return rec;
    }

    /**
     * Is LIVE_MEDIA_PLANE on (docs/media-plane.md)? Its client is already loaded by webrtc-sfu.js, so off this is main's
     * path exactly; a client that cannot load counts as off, as an OpenRestream lookup that fails counts as "not elsewhere".
     */
    _onMediaPlane() {
        try { return require('../media-plane/client').enabled(); } catch { return false; }
    }

    /** A stream on the plane attached now, which is from before step 2 (asked only with the switch on). */
    _planeCannotRecord(roomId) {
        const sfu = require('./webrtc-sfu');
        return !!sfu.worker?.attached && !sfu.onLocal?.(roomId) && !this._planeRecords(roomId);
    }

    /** Does the media plane attached now carry plain RTP (step 2), so a WebRTC recording lives in it? */
    _planeRecords(roomId) {
        try {
            const sfu = require('./webrtc-sfu'), worker = sfu.worker;
            return !!(worker && worker.attached && Array.isArray(worker.can) && worker.can.includes('plain')) && !sfu.onLocal?.(roomId);
        } catch { return false; }
    }

    /**
     * After Live (re)attaches to a media plane (webrtc-sfu.js _adoptPlane): the recordings the plane still sends to
     * Media are this process's again, in the same VOD and part, so the replay has no seam and the reconcile finds the
     * stream recording (no second VOD). Per stream the newest part still sending is kept. A part that never began
     * sending (Live stopped in the middle of its start) is dropped, as a failed start is; any other part, or one whose
     * stream is no longer live, is finished.
     * @param {Array<{ roomId, transport, consumer, streamId, vodId, part, mode, kind, mediaStartedAt }>} carried
     */
    async adoptPlaneRecordings(carried = []) {
        const { readOnce, askAgain } = require('../media-plane/ask-again');
        const parts = new Map();
        for (const c of carried) {
            if (!c.vodId || !Number(c.streamId)) { try { c.transport.close(); } catch { /* gone */ } continue; }
            let p = parts.get(c.vodId);
            if (!p) {
                p = { streamId: Number(c.streamId), began: !!c.mediaStartedAt, sending: false, rec: {
                    vodId: c.vodId, protocol: c.protocol || 'webrtc', endpoint: {}, mode: c.mode || 'vod', clipsOnly: c.mode === 'clips',
                    startedAt: Number(c.startedAt) || Date.now(), part: Number(c.part) || 1, why: c.why || null, baseTitle: c.baseTitle || null,
                    type: 'rtp', webrtcState: { roomId: c.roomId, videoTransportId: null, audioTransportId: null }, _cancel: false,
                    mediaStartedAt: Number(c.mediaStartedAt) || null, audioOnly: !!c.audioOnly, audioSettled: true,
                    container: c.container || undefined, visibility: c.visibility || undefined,
                    videoProducerId: null, audioProducerId: null, sources: { video: null, audio: null },
                } };
                parts.set(c.vodId, p);
            }
            const kind = c.kind === 'audio' ? 'audio' : 'video';
            p.rec.webrtcState[`${kind}TransportId`] = c.transport.id;
            const consumer = c.consumer;
            if (!consumer || consumer.closed || consumer.paused) continue;
            p.sending = p.began = true;
            p.rec[`${kind}ProducerId`] = consumer.producerId;
            const entry = require('./webrtc-sfu').rooms.get(c.roomId)?.producers.get(consumer.producerId);
            p.rec.sources[kind] = { id: consumer.producerId, peerId: entry?.peerId, transportId: entry?.transportId, state: 'sending' };
            // Without its evidence a carried source never read as healthy: the producer watch took a healthy recording
            // for one that lost its track, and a second track on the same transport started a needless part.
            require('./webrtc-sfu').adoptSourceEvidence(c.roomId, p.rec.sources[kind]);
        }
        const keep = new Map();   // streamId → the part that goes on
        for (const p of parts.values()) {
            const best = keep.get(p.streamId);
            const at = (x) => x.rec.mediaStartedAt || x.rec.startedAt;
            if (p.sending && (!best || at(p) > at(best))) keep.set(p.streamId, p);
        }
        for (const p of parts.values()) {
            const { streamId, rec } = p;
            const had = this.activeRecordings.get(streamId);
            if (had && had.vodId === rec.vodId) {   // attached again, same process: the sources as the plane has them now
                had.webrtcState = rec.webrtcState;
                had.sources = rec.sources;
                continue;
            }
            const read = () => db.getStreamById(streamId);
            const answer = keep.get(streamId) === p && !had ? await readOnce(read) : { value: null };
            // A failed read is no answer: the part that sends goes on as the stream's recording (no second VOD, the Clip
            // button works), and is finished only if the database, asked again, says the stream ended meanwhile.
            const unsure = 'error' in answer, stream = answer.value;
            // A recording this process started meanwhile (the read above yields) is the newer one: it wins.
            if ((unsure || (stream && Number(stream.is_live) === 1)) && !this.activeRecordings.has(streamId)) {
                if (!rec.mediaStartedAt) rec.mediaStartedAt = rec.startedAt;
                this.activeRecordings.set(streamId, rec);
                this._installProducerWatch();
                this._watchForSending(streamId, rec);
                console.log(`[VOD] Recording of stream ${streamId} carried on by the media plane (vod ${rec.vodId}, part ${rec.part})`);
                if (unsure) {
                    const current = () => this.activeRecordings.get(streamId) === rec;
                    askAgain(read, { label: `[VOD] Recording of stream ${streamId}`, firstError: answer.error, stillAsking: current })
                        .then((again) => {
                            if (!again || !current() || Number(again.value?.is_live) === 1) return;
                            console.log(`[VOD] Stream ${streamId} ended while Live was away: its recording is finished (vod ${rec.vodId})`);
                            this.stopRecording(streamId);
                        })
                        .catch((err) => console.warn(`[VOD] Stream ${streamId}: attach check failed:`, err && err.message));
                }
            } else if (p.began) {
                this._finishPart(streamId, rec);
            } else {
                this._closePlainConsumers(rec.webrtcState);
                await media.ingestRtpStop(rec.vodId).catch(() => {});
                await this._abort(streamId, rec);
            }
        }
    }

    /** Does another service record this stream (OpenRestream owns its ingest)? */
    async _recordedElsewhere(streamId) {
        try { return await require('../openre/mirror').ownsStream(streamId); } catch { return false; }
    }

    /**
     * Another service's recording of this stream (OpenRestream's of a robot or WHIP session) becomes the stream's active
     * recording, so everything that asks for it (the Clip button, auto-clips, live previews)
     * finds it. The finalized replay is imported separately; Live never stops or finalizes it.
     */
    adoptExternal(streamId, { vodId, source = 'external', startedAtMs = Date.now(), protocol = 'webrtc', mode = 'vod' } = {}) {
        streamId = Number(streamId);
        if (!streamId || !vodId) return null;
        const had = this.activeRecordings.get(streamId);
        if (had && String(had.vodId) === String(vodId)) return had;
        if (had && had.type !== 'external') return had;   // Live records it itself: leave that recording alone
        const rec = {
            vodId: String(vodId), protocol, endpoint: {}, mode, clipsOnly: mode === 'clips', source,
            startedAt: startedAtMs, part: had ? (had.part || 1) + 1 : 1, baseTitle: null, type: 'external', webrtcState: null,
        };
        rec.mediaStartedAt = startedAtMs;
        this.activeRecordings.set(streamId, rec);
        this._healAttempts.delete(streamId);
        console.log(`[VOD] Stream ${streamId} is recorded by ${source} (vod ${rec.vodId})`);
        return rec;
    }

    getActiveRecording(streamId) {
        return this.activeRecordings.get(streamId) || null;
    }

    canServerClip(streamId) {
        const rec = this.getActiveRecording(streamId);
        return !!(rec?.vodId && rec.mediaStartedAt && !rec._cancel);
    }

    isRecording(streamId) { return this.activeRecordings.has(streamId); }
    isActivelyRecording(streamId) { return this.activeRecordings.has(streamId); }

    /**
     * A browser broadcaster's camera or microphone arrived over the SFU (broadcast-server's sfu-produce): record from now.
     * That path had no start of its own (WHIP, RTMP and JSMpeg do), so a browser stream waited for the 45 s reconcile:
     * on 11-19 stream 3060's recording began 28 s after the stream (74 of its 95 s recorded), and a stream shorter than
     * the wait was not recorded at all. Video and audio arrive together: one start. Never rejects.
     */
    async startOnProduce(streamId) {
        if (this.activeRecordings.has(streamId) || this._produceStarts.has(streamId)) return;
        const claim = {};
        this._produceStarts.set(streamId, claim);
        try {
            const stream = await db.getStreamById(streamId);
            if (!stream || Number(stream.is_live) !== 1 || !WEBRTC_PROTOCOLS.has(stream.protocol)
                || this._produceStarts.get(streamId) !== claim) return;
            const mode = await db.resolveStreamRecordingMode(stream);
            if (mode === 'none' || this._produceStarts.get(streamId) !== claim || this.activeRecordings.has(streamId)) return;
            await this.startRecording(streamId, stream.protocol, {}, { mode });
        } catch (e) {
            console.warn(`[VOD] start on produce failed for stream ${streamId}:`, e.message);
        } finally {
            if (this._produceStarts.get(streamId) === claim) this._produceStarts.delete(streamId);
        }
    }
    /**
     * The JSMPEG relay saw the first picture or sound of a publisher request (first-media.jsmpegRequestNotifier): record
     * the key's live stream from now, in its slot's recording mode. Before, only opening the endpoint page started it.
     * Waits JSMPEG_SETTLE_MS first, so sound sent to the audio port alongside the picture is in the recording. Never rejects.
     * Every answer about the mode goes to the relay (recordingObserved), which keeps bytes for the recording only while
     * it is on; the mode is asked again after the wait, so turning recording off meanwhile starts nothing.
     */
    async startOnJsmpegMedia(streamKey) {
        if (!streamKey || this._jsmpegStarts.has(streamKey)) return;
        this._jsmpegStarts.add(streamKey);
        try {
            const relay = require('./jsmpeg-relay');
            const id = await require('./first-media').jsmpegStreamIdForKey(streamKey, { live: true });
            if (!id || this.activeRecordings.has(id) || this._startClaims.has(id)) return;
            const modeNow = async () => {
                const askedAt = Date.now();
                const stream = await db.getStreamById(id);
                const mode = !stream || Number(stream.is_live) !== 1 || stream.protocol !== 'jsmpeg' ? null : await db.resolveStreamRecordingMode(stream);
                relay.recordingObserved(streamKey, mode != null && mode !== 'none', askedAt);
                return mode;
            };
            if ((await modeNow() || 'none') === 'none') return;
            await new Promise((resolve) => { const t = setTimeout(resolve, StreamRecorder.JSMPEG_SETTLE_MS); if (t.unref) t.unref(); });
            if (this.activeRecordings.has(id)) return;
            const mode = await modeNow();
            if (!mode || mode === 'none' || this.activeRecordings.has(id)) return;
            await this.startRecording(id, 'jsmpeg', { streamKey }, { mode, stillWanted: () => !!relay.recordingSources(streamKey) });
        } catch (e) {
            console.warn('[VOD] JSMPEG start on first media failed:', e.message);
        } finally {
            this._jsmpegStarts.delete(streamKey);
        }
    }

    /**
     * Whether the key's live JSMPEG stream records now (its recording mode is not 'none'): the relay asks at each
     * publisher request, before reading its first byte. False when there is no such stream or it cannot be read.
     */
    async jsmpegRecordingWanted(streamKey) {
        try {
            const id = await require('./first-media').jsmpegStreamIdForKey(streamKey, { live: true });
            const stream = id ? await db.getStreamById(id) : null;
            if (!stream || Number(stream.is_live) !== 1 || stream.protocol !== 'jsmpeg') return false;
            return await db.resolveStreamRecordingMode(stream) !== 'none';
        } catch {
            return false;
        }
    }

    isFinalizingStream(streamId) { return !this.activeRecordings.has(streamId) && this._finalizing.has(streamId); }

    /**
     * Stop (and finalize) the recording for a stream. Safe to call repeatedly.
     */
    stopRecording(streamId, stoppedAt = Date.now()) {
        this._startClaims.delete(streamId);
        this._produceStarts.delete(streamId);
        this._clearDiskRetry(streamId); // stream ending cancels any pending disk-space retry
        const rec = this.activeRecordings.get(streamId);
        // A part a roll is still waiting to start goes on with the stream (the roll's own stop keeps it). Any other
        // stop is the stream ending, or the recording being dropped: nothing is waiting to continue.
        if (!rec || !rec._rolling) this._pendingParts.delete(streamId);
        if (!rec) return;
        this._stopWatching(rec);
        rec._cancel = true;
        this.activeRecordings.delete(streamId);
        this._finishPart(streamId, rec, stoppedAt);
    }

    /** A part that is no longer the stream's recording: its consumers close, and Media finishes it (or drops a clips-only one). */
    _finishPart(streamId, rec, stoppedAt = Date.now()) {
        let finalizing = this._finalizing.get(streamId);
        if (!finalizing) this._finalizing.set(streamId, finalizing = new Set());
        finalizing.add(rec);
        const finish = (async () => {
            this._closePlainConsumers(rec.webrtcState);
            if (!rec.vodId) return;
            if (rec.type === 'external') return;   // its owner finalizes it; verified history is imported separately
            if (rec.mediaStartedAt && !rec.clipsOnly) {
                require('./stream-history').partEnded(streamId, rec.vodId, stoppedAt).catch(() => {});
                // The part's stills become the recording's hover pictures in Media (off unless LIVE_STILLS_TO_MEDIA=1; never waited on).
                try { require('./stills-to-media').partEnded(streamId, rec.vodId, { endedAt: stoppedAt }); } catch { /* never breaks the stop */ }
            }
            if (rec.type === 'rtp') {
                await media.ingestRtpStop(rec.vodId).catch((e) => console.warn(`[VOD] rtp stop failed (vod ${rec.vodId}):`, e.message));
            } else if (rec.type === 'chunks') {
                await media.finalizeVod(rec.vodId).catch((e) => console.warn(`[VOD] finalize failed (vod ${rec.vodId}):`, e.message));
            } else {
                await media.finalizeVod(rec.vodId).catch((e) => console.warn(`[VOD] finalize failed (vod ${rec.vodId}):`, e.message));
            }
            if (rec.clipsOnly) {
                // Ephemeral clips-only recording (VOD-disabled slot): never published — remove it.
                await media.deleteVod(rec.vodId).catch(() => {});
                console.log(`[VOD] Discarded ephemeral clips-only recording (vod ${rec.vodId}, stream ${streamId})`);
            } else {
                console.log(`[VOD] Recording stopped: stream ${streamId} to vod ${rec.vodId} (Media finalizing)`);
            }
        })();
        finish.catch(() => {}).finally(() => {
            finalizing.delete(rec);
            if (!finalizing.size) this._finalizing.delete(streamId);
        });
    }

    /**
     * Drop-in for the old vodRoutes.finalizeVodRecording(streamId): stop + finalize
     * whatever recording (server ingest or chunk session) is active for the stream.
     */
    async finalizeStream(streamId) {
        // Ending while either preflight is pending still cancels the start.
        this._startClaims.delete(streamId);
        this._produceStarts.delete(streamId);
        const rec = this.activeRecordings.get(streamId);
        if (!rec) return null;
        this.stopRecording(streamId);
        return { vodId: rec.vodId };
    }

    /**
     * Does this stream still have a source to record? The room keeps its state for the resume
     * grace, but with the producer gone there is no media: a new part would only fail after the
     * wait and leave the owner another empty part (production, 12-18: stream 3445 healed at
     * 08:52, 08:53 and 08:55, every attempt ending in "recording not started").
     */
    _hasLiveProducer(streamId) {
        try {
            const sfu = require('./webrtc-sfu');
            if (typeof sfu.hasProducers !== 'function') return true;
            return !!sfu.hasProducers('stream-' + streamId);
        } catch { return true; }
    }

    /**
     * An RTMP publisher still connected that sent nothing in the last 10 s (`flow`, first-media.js): no part now (Media
     * would record the server's cached last seconds, or nothing at all); the 15 s check starts it once media comes.
     * → true when the start waits for media
     */
    _awaitRtmpMedia(streamId, flow, stillWanted) {
        // No publisher's flow to ask (a start without one): nothing to wait for, and first-media is not loaded for it.
        if (!flow) { this._awaitingMedia.delete(streamId); return false; }
        const { mediaFlowing, MEDIA_FRESH_MS } = require('./first-media');
        if (mediaFlowing(flow)) { this._awaitingMedia.delete(streamId); return false; }
        if (!this._awaitingMedia.has(streamId)) console.log(`[VOD] No media from RTMP stream ${streamId} for ${MEDIA_FRESH_MS / 1000} s: no new part until it sends again`);
        this._awaitingMedia.set(streamId, () => mediaFlowing(flow) && stillWanted());
        return true;
    }

    /**
     * Heal recordings for live streams that should be recording but aren't (server
     * restart / Media restart). RTMP and JSMPEG re-point Media at the still-connected publisher;
     * WebRTC re-creates PlainRTP consumers via a fresh rtp ingest.
     */
    async reconcileLiveRecordings() {
        let streams;
        try { streams = await db.getLiveStreams(); } catch { return; }
        const now = Date.now();

        for (const stream of streams) {
            const sid = stream.id;
            if (this.isActivelyRecording(sid) || this._produceStarts.has(sid)) continue;

            let mode = 'none';
            const modeAskedAt = Date.now();
            try { mode = await db.resolveStreamRecordingMode(stream); } catch { /* */ }
            if (mode === 'none') continue;
            if (now - (this._healAttempts.get(sid) || 0) < 60000) continue;

            const proto = stream.protocol;
            if (await this._recordedElsewhere(sid)) continue;
            if (WEBRTC_PROTOCOLS.has(proto)) {
                // A part needs media. The RTMP branch below checks that its publisher is still
                // there; the WebRTC branch must check the same, or a stream whose broadcaster is
                // gone grows a new (empty) part on every heal.
                if (!this._hasLiveProducer(sid)) continue;
                this._healAttempts.set(sid, now);
                console.log(`[VOD] Auto-healing recording for live ${proto} stream ${sid} (mode: ${mode})`);
                try { await this.startRecording(sid, proto, {}, { mode }); }
                catch (e) { console.warn(`[VOD] heal failed for stream ${sid}:`, e.message); }
            } else if (proto === 'rtmp') {
                let streamKey, stillWanted, flow;
                try {
                    const rtmp = require('./rtmp-server');
                    if (rtmp && rtmp.activeStreams) {
                        for (const [key, info] of rtmp.activeStreams) {
                            if (info?.streamId === sid && info.recordingReady?.()) {
                                streamKey = key;
                                stillWanted = info.recordingReady;
                                flow = info.mediaFlow;
                                break;
                            }
                        }
                    }
                } catch { /* */ }
                if (!streamKey) { this._awaitingMedia.delete(sid); continue; } // Gone or its picture/timeout gate has not opened yet.
                // Connected but sending nothing (12-31): Media would record only the server's cached last seconds, a new
                // part every read timeout. None until media comes again; the 15 s check looks for it.
                if (this._awaitRtmpMedia(sid, flow, stillWanted)) continue;
                this._healAttempts.set(sid, now);
                console.log(`[VOD] Auto-healing RTMP recording for live stream ${sid} (mode: ${mode})`);
                try { await this.startRecording(sid, 'rtmp', { streamKey }, { mode, stillWanted, mediaFlow: flow }); }
                catch (e) { console.warn(`[VOD] heal failed for stream ${sid}:`, e.message); }
            } else if (proto === 'jsmpeg') {
                const relay = require('./jsmpeg-relay');
                let streamKey = stream.managed_stream_key;
                if (!streamKey) { try { streamKey = (await db.getUserById(stream.user_id))?.stream_key; } catch { /* */ } }
                if (!streamKey || !relay.recordingSources(streamKey)) {   // no publisher sending right now
                    // A channel whose publisher stopped sending: the 15 s check heals when it sends again.
                    if (streamKey && relay.channels?.has(streamKey)) this._awaitingMedia.set(sid, () => !!relay.recordingSources(streamKey));
                    else this._awaitingMedia.delete(sid);
                    continue;
                }
                this._awaitingMedia.delete(sid);
                relay.recordingObserved(streamKey, true, modeAskedAt);
                this._healAttempts.set(sid, now);
                console.log(`[VOD] Auto-healing JSMPEG recording for live stream ${sid} (mode: ${mode})`);
                try { await this.startRecording(sid, 'jsmpeg', { streamKey }, { mode, stillWanted: () => !!relay.recordingSources(streamKey) }); }
                catch (e) { console.warn(`[VOD] heal failed for stream ${sid}:`, e.message); }
            }
        }

        const liveIds = new Set(streams.map(s => s.id));
        for (const id of Array.from(this._healAttempts.keys())) if (!liveIds.has(id)) this._healAttempts.delete(id);
        for (const id of Array.from(this._pendingParts.keys())) if (!liveIds.has(id)) this._pendingParts.delete(id);
        for (const id of Array.from(this._awaitingMedia.keys())) if (!liveIds.has(id)) this._awaitingMedia.delete(id);
    }

    /**
     * The recordings Live thinks are running, checked against Media (every 15 s, server/index.js). A Media restart ends
     * every ingest, but its rows stay "recording" until Media's orphan sweep finalizes them about four minutes later,
     * and this map waited for that (onVodSettled) before the reconciler started the next part: a broadcast lost those
     * minutes (the owner, 2026-11-18: "it doesn't have the full VOD"; iZoR_One's 3058 lost 4.5 min between parts).
     * Now a part Media no longer records is finished at once (Media keeps what reached the disk) and the stream goes on
     * in a new part on the spot. Only an explicit `recording: false` counts: a Media that is down or too old to answer
     * changes nothing. Browser chunk sessions are not ingests and are left alone. → the stream ids resumed
     */
    async checkActiveRecordings({ now = Date.now(), minAgeMs = 30000 } = {}) {
        const resumed = [];
        for (const [sid, rec] of Array.from(this.activeRecordings)) {
            if (!rec || !rec.vodId || rec._cancel || (rec.type !== 'rtmp' && rec.type !== 'mpegts' && rec.type !== 'rtp')) continue;
            if (now - (Number(rec.startedAt) || now) < minAgeMs) continue;
            let status = null;
            try { status = await media.ingestStatus(rec.vodId); } catch { continue; }
            if (!status || status.recording !== false) continue;
            if (this.activeRecordings.get(sid) !== rec) continue;   // stopped or replaced meanwhile
            console.warn(`[VOD] Media is no longer recording stream ${sid} (vod ${rec.vodId}${status.row_recording ? ', left recording by a restart' : ''}): finishing that part and resuming in a new one`);
            this._closePlainConsumers(rec.webrtcState);
            this.activeRecordings.delete(sid);
            if (rec.mediaStartedAt && !rec.clipsOnly) {
                try { require('./stills-to-media').partEnded(sid, rec.vodId); } catch { /* never breaks the heal */ }
            }
            if (status.row_recording) media.finalizeVod(rec.vodId).catch(() => { /* Media's own sweep finalizes it */ });
            this._healAttempts.delete(sid);
            resumed.push(sid);
        }
        // A publisher that sent nothing for a while and sends again gets its next part now, not at the 45 s heal.
        let back = false;
        for (const [sid, flowing] of this._awaitingMedia) {
            if (this.activeRecordings.has(sid)) { this._awaitingMedia.delete(sid); continue; }
            // Handed to the reconcile once: it starts the part, or finds the stream no longer wants one (recording
            // switched off, recorded elsewhere) and the check does not reconcile again every 15 s.
            try { if (flowing()) { back = true; this._healAttempts.delete(sid); this._awaitingMedia.delete(sid); } } catch { this._awaitingMedia.delete(sid); }
        }
        if (resumed.length || back) await this.reconcileLiveRecordings();
        return resumed;
    }

    /**
     * Called by the Media webhook when a vod finishes/fails so state can't go stale. A part Media finished while it was
     * still active here ends here (the twin of checkActiveRecordings, whichever notices first): a ready one hands its
     * stills over the same way, before the next part's first still deletes them.
     */
    onVodSettled(vodId, { ready = false } = {}) {
        for (const [sid, rec] of this.activeRecordings) {
            if (rec.vodId === vodId) {
                this._closePlainConsumers(rec.webrtcState);
                this.activeRecordings.delete(sid);
                if (ready && rec.type !== 'external' && rec.mediaStartedAt && !rec.clipsOnly) {
                    try { require('./stills-to-media').partEnded(sid, rec.vodId); } catch { /* never breaks the event */ }
                }
                break;
            }
        }
    }

    stopAll() {
        this._startClaims.clear();
        this._produceStarts.clear();
        const plane = this._onMediaPlane();
        for (const [streamId, rec] of this.activeRecordings) {
            // A media plane goes on sending this part to Media while Live restarts; the next Live takes it back.
            if (plane && rec.type === 'rtp' && rec.webrtcState && this._planeRecords(rec.webrtcState.roomId) && rec.mediaStartedAt && !rec._rolling) {
                this._stopWatching(rec);
                this.activeRecordings.delete(streamId);
                continue;
            }
            this.stopRecording(streamId);
        }
    }
}

module.exports = new StreamRecorder();

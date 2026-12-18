'use strict';
/**
 * Is a live stream's sound reaching OpenVibe? (12-11: AlaBen's WHIP stream ran 22 minutes in digital silence, −91 dB
 * from its first second to its last, and nobody was told: not the streamer, not the viewers; MakaZS's last two RTMP
 * streams too.) Both ways in carried the track: the silence came from the streamer's setup (OBS with no audio source on
 * its output), which only the streamer can fix, so they have to hear about it while they are live.
 *
 * The speech capture's 10 s segments (server/ai/stream-audio.js, 16 kHz mono WAV after loudness normalisation, so a
 * quiet room is lifted and only true silence stays at zero) are measured as the timeline job takes them: the peak of the
 * 16-bit samples, in dBFS. A stream under SILENT_DB for a minute is silent:
 *   - its streamer gets one notification ("Your stream has no sound"), again only after sound came back and went;
 *   - GET /api/streams/:id/health and the player's Stream stats say "No sound from the streamer".
 * State lives in this process and is forgotten an hour after a stream's last segment; nothing runs on a timer.
 *
 * The alert is a KEYED notification (M28): `stream-no-sound:<channel>` is one row on Network, resolved when
 * real sound returns or the stream ends — a flapping setup updates the same alert instead of raining rows
 * (the ~20-row "no sound" spam of 12-16/17). The anti-spam state machine below still decides WHEN an upsert
 * is issued; Network decides what a repeat sighting does (count, no re-push).
 *
 * Quiet on purpose is not a fault (the owner, 12-17: "my stream is just quiet, my mic is muted … but it spams hella"):
 *   - the studio's heartbeat says when the streamer switched their own mic off (setMic): then nothing is sent;
 *   - one blip of sound no longer re-arms the alert: sound has to last REARM_MS first;
 *   - one alert per streamer per USER_COOLDOWN_MS, remembered in DATA_DIR across restarts and stream parts;
 *   - the advice fits how they stream (the browser studio's mic, or OBS's audio sources).
 */
const fs = require('fs');

const SILENT_DB = -60;
const ALERT_AFTER_MS = 60 * 1000;
const FORGET_MS = 60 * 60 * 1000;
const REARM_MS = 60 * 1000;                  // sound has to last this long before a new silence can alert again
const USER_COOLDOWN_MS = 6 * 60 * 60 * 1000; // at most one alert per streamer in this long
const state = new Map();   // stream id → { peakDb, at, silentSince, lastSoundAt, soundSince, alerted, user_id, micOff }

// When each streamer was last told, kept across restarts (DATA_DIR/audio-health-alerts.json):
// { sent: {userId: ts}, warned: {streamId: {user_id, at}} }. The warned map lets a stream
// that ends after a restart still settle its keyed row (02:47). The pre-02:47 flat
// {userId: ts} shape still reads.
let sent = null;
function sentFile() { return require('../paths').data('audio-health-alerts.json'); }
function loadSent() {
    if (!sent) {
        try {
            const raw = JSON.parse(fs.readFileSync(sentFile(), 'utf8')) || {};
            sent = raw && typeof raw === 'object' && raw.sent && typeof raw.sent === 'object' ? { sent: raw.sent, warned: raw.warned || {}, pending: raw.pending || {}, sendPending: raw.sendPending || {} } : { sent: raw || {}, warned: {}, pending: {}, sendPending: {} };
            // Restart (05:27): parked settles reload -- the queue is not memory-only.
            for (const [uid, e] of Object.entries(sent.pending)) {
                if (e && e.key) _pendingSettles.set(Number(uid) || uid, { key: e.key, fn: null, payload: e.payload || null });
            }
        } catch { sent = { sent: {}, warned: {}, pending: {}, sendPending: {} }; }
    }
    return sent;
}
function persistSent() {
    try { fs.writeFileSync(sentFile() + '.new', JSON.stringify(sent)); fs.renameSync(sentFile() + '.new', sentFile()); } catch { /* best effort */ }
}
function lastSent(userId) { return Number(loadSent().sent[userId]) || 0; }
function markSent(userId, at) {
    const box = loadSent(); box.sent[userId] = at;
    for (const [k, v] of Object.entries(box.sent)) if (at - Number(v) > USER_COOLDOWN_MS * 4) delete box.sent[k];
    persistSent();
}
function noteWarned(streamId, userId, at) { loadSent().warned[streamId] = { user_id: userId, at }; persistSent(); }
function forgetWarned(streamId) { const w = loadSent().warned; if (w[streamId] !== undefined || w[Number(streamId)] !== undefined) { delete w[streamId]; delete w[Number(streamId)]; persistSent(); } }
function warnedHasUser(userId) { return Object.values(loadSent().warned).some((w) => w && w.user_id === userId); }
/** One keyed row per streamer: settling it forgets EVERY warned slot of theirs, or a
 *  sibling's stale entry would settle an already-resolved (or a future) row again. */
function forgetWarnedForUser(userId) { const w = loadSent().warned; let changed = false; for (const k of Object.keys(w)) if (w[k] && w[k].user_id === userId) { delete w[k]; changed = true; } if (changed) persistSent(); }

// A send still in flight in a DEAD process can land after this process's resolve (07:01):
// the resolve then 404s ("never created"), looks settled, and the late send resurrects the
// warning. Stamp the send's issue time (cleared when it settles in the issuing process);
// a settle landing while the stamp is fresh requeues instead of forgetting, so the drain
// resolves again after the window -- past any in-flight send (15 s POST timeout + one retry).
const SEND_INFLIGHT_WINDOW_MS = 60 * 1000;
function stampSendPending(userId) { const box = loadSent(); box.sendPending[userId] = Date.now(); persistSent(); }
function clearSendPending(userId) { const box = loadSent(); if (box.sendPending[userId] !== undefined) { delete box.sendPending[userId]; persistSent(); } }
function sendStillFresh(userId) { const at = Number(loadSent().sendPending[userId]) || 0; return at > 0 && Date.now() - at < SEND_INFLIGHT_WINDOW_MS; }

/**
 * Settle one keyed row and forget its warned marker only once the resolve LANDS
 * (03:48): a failed resolve keeps the marker, so a later end/rearm retries instead
 * of leaving the alert standing with nothing left to settle it. While a settle is
 * in flight for the user, repeat ends are no-ops (the marker is already spoken for).
 */
const _settleInFlight = new Set();
/**
 * Bounded retry queue for failed settles (05:19): the timeline job deletes its
 * spool entry before the only end callback, so a resolve that fails at stream
 * end has no natural second trigger. Failed settles park here and retry on
 * later notes (any stream's segments drive note()), sibling-aware, until the
 * resolve lands or the queue cap drops the oldest (the persisted warned
 * marker still settles at a later end/restart).
 */
const _pendingSettles = new Map();
const SETTLE_QUEUE_CAP = 200;
function queuePendingSettle(userId, key, fn, payload) {
    if (!_pendingSettles.has(userId) && _pendingSettles.size >= SETTLE_QUEUE_CAP) {
        const oldest = _pendingSettles.keys().next().value;
        _pendingSettles.delete(oldest);
        const box = loadSent();
        delete box.pending[oldest];
    }
    _pendingSettles.set(userId, { key, fn, payload });
    const box = loadSent();
    box.pending[userId] = { key, payload };
    persistSent();
}
function forgetPendingSettle(userId) {
    _pendingSettles.delete(userId);
    const box = loadSent();
    if (box.pending[userId] !== undefined) { delete box.pending[userId]; persistSent(); }
}
function retryPendingSettles(resolveFn) {
    // Hydrate before draining (05:46): after a restart the in-memory map is empty
    // and only loadSent() reloads the persisted queue -- an idle process must not
    // drain an empty map while warnings stand in the store file.
    loadSent();
    for (const [userId, p] of [..._pendingSettles]) {
        if (_settleInFlight.has(userId)) continue;
        if (otherToldStream(userId, null)) continue;   // a sibling still carries the warning
        const payload = p.payload && p.payload.key ? { ...p.payload, expires_at: new Date(Date.now() + 24 * 3600 * 1000).toISOString() } : p.payload;
        settleKeyedRow(userId, p.key, resolveFn || p.fn || defaultResolve, payload);
    }
}
/** Periodic-job drain (05:27): parked settles retry even when no stream is live. */
function drainPendingSettles({ resolve = null } = {}) { retryPendingSettles(resolve); }
function settleKeyedRow(userId, key, fn, payload) {
    if (_settleInFlight.has(userId)) return false;
    _settleInFlight.add(userId);
    // Persist the intent BEFORE the request leaves (06:26): the timeline job has
    // already retired the spool, so a restart during this first resolve would
    // otherwise lose the settlement entirely (the pending record used to be
    // written only after a failure). Cleared only when the resolve lands.
    queuePendingSettle(userId, key, fn, payload);
    let p;
    try { p = chained(key, fn, payload); } catch { _settleInFlight.delete(userId); queuePendingSettle(userId, key, fn, payload); return true; }
    Promise.resolve(p).then(
        (r) => {
            _settleInFlight.delete(userId);
            if (r !== false && sendStillFresh(userId)) { queuePendingSettle(userId, key, fn, payload); return; }
            if (r !== false) { forgetPendingSettle(userId); forgetWarnedForUser(userId); }
            else queuePendingSettle(userId, key, fn, payload);   // false = resolve did not land (04:46)
        },
        () => { _settleInFlight.delete(userId); queuePendingSettle(userId, key, fn, payload); }).catch(() => {});
    return true;
}
/** Does this slot still need the channel's no-sound warning standing -- the ONE predicate
 * for immediate and delayed cleanup alike (08:26). alerted (not just told): a slot silenced
 * into the cooldown still leans on the row. A MIC-OFF slot never needs it: the streamer chose
 * silence there on purpose, so it neither blocks a sibling's cleanup nor its own settle retry. */
function stillNeedsAlert(o) { return !!(o && o.alerted && !o.micOff); }
function otherToldStream(userId, exceptId) {
    for (const [id, o] of state) if (String(id) !== String(exceptId) && o.user_id === userId && stillNeedsAlert(o)) return true;
    return false;
}

/**
 * The keyed row this alert lives in: one per channel, keyed on the channel's immutable id (the Live
 * user id) — never the username, which can be renamed out from under a pending resolve (M28 review).
 */
function keyOf(stream, s) {
    const id = (stream && stream.user_id) || (s && s.user_id);
    return `stream-no-sound:${id != null ? String(id) : 'channel'}`.slice(0, 128);
}
function defaultUpsert(payload) { return require('../utils/notify').upsertNotification(payload); }
function defaultResolve(payload) { return require('../utils/notify').resolveNotification(payload); }

/**
 * Keyed writes serialize per key (M28 review): an upsert and the resolve that follows it are posted
 * in the order they were issued, each waiting for the previous POST to settle — a slow upsert can no
 * longer land after its resolve and leave an active warning standing after recovery.
 */
const _writeChains = new Map();
function chained(key, fn, payload) {
    const k = String(key || '');
    const cur = _writeChains.get(k);
    const settle = (entry) => { entry.done = true; if (_writeChains.get(k) === entry) _writeChains.delete(k); };
    if (!cur || cur.done) {
        // Idle key: send now, synchronously as before. A synchronous finisher leaves no chain behind.
        // A synchronous THROW is a failed write, never a silent success (03:48): it
        // surfaces as a rejection so callers gating on delivery can fall back/retry.
        let result;
        // Tagged: a synchronous throw happened before anything was sent -- a confirmed
        // pre-write refusal, unlike an async rejection whose write may have landed (07:52).
        try { result = fn(payload); } catch (err) { try { err.syncThrow = true; } catch { /* frozen error: untagged stays ambiguous */ } result = Promise.reject(err); }
        if (result && typeof result.then === 'function') {
            const entry = { done: false, promise: null };
            entry.promise = result.then((v) => { settle(entry); return v; }, (e) => { settle(entry); throw e; });
            _writeChains.set(k, entry);
            return entry.promise;
        }
        if (cur) _writeChains.delete(k);
        return Promise.resolve(result);
    }
    const entry = { done: false, promise: null };
    entry.promise = cur.promise.then(() => fn(payload)).then((v) => { settle(entry); return v; }, (e) => { settle(entry); throw e; });
    _writeChains.set(k, entry);
    return entry.promise;
}

/** The studio's own mic switch (its heartbeat): 'off' when the streamer turned their mic off on purpose. */
function setMic(streamId, mic, userId) {
    if (streamId == null) return;
    const s = state.get(streamId) || { peakDb: null, at: Date.now(), silentSince: null, lastSoundAt: null, soundSince: null, alerted: false, user_id: userId };
    s.micOff = mic === 'off';
    state.set(streamId, s);
}

/** The loudest sample of a 16-bit PCM WAV, in dBFS (−96 for digital silence); null when it is not one. */
function peakDbOfWav(file) {
    let buf;
    try { buf = fs.readFileSync(file); } catch { return null; }
    if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
    let off = 12; let bits = 16; let start = -1; let len = 0;
    while (off + 8 <= buf.length) {
        const id = buf.toString('ascii', off, off + 4);
        const size = buf.readUInt32LE(off + 4);
        if (id === 'fmt ' && off + 24 <= buf.length) bits = buf.readUInt16LE(off + 22);
        if (id === 'data') {
            start = off + 8;
            // A WAV ffmpeg is still streaming may say 0 or 0xFFFFFFFF: the rest of the file is the data then.
            len = size && start + size <= buf.length ? size : buf.length - start;
            break;
        }
        off += 8 + size + (size % 2);
    }
    if (start < 0 || bits !== 16) return null;
    let peak = 0;
    const end = start + len - 1;
    for (let i = start; i < end; i += 2) {
        const v = Math.abs(buf.readInt16LE(i));
        if (v > peak) peak = v;
    }
    return peak === 0 ? -96 : Math.round(20 * Math.log10(peak / 32768) * 10) / 10;
}

function forgetOld(now, resolveFn) {
    for (const [id, s] of state) {
        if (now - s.at <= FORGET_MS) continue;
        // Sibling-aware and retryable like every other settle (04:55): an aged-out
        // slot must not resolve the shared warning while a sibling is still told,
        // and a failed resolve keeps its marker for a later retry.
        if (s.told && resolveFn && !otherToldStream(s.user_id, id)) {
            settleKeyedRow(s.user_id, keyOf(null, s), resolveFn, { user_id: s.user_id, key: keyOf(null, s), expires_at: new Date(now + 24 * 3600 * 1000).toISOString() });
        }
        state.delete(id);
    }
}

/**
 * One measured segment of a live stream. `at` is when the segment's audio ended (the job runs behind live).
 * Returns the stream's state after it; tells the streamer once when it has been silent for a minute.
 */
function note(stream, peakDb, at = Date.now(), { notify = null, upsert = null, resolve = null, legacyNotify = null, retryDelays: retryDelaysOpt = null } = {}) {
    if (!stream || stream.id == null || peakDb == null) return null;
    const sendUpsert = (payload) => chained(payload && payload.key, upsert || notify || defaultUpsert, payload);
    retryPendingSettles(resolve || defaultResolve);
    forgetOld(at, resolve || defaultResolve);   // raw fn: settleKeyedRow chains it once (07:42)
    const s = state.get(stream.id) || { peakDb: null, at, silentSince: null, lastSoundAt: null, soundSince: null, alerted: false, told: false, user_id: stream.user_id, username: stream.username || null };
    if (stream.username) s.username = stream.username;
    s.peakDb = peakDb; s.at = at;
    if (peakDb <= SILENT_DB) {
        if (s.silentSince == null) s.silentSince = at;
        s.soundSince = null;
    } else {
        s.silentSince = null; s.lastSoundAt = at;
        if (s.soundSince == null) s.soundSince = at;
        if (at - s.soundSince >= REARM_MS) {
            const wasTold = s.alerted && s.told;
            s.alerted = false;   // real sound for a minute, not a blip
            if (wasTold) {
                s.told = false;
                // Another slot of the same streamer may still be silent under the same
                // keyed row: settling it here would clear their warning (02:47).
                if (!otherToldStream(s.user_id, stream.id)) {
                    settleKeyedRow(s.user_id, keyOf(stream, s), resolve || defaultResolve, { user_id: s.user_id, key: keyOf(stream, s), expires_at: new Date(at + 24 * 3600 * 1000).toISOString() });
                }
            } else if (warnedHasUser(s.user_id) && !otherToldStream(s.user_id, stream.id)) {
                // Retryable recovery (04:55): a settle that failed at rearm keeps its
                // marker; healthy notes keep retrying it (in-flight guarded) instead
                // of leaving recovery to the next silence/end.
                settleKeyedRow(s.user_id, keyOf(stream, s), resolve || defaultResolve, { user_id: s.user_id, key: keyOf(stream, s), expires_at: new Date(at + 24 * 3600 * 1000).toISOString() });
            }
        }
    }
    state.set(stream.id, s);
    if (s.silentSince != null && !s.alerted && at - s.silentSince >= ALERT_AFTER_MS) {
        s.alerted = true;
        if (s.micOff) {
            console.log(`[AudioHealth] stream ${stream.id}: quiet, and the streamer switched their mic off: not told`);
            return s;
        }
        if (at - lastSent(stream.user_id) < USER_COOLDOWN_MS) {
            console.log(`[AudioHealth] stream ${stream.id}: no sound, the streamer was told less than ${USER_COOLDOWN_MS / 3600000} h ago: not told again`);
            return s;
        }
        console.log(`[AudioHealth] stream ${stream.id}: no sound for ${Math.round((at - s.silentSince) / 1000)} s (peak ${peakDb} dBFS), the streamer is told`);
        s.told = true;   // gates resolve/rearm sync, as before; the 6 h cooldown below waits for delivery
        const payload = {
            user_id: stream.user_id, key: keyOf(stream, s), type: 'STREAM_SUMMARY', category: 'stream', severity: 'warning',
            actions: [{ label: 'Open your studio', url: 'https://openvibe.live/broadcast' }],
            title: 'Your stream has no sound',
            message: /^(webrtc|whip)$/.test(String(stream.protocol || ''))
                ? 'OpenVibe has heard only silence from your stream for a minute. If that is on purpose, all is well and you will not hear this again for a while. If not: check the mic button in your studio and that your browser may use the microphone.'
                : 'OpenVibe has heard only silence from your stream for a minute. If that is on purpose, all is well and you will not hear this again for a while. If not: in OBS, check that a microphone or desktop audio source is on and its meter moves (Settings → Audio, and the Audio Mixer).',
            url: 'https://openvibe.live/broadcast',
        };
        // The cooldown is earned by DELIVERY, not by trying (02:47): a keyed write
        // Network did not take falls back to the legacy immediate alert (preserved
        // until Network ships keyed upserts everywhere); if that also fails the
        // episode re-arms so the next segment retries instead of a 6 h silence.
        // Provisional cooldown mark at issue (sync, as before), rolled back unless
        // delivery lands: a failed write must not burn the 6 h (02:47).
        const prevSent = lastSent(stream.user_id);
        markSent(stream.user_id, at);
        // Persist the pending send BEFORE the request leaves (06:42): the warned
        // marker is what lets a restarted process settle this alert at stream end.
        // Written only after delivery, a restart during the first send left no
        // marker -- the late-landing row could never be settled. Forgotten only
        // when delivery finally fails everywhere (unburn below).
        noteWarned(stream.id, stream.user_id, at);
        stampSendPending(stream.user_id);
        const settleMine = () => {
            const key = payload.key;
            settleKeyedRow(stream.user_id, key, resolve || defaultResolve,
                { user_id: stream.user_id, key, expires_at: new Date(Date.now() + 24 * 3600 * 1000).toISOString() });
        };
        // Mic Off cleanup (08:26): the muted slot stops counting as needing the alert --
        // its own flags clear, and only an unmuted silent sibling keeps the row standing.
        // (An unguarded settle here cleared a sibling's warning; uncleared flags made the
        // muted slot block its own parked settle retry forever.)
        const micOffSettle = () => {
            if (state.get(stream.id) === s) { s.alerted = false; s.told = false; }
            if (!otherToldStream(stream.user_id, stream.id)) settleMine();
        };
        // Ambiguous = the keyed request REJECTED (timeout/exception): its write may still
        // land server-side after this process gave up (07:26). The send stamp then stays
        // until it ages out, so a settle landing inside the window requeues instead of
        // forgetting -- a temporary 404 must not discard the cleanup for a late write.
        const unburn = (ambiguous = false) => {
            const box = loadSent();
            if (prevSent) box.sent[stream.user_id] = prevSent; else delete box.sent[stream.user_id];
            persistSent();
            if (!ambiguous) clearSendPending(stream.user_id);
            if (state.get(stream.id) === s) { s.alerted = false; s.told = false; }
            // Reconcile BEFORE clearing the pending remnant (07:11): a keyed write that
            // timed out may have landed anyway, so forgetting the marker here would strand
            // its row active. A resolve clears such a row (404 when it never landed), and
            // the settle's success -- not this failure -- forgets the warned marker.
            if (!otherToldStream(stream.user_id, stream.id)) settleMine();
        };
        const retryDelays = retryDelaysOpt || [1000, 3000, 9000];
        const legacyAttempt = (ambiguous = false) => {
            // The stream ended while the keyed send was in flight (07:11): a legacy bell
            // now would land after the end, for a stream that no longer exists. Skip the
            // fallback; the (already queued) settle reconciles the ambiguous send instead.
            if (state.get(stream.id) !== s) {
                if (!ambiguous) clearSendPending(stream.user_id);
                if (!otherToldStream(stream.user_id, stream.id)) settleMine();
                return;
            }
            let lr;
            try {
                lr = (legacyNotify || ((p) => require('../utils/notify').pushNotification(p)))(
                    { user_id: payload.user_id, type: payload.type, title: payload.title, message: payload.message, url: payload.url });
            } catch { unburn(ambiguous); return; }
            // The legacy path is delivery too (03:10): when BOTH paths fail the
            // cooldown must not burn -- a returned false or a rejection re-arms.
            Promise.resolve(lr).then((ok) => { if (ok === false) unburn(ambiguous); else { if (!ambiguous) clearSendPending(stream.user_id); noteWarned(stream.id, stream.user_id, at); } }, () => unburn(ambiguous)).catch(() => {});
        };
        // Unknown outcome (07:52): NO legacy fallback -- beside a possibly-landed keyed
        // row it doubles the alert. The fallback fires only after a confirmed pre-write
        // refusal (definite false / synchronous throw).
        // Ambiguous while LIVE (08:00): retry the SAME keyed send with a bound -- if the
        // timed-out write never committed, the retry is the warning's only way out while
        // the stream stays silent (the key coalesces server-side, so no double alert).
        // Bound exhausted (or the stream ended): stay pending -- the stamp keeps settles
        // requeueing until the window ages out, and end/rearm reconciles by resolve.
        const ambiguousPending = () => {
            if (state.get(stream.id) !== s && !otherToldStream(stream.user_id, stream.id)) settleMine();
        };
        // Uncertainty is sticky across retries (08:21): if ANY attempt came back
        // ambiguous, a later definite-looking refusal still cannot prove the first
        // write did not commit -- the legacy fallback stays off for this episode.
        let sawAmbiguous = false;
        const onAmbiguous = (retriesLeft) => {
            sawAmbiguous = true;
            if (state.get(stream.id) !== s) { ambiguousPending(); return; }
            // Mic Off vetoes a resend (08:21) -- but a late-landed write still gets
            // reconciled by settle, not abandoned.
            if (s.micOff) { micOffSettle(); return; }
            if (!s.told || retriesLeft <= 0) return;
            const delay = retryDelays[Math.min(retryDelays.length - retriesLeft, retryDelays.length - 1)] || 0;
            s.retryTimer = setTimeout(() => {
                if (state.get(stream.id) !== s || !s.told) return;
                if (s.micOff) { micOffSettle(); return; }
                attemptSend(retriesLeft - 1);
            }, delay);
            if (s.retryTimer.unref) s.retryTimer.unref();
        };
        const attemptSend = (retriesLeft) => {
            stampSendPending(stream.user_id);
            let attempt;
            let syncFailed = false;
            try { attempt = sendUpsert(payload); } catch (err) { syncFailed = true; attempt = Promise.reject(err); }
            Promise.resolve(attempt).then((r) => {
                if (r === 'unknown') { onAmbiguous(retriesLeft); return; }
                if (r === false) { if (!sawAmbiguous) legacyAttempt(false); else ambiguousPending(); return; }
                clearSendPending(stream.user_id);
                noteWarned(stream.id, stream.user_id, at);
            }, (err) => { if (syncFailed || (err && err.syncThrow)) { if (!sawAmbiguous) legacyAttempt(false); else ambiguousPending(); } else onAmbiguous(retriesLeft); }).catch(() => {});
        };
        attemptSend(retryDelays.length);
    }
    return s;
}

/**
 * The stream ended (the timeline job's spool cleanup): settle its no-sound alert and forget the state.
 * A later stream's silence re-activates the same keyed row on Network; resolving never depends on the
 * 6 h issuance cooldown, which only gates how often a fresh sighting is upserted.
 */
function streamEnded(streamId, { resolve = null } = {}) {
    const s = state.get(Number(streamId)) || state.get(streamId);
    const settle = (userId) => settleKeyedRow(userId, keyOf(null, { user_id: userId }), resolve || defaultResolve, { user_id: userId, key: keyOf(null, { user_id: userId }), expires_at: new Date(Date.now() + 24 * 3600 * 1000).toISOString() });
    if (!s) {
        // Restarted since the warning: the persisted warned map still settles the row.
        const w = loadSent().warned[streamId] || loadSent().warned[Number(streamId)];
        if (!w) return false;
        if (!otherToldStream(w.user_id, streamId)) return settle(w.user_id);
        return true;
    }
    const userId = s.user_id;
    const hadWarn = s.told || !!(loadSent().warned[streamId] || loadSent().warned[Number(streamId)]);
    state.delete(Number(streamId)); state.delete(streamId);
    // Settle at the LAST end (03:10): a sibling silenced into the cooldown (alerted, not
    // told) still leans on this user's one row. Ending the told slot first keeps its
    // warned entry as the pending-settle marker; ending the last slot settles from it.
    // Settling at neither end left the alert standing forever.
    const siblingAlerted = [...state.values()].some((o) => o.user_id === userId && stillNeedsAlert(o));
    if (!siblingAlerted && (hadWarn || warnedHasUser(userId))) { settle(userId); }
    return true;
}

/** Measure a spooled segment and note it (the timeline job calls this before transcribing). */
function noteSegment(stream, seg, opts) {
    const peak = peakDbOfWav(seg && seg.path);
    if (peak == null) return null;
    return note(stream, peak, (seg && seg.endedAtMs) || Date.now(), opts);
}

/** What viewers and the streamer see: sound, silent (for how long) or unknown (not measured yet or not measured here). */
function stateOf(streamId, now = Date.now()) {
    const s = state.get(Number(streamId)) || state.get(streamId);
    if (!s) return { state: 'unknown' };
    const out = { state: s.silentSince != null ? 'silent' : 'sound', peak_db: s.peakDb, checked_at: new Date(s.at).toISOString() };
    if (s.silentSince != null) out.silent_for_s = Math.max(0, Math.round((Math.max(now, s.at) - s.silentSince) / 1000));
    if (s.lastSoundAt) out.last_sound_at = new Date(s.lastSoundAt).toISOString();
    return out;
}

module.exports = { peakDbOfWav, note, noteSegment, stateOf, setMic, streamEnded, drainPendingSettles, keyOf, SILENT_DB, ALERT_AFTER_MS, REARM_MS, USER_COOLDOWN_MS, _reset: () => { state.clear(); sent = null; _settleInFlight.clear(); const box = loadSent(); box.pending = {}; box.sendPending = {}; persistSent(); _pendingSettles.clear(); } };

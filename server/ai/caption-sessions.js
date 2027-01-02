/**
 * caption-sessions.js — M30 step 3: the server caption engine.
 *
 * The studio sends PCM16 segments over its authenticated broadcast socket; per stream they
 * accumulate into short windows handed to the EXISTING live transcription runner
 * (transcribe.js transcribeWavDetailed on the live lane — the same runner the rolling
 * transcript uses, so captions and transcript are one pass, never two). Cues go back on the
 * same socket: the studio previews them today, step 4 relays them to viewers.
 *
 * Reused: transcribe.js wholesale. New: windowing, send-order discipline, the drop policy
 * and WAV temp files. Captions are best-effort live text: when the runner falls behind, the
 * oldest queued window is dropped (counted in stats) instead of latency growing without
 * bound; the accurate re-transcript after the stream is a separate pass and unaffected.
 * Nothing runs at load (drill rule): sessions exist only while a studio feeds them.
 *
 * Partial lines (plan 67, AI-MEDIA-01; off unless `partialMs` > 0): once a window holds
 * `partialMs` of audio and the runner is idle, the audio so far is transcribed once and sent
 * as ONE cue with `final: false` -- the studio preview shows words sooner, the way browser
 * voices' interim results do. The window's final cues follow on the same serial runner, so
 * a partial is always sent before the final of its window and never after it; its t0_ms is
 * the window start, so no final of that window and no later cue is stamped before it. A
 * partial never waits in the queue, never displaces a final, and a failed one is not a
 * failed window. Viewers get finals only (broadcast-server.js), as with browser voices.
 *
 * Language (plan 67, AI-MEDIA-01): a session decodes in its channel's speech language, the same
 * one the rolling transcript and the stream memory use (transcribe.speechLanguage), looked up once
 * per session from the broadcaster's `owner` id and never per window. A failed lookup, or no owner,
 * decodes in English as before. A cue's `lang` is the language the runner says it actually decoded
 * in (transcribe.js reports it: a Spanish channel with no Spanish model left decodes in English and
 * says `en`), never the one asked for; a runner that does not say leaves `lang` off (unknown).
 * The lookup is bounded (LOOKUP_TIMEOUT_MS, then English for the windows it is late for; its answer, when
 * it comes, is the language of every later window) and awaited before anything is written: a
 * window's audio reaches its scratch WAV only once the lookup is back and the session is still wanted.
 * Captions off (a discard), a new broadcaster or a restart cancel the wait at once, so that window is
 * dropped with nothing on disk and nothing decoded. A plain end drains what is valid: the flushed partial
 * window and any full window still queued or waiting on the lookup. The broadcast socket ends its session
 * with a discard when the socket closes or the stream ends (broadcast-server.js): no viewer can be sent
 * a cue from a feed that is gone, so nothing of it is decoded. A partial line follows the same
 * rules: it waits on the same lookup (raced against a discard), is written only once the session
 * is still wanted, decodes in the session's language and carries the `lang` the runner reports.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const SAMPLE_RATE = 16000;
const MAX_SEGMENT_BYTES = 128 * 1024;   // ~4 s of 16 kHz mono s16le; real segments are 320 ms
const DEFAULT_WINDOW_MS = 2000;
const DEFAULT_MAX_QUEUED = 2;           // windows allowed to wait behind the running one
const MAX_T0_MS = 24 * 3600 * 1000;
const LANG_TAG = /^[a-z]{2,3}(-[a-z0-9]{2,8})?$/i;
const LOOKUP_TIMEOUT_MS = 3000;         // a channel-language lookup that takes longer decodes in English

/** A BCP 47-shaped language tag, lower-cased, or null for anything else. */
function verifiedLang(l) { return typeof l === 'string' && LANG_TAG.test(l) ? l.toLowerCase() : null; }

/** LIVE_CAPTION_PARTIAL_MS as a partial threshold: a whole number of ms from 320 up to
 *  below the window, anything else (unset, junk, too big) is 0 = off. A string must be plain
 *  digits in full: '640.5', '640junk', ' 640', '0x280', '6.4e2' are off, never read as 640. */
function partialMsFrom(raw, windowMs) {
    const w = windowMs > 0 ? windowMs : DEFAULT_WINDOW_MS;
    if (typeof raw === 'string' && !/^[0-9]+$/.test(raw)) return 0;
    const v = typeof raw === 'number' || typeof raw === 'string' ? Number(raw) : NaN;
    return Number.isInteger(v) && v >= 320 && v < w ? v : 0;
}

function wavBuffer(pcm) {
    const header = Buffer.alloc(44);
    header.write('RIFF', 0, 'ascii');
    header.writeUInt32LE(36 + pcm.length, 4);
    header.write('WAVE', 8, 'ascii');
    header.write('fmt ', 12, 'ascii');
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);                    // PCM
    header.writeUInt16LE(1, 22);                    // mono
    header.writeUInt32LE(SAMPLE_RATE, 24);
    header.writeUInt32LE(SAMPLE_RATE * 2, 28);      // byte rate
    header.writeUInt16LE(2, 32);                    // block align
    header.writeUInt16LE(16, 34);                   // bits per sample
    header.write('data', 36, 'ascii');
    header.writeUInt32LE(pcm.length, 40);
    return Buffer.concat([header, pcm]);
}

function createCaptionSessions(opts) {
    const o = opts || {};
    // The session key is the stream id (broadcast-server.js): it is the stream's turn on the live lane, shared with the
    // rolling transcript of the same stream, so one stream never holds two live decodes at once (12-19). Each window
    // decodes in the session's channel language (plan 67).
    const transcribeDetailed = o.transcribeDetailed || ((file, t) => require('./transcribe').transcribeWavDetailed(file, { live: true, streamKey: t && t.key, language: (t && t.language) || 'en' }));
    const languageFor = o.languageFor || ((owner) => require('./transcribe').speechLanguage(owner));
    const windowMs = o.windowMs > 0 ? o.windowMs : DEFAULT_WINDOW_MS;
    const windowSamples = Math.round(SAMPLE_RATE * windowMs / 1000);
    const maxQueued = o.maxQueued != null ? o.maxQueued : DEFAULT_MAX_QUEUED;
    // Read per segment, so the switch can be a function of live config; 0 (the default) is off.
    const partialSamplesNow = () => {
        const ms = partialMsFrom(typeof o.partialMs === 'function' ? o.partialMs() : o.partialMs, windowMs);
        return ms ? Math.round(SAMPLE_RATE * ms / 1000) : 0;
    };
    const lookupMs = o.lookupTimeoutMs > 0 ? o.lookupTimeoutMs : LOOKUP_TIMEOUT_MS;
    // after(ms, fn) arms a timer and returns its cancel (tests fire it by hand, no clock).
    const after = o.after || ((ms, fn) => { const t = setTimeout(fn, ms); if (t.unref) t.unref(); return () => clearTimeout(t); });
    const dir = o.dir || path.join(os.tmpdir(), 'ov-captions');
    const log = o.log || console;
    const sessions = new Map();
    let sessionCounter = 0;   // each session writes its OWN temp files (04:08): a restarted
                              // stream must never share a path with the session it replaced

    function safeKey(key) { return String(key).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'stream'; }

    function sessionFor(key) {
        let s = sessions.get(key);
        if (!s || s.ended) {
            if (s) s.cancel();   // a restart: the ended session's pending lookup is abandoned now
            s = {
                id: ++sessionCounter, ended: false, owner: null, lang: null, lookup: null, lookupLate: false,
                buf: [], samples: 0, baseMs: null, lastSeq: -1, queue: [], running: false, onCue: null,
                win: 0, partialWin: -1, finalWin: -1,   // window counter; the last window given a partial / a final
                stats: { segments: 0, windowsDone: 0, cues: 0, failures: 0, dropped: 0, partials: 0, partialsSkipped: 0 },
            };
            s.cancelled = new Promise((resolve) => { s.cancel = resolve; });
            sessions.set(key, s);
        }
        return s;
    }

    /** The session's language, asked once and bounded: a window that waits lookupMs without an answer
     *  decodes in English, later windows decode in English without waiting while the lookup is still
     *  out, and once it answers every later window decodes in that language. A slow lookup costs the
     *  windows it was late for, never the rest of the stream; a failed one is English. */
    function sessionLanguage(s) {
        if (s.lang) return Promise.resolve(s.lang);
        if (s.owner == null) { s.lang = 'en'; return Promise.resolve('en'); }
        if (!s.lookup) {
            s.lookup = Promise.resolve()
                .then(() => languageFor(s.owner))
                .then((l) => verifiedLang(l) || 'en', () => 'en');
            s.lookup.then((l) => { s.lang = l; });
        }
        if (s.lookupLate) return Promise.resolve('en');
        return new Promise((resolve) => {
            const stop = after(lookupMs, () => { s.lookupLate = true; resolve('en'); });
            s.lookup.then((l) => { stop(); resolve(l); });
        });
    }

    async function runQueue(key, s) {
        if (s.running) return;
        s.running = true;
        try {
            while (s.queue.length) {
                if (sessions.get(key) !== s) break;   // superseded by a restart: this session's queued work is dead
                const job = s.queue.shift();
                if (job.partial) { await runPartial(key, s, job); continue; }
                const began = Date.now();
                let file = null;
                try {
                    // The lookup first, raced against captions off / replacement: until it is back
                    // the window's audio is not on disk, and a cancelled wait ends here at once.
                    const language = await Promise.race([sessionLanguage(s), s.cancelled]);
                    // Fenced after the lookup: captions off or a replaced feed decodes nothing more; an
                    // ended session that is still this stream's (its flush and queued windows) goes on.
                    if (sessions.get(key) !== s || s.discarded || !language) { s.stats.dropped++; break; }
                    fs.mkdirSync(dir, { recursive: true });
                    file = path.join(dir, `${safeKey(key)}-s${s.id}-${job.n}.wav`);
                    fs.writeFileSync(file, wavBuffer(job.pcm));
                    const r = await transcribeDetailed(file, { language, key });
                    const said = r && verifiedLang(r.language);   // what the runner decoded in, not what was asked
                    const engineMs = Date.now() - began;
                    s.stats.windowsDone++;
                    if (job.win > s.finalWin) s.finalWin = job.win;   // a partial of this window is now too late
                    if (r && r.ok) {
                        const segs = Array.isArray(r.segments) && r.segments.length
                            ? r.segments
                            : (r.text ? [{ start: 0, end: job.pcm.length / (SAMPLE_RATE * 2), text: r.text }] : []);
                        for (const g of segs) {
                            const text = String((g && g.text) || '').trim();
                            if (!text) continue;
                            if (sessions.get(key) !== s || s.discarded) break;   // discard callbacks after this session ended/was replaced/discarded
                            s.stats.cues++;
                            if (s.onCue) s.onCue({
                                text, final: true, engine: 'server', ...(said ? { lang: said } : {}),
                                t0_ms: Math.round(job.baseMs + (+g.start || 0) * 1000),
                                t1_ms: Math.round(job.baseMs + (+g.end || 0) * 1000),
                                engineMs,
                            });
                        }
                    } else {
                        s.stats.failures++;
                    }
                } catch (e) {
                    s.stats.failures++;
                    if (log && typeof log.warn === 'function') log.warn(`[captions] window failed for ${key}: ${e && e.message}`);
                } finally {
                    if (file) { try { fs.unlinkSync(file); } catch { /* already gone */ } }
                }
            }
        } finally {
            s.running = false;
            if (s.ended && sessions.get(key) === s && !s.queue.length) sessions.delete(key);
        }
    }

    /** One partial line: transcribe the window so far, send one `final: false` cue. Sent only
     *  while the session is current and no final of this window has gone out yet. */
    async function runPartial(key, s, job) {
        const began = Date.now();
        let file = null;
        try {
            // Main's rule for every window holds for a partial too: the lookup first, raced against
            // captions off / replacement, and nothing on disk until the session is still wanted.
            const language = await Promise.race([sessionLanguage(s), s.cancelled]);
            if (sessions.get(key) !== s || s.discarded || !language || s.finalWin >= job.win) { s.stats.partialsSkipped++; return; }
            fs.mkdirSync(dir, { recursive: true });
            file = path.join(dir, `${safeKey(key)}-s${s.id}-w${job.win}-partial.wav`);
            fs.writeFileSync(file, wavBuffer(job.pcm));
            const r = await transcribeDetailed(file, { language });
            const said = r && verifiedLang(r.language);   // what the runner decoded in, not what was asked
            if (!r || !r.ok) { s.stats.partialsSkipped++; return; }
            const segs = Array.isArray(r.segments) && r.segments.length ? r.segments : (r.text ? [{ start: 0, end: 0, text: r.text }] : []);
            const text = segs.map((g) => String((g && g.text) || '').trim()).filter(Boolean).join(' ').replace(/\s+/g, ' ').slice(0, 500);
            if (!text || sessions.get(key) !== s || s.discarded || s.finalWin >= job.win) { s.stats.partialsSkipped++; return; }
            const heardSec = job.pcm.length / (SAMPLE_RATE * 2);
            const last = segs[segs.length - 1];
            const endSec = Math.min(heardSec, Math.max(0, +(last && last.end) || heardSec));
            s.stats.partials++;
            if (s.onCue) s.onCue({
                text, final: false, engine: 'server', ...(said ? { lang: said } : {}),
                t0_ms: Math.round(job.baseMs),
                t1_ms: Math.round(job.baseMs + endSec * 1000),
                engineMs: Date.now() - began,
            });
        } catch (e) {
            s.stats.partialsSkipped++;
            if (log && typeof log.warn === 'function') log.warn(`[captions] partial failed for ${key}: ${e && e.message}`);
        } finally {
            if (file) { try { fs.unlinkSync(file); } catch { /* already gone */ } }
        }
    }

    function maybePartial(key, s) {
        const need = partialSamplesNow();
        if (!need || s.samples < need || s.partialWin === s.win) return;
        if (s.running || s.queue.length) return;   // the runner is busy: finals first, no partial waits
        s.partialWin = s.win;
        s.queue.push({ partial: true, win: s.win, pcm: Buffer.concat(s.buf), baseMs: s.baseMs != null ? s.baseMs : 0 });
        runQueue(key, s).catch(() => { /* surfaced in stats */ });
    }

    function enqueue(key, s) {
        if (!s.samples) return;
        const job = { win: s.win++, pcm: Buffer.concat(s.buf), baseMs: s.baseMs != null ? s.baseMs : 0, n: s.stats.windowsDone + s.queue.length + s.stats.dropped + 1 };
        s.buf = [];
        s.samples = 0;
        s.baseMs = null;
        s.queue.push(job);
        while (s.queue.length > maxQueued) {
            const p = s.queue.findIndex((j) => j.partial);   // a waiting partial goes first, and is no lost window
            if (p >= 0) { s.queue.splice(p, 1); s.stats.partialsSkipped++; continue; }
            s.queue.shift();
            s.stats.dropped++;
        }
        runQueue(key, s).catch(() => { /* surfaced in stats */ });
    }

    return {
        /** One PCM16 segment from the studio. Returns true when accepted into the window. */
        feed(key, seg, onCue) {
            if (process.env.LIVE_DRILL) return false;
            if (!key || !seg || typeof onCue !== 'function') return false;
            const pcm = seg.pcm16;
            if (!Buffer.isBuffer(pcm) || pcm.length === 0 || pcm.length % 2 !== 0 || pcm.length > MAX_SEGMENT_BYTES) return false;
            const seq = Number(seg.seq);
            const t0 = Number(seg.t0_ms);
            if (!Number.isFinite(seq) || !Number.isFinite(t0) || t0 < 0 || t0 > MAX_T0_MS) return false;
            const s = sessionFor(String(key));
            if (seq <= s.lastSeq) return false;   // send order only: duplicates and reordering are dropped
            s.lastSeq = seq;
            s.onCue = onCue;
            if (s.owner == null && seg.owner != null && /^[1-9]\d{0,15}$/.test(String(seg.owner))) s.owner = Number(seg.owner);
            if (s.baseMs === null) s.baseMs = t0;
            s.buf.push(pcm);
            s.samples += pcm.length / 2;
            s.stats.segments++;
            if (s.samples >= windowSamples) enqueue(String(key), s);
            else maybePartial(String(key), s);
            return true;
        },
        /** Flush the partial window and forget the stream (socket gone / captions off).
         *  The session stays mapped until its flush and queued windows drain, so their cues
         *  still land; a restart replaces it, and the old session's late callbacks are discarded.
         *  A discard (captions off, a new broadcaster) drops all of it and cancels a pending lookup. */
        end(key, { discard = false } = {}) {
            const k = String(key);
            const s = sessions.get(k);
            if (!s || s.ended) return;
            s.ended = true;
            if (discard) {
                s.discarded = true;
                // Replacement (04:36): the old feed's buffered and queued work dies
                // with it -- no flush cue from a broadcaster that no longer owns
                // the stream may reach viewers after ownership changes.
                s.buf = []; s.samples = 0; s.queue.length = 0; s.stats.dropped++;
                s.cancel();
                if (sessions.get(k) === s && !s.running) sessions.delete(k);
            }
            else if (s.samples) enqueue(k, s);
            // A full window still queued or waiting on the lookup is valid: runQueue forgets the session once drained.
            else if (sessions.get(k) === s && !s.running && !s.queue.length) sessions.delete(k);
        },
        stats(key) {
            const s = sessions.get(String(key));
            return s ? { ...s.stats, queued: s.queue.length, running: s.running } : null;
        },
        _sessions: sessions,
    };
}

/* A cue's language: a language subtag and at most one more, and that one well-formed BCP 47
 * (extlang, script, region or variant), so a malformed tag such as 'en-12' is left off. */
const CUE_LANG = /^[a-z]{2,3}(?:-(?:[a-z]{2,4}|\d{3}|[a-z0-9]{5,8}|\d[a-z0-9]{3}))?$/i;

/** A cue from the studio (browser engines) made safe to relay: bounded text and stamps,
 *  a plain engine tag, and its language when the tag is a plain BCP 47 shape (lower-cased;
 *  anything else is left off, so viewers read it as unknown). Returns null for nothing
 *  worth showing. */
function sanitizeCue(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const text = String(raw.text || '').replace(/\s+/g, ' ').trim().slice(0, 500);
    if (!text) return null;
    let t0 = Number(raw.t0_ms);
    if (!Number.isFinite(t0) || t0 < 0 || t0 > MAX_T0_MS) t0 = 0;
    let t1 = Number(raw.t1_ms);
    if (!Number.isFinite(t1) || t1 <= t0) t1 = t0 + 4000;
    if (t1 - t0 > 30000) t1 = t0 + 30000;
    const engine = typeof raw.engine === 'string' && /^[a-z0-9_-]{1,32}$/i.test(raw.engine) ? raw.engine : 'browser';
    const lang = typeof raw.lang === 'string' && CUE_LANG.test(raw.lang) ? raw.lang.toLowerCase() : null;
    return { text, final: true, engine, t0_ms: Math.round(t0), t1_ms: Math.round(t1), ...(lang ? { lang } : {}) };
}

/** Fixed-window limiter for relayed cues (a stuck engine must not flood viewers). */
function makeCueRateLimiter(opts) {
    const o = opts || {};
    const max = o.max > 0 ? o.max : 10;
    const windowMs = o.windowMs > 0 ? o.windowMs : 1000;
    const buckets = new Map();
    const allow = (key, now) => {
        const t = typeof now === 'number' ? now : Date.now();
        let b = buckets.get(key);
        if (!b || t - b.at >= windowMs) { b = { n: 0, at: t }; buckets.set(key, b); }
        if (b.n >= max) return false;
        b.n++;
        return true;
    };
    allow.forget = (key) => { buckets.delete(key); };
    return allow;
}

module.exports = { createCaptionSessions, verifiedLang, wavBuffer, SAMPLE_RATE, MAX_SEGMENT_BYTES, sanitizeCue, makeCueRateLimiter, partialMsFrom };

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
    const transcribeDetailed = o.transcribeDetailed || ((file) => require('./transcribe').transcribeWavDetailed(file, { live: true }));
    const windowMs = o.windowMs > 0 ? o.windowMs : DEFAULT_WINDOW_MS;
    const windowSamples = Math.round(SAMPLE_RATE * windowMs / 1000);
    const maxQueued = o.maxQueued != null ? o.maxQueued : DEFAULT_MAX_QUEUED;
    const dir = o.dir || path.join(os.tmpdir(), 'ov-captions');
    const log = o.log || console;
    const sessions = new Map();

    function safeKey(key) { return String(key).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'stream'; }

    function sessionFor(key) {
        let s = sessions.get(key);
        if (!s) {
            s = {
                buf: [], samples: 0, baseMs: null, lastSeq: -1, queue: [], running: false, onCue: null,
                stats: { segments: 0, windowsDone: 0, cues: 0, failures: 0, dropped: 0 },
            };
            sessions.set(key, s);
        }
        return s;
    }

    async function runQueue(key, s) {
        if (s.running) return;
        s.running = true;
        try {
            while (s.queue.length) {
                const job = s.queue.shift();
                const began = Date.now();
                let file = null;
                try {
                    fs.mkdirSync(dir, { recursive: true });
                    file = path.join(dir, `${safeKey(key)}-${job.n}.wav`);
                    fs.writeFileSync(file, wavBuffer(job.pcm));
                    const r = await transcribeDetailed(file);
                    const engineMs = Date.now() - began;
                    s.stats.windowsDone++;
                    if (r && r.ok) {
                        const segs = Array.isArray(r.segments) && r.segments.length
                            ? r.segments
                            : (r.text ? [{ start: 0, end: job.pcm.length / (SAMPLE_RATE * 2), text: r.text }] : []);
                        for (const g of segs) {
                            const text = String((g && g.text) || '').trim();
                            if (!text) continue;
                            s.stats.cues++;
                            if (s.onCue) s.onCue({
                                text, final: true, engine: 'server',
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
        }
    }

    function enqueue(key, s) {
        if (!s.samples) return;
        const job = { pcm: Buffer.concat(s.buf), baseMs: s.baseMs != null ? s.baseMs : 0, n: s.stats.windowsDone + s.queue.length + s.stats.dropped + 1 };
        s.buf = [];
        s.samples = 0;
        s.baseMs = null;
        s.queue.push(job);
        while (s.queue.length > maxQueued) {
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
            if (s.baseMs === null) s.baseMs = t0;
            s.buf.push(pcm);
            s.samples += pcm.length / 2;
            s.stats.segments++;
            if (s.samples >= windowSamples) enqueue(String(key), s);
            return true;
        },
        /** Flush the partial window and forget the stream (socket gone / captions off). */
        end(key) {
            const k = String(key);
            const s = sessions.get(k);
            if (!s) return;
            sessions.delete(k);
            if (s.samples) enqueue(k, s);
        },
        stats(key) {
            const s = sessions.get(String(key));
            return s ? { ...s.stats, queued: s.queue.length, running: s.running } : null;
        },
        _sessions: sessions,
    };
}

module.exports = { createCaptionSessions, wavBuffer, SAMPLE_RATE, MAX_SEGMENT_BYTES };

'use strict';
/**
 * Speech-engine benchmark (plan-media-brain "Open": benchmark live and batch speech engines on
 * representative streams and validate accuracy, cost and production availability).
 *
 * This module is the measuring stick, deliberately engine-agnostic:
 *   - normalize + word-error-rate scoring (micro-averaged over reference words);
 *   - runners for the two engines Live already uses (Parakeet TDT and whisper.cpp, same env
 *     names and argv as server/ai/transcribe.js) plus custom engines from an env template
 *     (`SPEECH_BENCH_ENGINE_<ID>="bin --flag {audio} {lang}"`, transcript on stdout) — the
 *     GPU-node candidates (Nemotron streaming, Parakeet Unified, Voxtral Realtime, Canary-Qwen,
 *     Granite Speech, Qwen3-ASR) plug in the same way when X7 runs them;
 *   - availability is a result, not a crash: a missing binary/model is recorded as skipped
 *     with its reason, so a report shows what production could actually run.
 *
 * The CLI is scripts/speech-bench.js. Real-engine runs belong on the GPU node against real
 * streams; the test suite drives it with a fake engine.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = os.homedir();
const PARAKEET_BIN = process.env.PARAKEET_BIN || path.join(HOME, 'whisper.cpp/build/bin/parakeet-cli');
const PARAKEET_MODEL = process.env.PARAKEET_MODEL || path.join(HOME, 'whisper.cpp/models/ggml-parakeet-tdt-0.6b-v3-q8_0.bin');
const WHISPER_BIN = process.env.WHISPER_BIN || path.join(HOME, 'whisper.cpp/build/bin/whisper-cli');
const WHISPER_MODEL = process.env.WHISPER_MODEL || path.join(HOME, 'whisper.cpp/models/ggml-base.en.bin');

/** Lowercase, punctuation stripped, whitespace collapsed — the text WER is computed over. */
function normalizeWords(text) {
    return String(text || '')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .split(/\s+/)
        .filter(Boolean);
}

/** Word error rate with substitution/insertion/deletion counts (classic DP alignment). */
function wer(refText, hypText) {
    const ref = normalizeWords(refText);
    const hyp = normalizeWords(hypText);
    const n = ref.length;
    const m = hyp.length;
    if (n === 0) return { wer: m === 0 ? 0 : 1, subs: 0, dels: 0, ins: m, refWords: 0 };
    const dp = Array.from({ length: n + 1 }, (_, i) => {
        const row = new Array(m + 1).fill(0);
        row[0] = i;
        return row;
    });
    for (let j = 0; j <= m; j++) dp[0][j] = j;
    for (let i = 1; i <= n; i++) {
        for (let j = 1; j <= m; j++) {
            dp[i][j] = Math.min(
                dp[i - 1][j] + 1,
                dp[i][j - 1] + 1,
                dp[i - 1][j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1));
        }
    }
    // Backtrack the counts.
    let subs = 0, dels = 0, ins = 0, i = n, j = m;
    while (i > 0 || j > 0) {
        if (i > 0 && j > 0 && dp[i][j] === dp[i - 1][j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1)) {
            if (ref[i - 1] !== hyp[j - 1]) subs++;
            i--; j--;
        } else if (j > 0 && dp[i][j] === dp[i][j - 1] + 1) { ins++; j--; }
        else { dels++; i--; }
    }
    return { wer: (subs + dels + ins) / n, subs, dels, ins, refWords: n };
}

const exists = (p) => { try { return !!p && fs.existsSync(p); } catch { return false; } };

function customEngine(id) {
    const template = process.env[`SPEECH_BENCH_ENGINE_${id.toUpperCase()}`] || '';
    if (!template.trim()) return null;
    const parts = template.trim().split(/\s+/);
    const [bin, ...rest] = parts;
    return {
        id,
        available: () => ({ ok: exists(bin) || /^[a-z0-9._-]+$/i.test(bin), reason: exists(bin) || /^[a-z0-9._-]+$/i.test(bin) ? null : 'binary not found' }),
        args: (audio, lang) => rest.map((a) => a.replaceAll('{audio}', audio).replaceAll('{lang}', lang || 'en')),
        bin,
        kind: 'stdout',
    };
}

/** Engine descriptors: how to spot availability and how a transcript comes back. */
function engineFor(id) {
    if (id === 'parakeet') return {
        id,
        available: () => !exists(PARAKEET_BIN) ? { ok: false, reason: `parakeet-cli not found at ${PARAKEET_BIN}` }
            : !exists(PARAKEET_MODEL) ? { ok: false, reason: `parakeet model not found at ${PARAKEET_MODEL}` } : { ok: true, reason: null },
        args: (audio) => ['-t', '4', '-ps', '-np', '-m', PARAKEET_MODEL, '-f', audio],
        bin: PARAKEET_BIN,
        kind: 'stdout',
    };
    if (id === 'whisper') return {
        id,
        available: () => !exists(WHISPER_BIN) ? { ok: false, reason: `whisper-cli not found at ${WHISPER_BIN}` }
            : !exists(WHISPER_MODEL) ? { ok: false, reason: `whisper model not found at ${WHISPER_MODEL}` } : { ok: true, reason: null },
        args: (audio, lang, outBase) => ['-m', WHISPER_MODEL, '-f', audio, '-oj', '-of', outBase, '-t', '4', '-l', lang || 'en'],
        bin: WHISPER_BIN,
        kind: 'whisper-json',
    };
    return customEngine(id);
}

function runProcess(bin, args, { timeoutMs = 600000 } = {}) {
    return new Promise((resolve) => {
        const started = Date.now();
        const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* */ } }, timeoutMs);
        child.stdout.on('data', (d) => { stdout += d; });
        child.stderr.on('data', (d) => { stderr += d; });
        child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, error: String(e.message || e), stdout, stderr, latencyMs: Date.now() - started }); });
        child.on('close', (code) => {
            clearTimeout(timer);
            resolve({ ok: code === 0, error: code === 0 ? null : `exit ${code}: ${stderr.trim().slice(0, 300)}`, stdout, stderr, latencyMs: Date.now() - started });
        });
    });
}

/** Run one engine over one clip. Never throws: unavailable/failed engines come back as records. */
async function runClip(engineId, clip, opts = {}) {
    const engine = engineFor(engineId);
    const base = { engine: engineId, audio: clip.audio, lang: clip.lang || 'en' };
    if (!engine) return { ...base, ok: false, skipped: true, reason: `unknown engine ${engineId} (set SPEECH_BENCH_ENGINE_${String(engineId).toUpperCase()})` };
    const gate = engine.available();
    if (!gate.ok) return { ...base, ok: false, skipped: true, reason: gate.reason };
    const outBase = path.join(os.tmpdir(), `speech-bench-${process.pid}-${Date.now()}`);
    const args = engine.args(clip.audio, clip.lang, outBase);
    const run = opts.spawnImpl ? await opts.spawnImpl(engine.bin, args, opts) : await runProcess(engine.bin, args, opts);
    let transcript = run.stdout || '';
    if (engine.kind === 'whisper-json') {
        try {
            const data = JSON.parse(fs.readFileSync(`${outBase}.json`, 'utf8'));
            transcript = (data.transcription || []).map((s) => s.text || '').join(' ').trim();
            fs.rmSync(`${outBase}.json`, { force: true });
        } catch { /* a failed run leaves no json; transcript stays empty */ }
    }
    const score = wer(clip.ref, transcript);
    return {
        ...base, ok: !!run.ok, error: run.error || null, transcript: transcript.trim(),
        latencyMs: run.latencyMs, audioSec: clip.audioSec || null, ...score,
    };
}

/** Run every engine over every clip serially (benchmarks measure one stream at a time). */
async function bench({ clips = [], engines = [], ...opts } = {}) {
    const records = [];
    for (const clip of clips) {
        for (const engineId of engines) records.push(await runClip(engineId, clip, opts));
    }
    return records;
}

/** Per-engine rollup: micro-averaged WER (errors over reference words), latency, speed. */
function summarize(records = []) {
    const byEngine = new Map();
    for (const r of records) {
        if (!byEngine.has(r.engine)) byEngine.set(r.engine, { engine: r.engine, clips: 0, skipped: 0, failed: 0, errors: 0, refWords: 0, latencyMs: 0, audioSec: 0, reasons: [] });
        const g = byEngine.get(r.engine);
        if (r.skipped) { g.skipped++; if (r.reason) g.reasons.push(r.reason); continue; }
        if (!r.ok) { g.failed++; continue; }
        g.clips++;
        g.errors += (r.subs || 0) + (r.dels || 0) + (r.ins || 0);
        g.refWords += r.refWords || 0;
        g.latencyMs += r.latencyMs || 0;
        g.audioSec += r.audioSec || 0;
    }
    return [...byEngine.values()].map((g) => ({
        engine: g.engine,
        clips: g.clips, skipped: g.skipped, failed: g.failed,
        wer: g.refWords ? g.errors / g.refWords : null,
        meanLatencyMs: g.clips ? Math.round(g.latencyMs / g.clips) : null,
        secondsPerAudioSecond: g.audioSec ? Number((g.latencyMs / 1000 / g.audioSec).toFixed(3)) : null,
        reasons: g.reasons,
    }));
}

module.exports = { normalizeWords, wer, engineFor, runClip, bench, summarize };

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
// Production's own rules, not copies: which languages Parakeet decodes, and how many threads a
// decode gets on the live lane (2) and the batch lane (WHISPER_THREADS, default 4).
const { parakeetDecodes, threadsFor } = require('./transcribe');

const HOME = os.homedir();
const PARAKEET_BIN = process.env.PARAKEET_BIN || path.join(HOME, 'whisper.cpp/build/bin/parakeet-cli');
const PARAKEET_MODEL = process.env.PARAKEET_MODEL || path.join(HOME, 'whisper.cpp/models/ggml-parakeet-tdt-0.6b-v3-q8_0.bin');
const WHISPER_BIN = process.env.WHISPER_BIN || path.join(HOME, 'whisper.cpp/build/bin/whisper-cli');
const WHISPER_MODEL = process.env.WHISPER_MODEL || path.join(HOME, 'whisper.cpp/models/ggml-base.en.bin');
// Non-English clips decode with the multilingual model, as production does (transcribe.js
// _modelFor). Unlike production the bench never falls back to the English model: an
// English-only model cannot decode Hindi, so that run would only measure a wrong setup.
const WHISPER_MODEL_MULTI = process.env.WHISPER_MODEL_MULTI || path.join(HOME, 'whisper.cpp/models/ggml-base.bin');
// whisper.cpp's English-only models are the *.en files (ggml-base.en.bin, ggml-small.en-q5_1.bin).
const ENGLISH_ONLY_MODEL = /\.en(?:[._-][^/\\]*)?$/i;
// setTimeout's ceiling: a larger delay fires at once, so it is no bound at all.
const MAX_TIMEOUT_MS = 2147483647;
// How long a killed engine gets to be reaped before the run settles anyway.
const KILL_GRACE_MS = 2000;

/**
 * Lowercase, punctuation stripped, whitespace collapsed — the text WER is computed over.
 * Unicode-normalized first (NFKD): canonically equivalent spellings (precomposed café vs
 * e + combining acute) score identically. Only Latin/Greek/Cyrillic-style combining marks
 * (U+0300–U+036F) are stripped as accents; other marks (e.g. Devanagari vowel signs, category
 * Mn) are KEPT and stay inside their word — stripping them would merge distinct Hindi words
 * into a false 0% error. Reviewer cases: café/cafe must score 0, distinct Hindi words must not.
 */
function normalizeWords(text) {
    return String(text || '')
        .normalize('NFKD')
        .toLowerCase()
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ')
        .split(/\s+/)
        .filter(Boolean);
}

/**
 * Word error rate with substitution/insertion/deletion counts (Levenshtein alignment over words).
 * Memory is linear: two rows of typed arrays carry each cell's cost and its substitution and
 * insertion counts (deletions are the rest of the cost), so an hour-long stream (8,000 vs 8,000
 * words) or a 4-5 h one (40,000 vs 40,000) scores in a few hundred KB instead of the full
 * (n+1)x(m+1) table (582 MB and 3.4 GB, the second one past the heap limit, which killed the
 * whole run before its report was written). Each cell keeps the predecessor the old backtrack
 * preferred (match/substitution, then insertion, then deletion), so the counts are the same.
 */
function wer(refText, hypText) {
    const refWords = normalizeWords(refText);
    const hypWords = normalizeWords(hypText);
    const n = refWords.length;
    const m = hypWords.length;
    if (n === 0) return { wer: m === 0 ? 0 : 1, subs: 0, dels: 0, ins: m, refWords: 0 };
    // Words become integer ids: the inner loop compares numbers, not strings.
    const ids = new Map();
    const idOf = (w) => { let id = ids.get(w); if (id === undefined) { id = ids.size; ids.set(w, id); } return id; };
    const ref = Int32Array.from(refWords, idOf);
    const hyp = Int32Array.from(hypWords, idOf);
    // Each cell: its cost, and its substitution and insertion counts packed in one exact
    // float (subs * 2^26 + ins; both stay below 2^26 words, about 1,500 h of speech).
    const SUB = 67108864;
    let cost = new Int32Array(m + 1), cnt = new Float64Array(m + 1);
    let nCost = new Int32Array(m + 1), nCnt = new Float64Array(m + 1);
    for (let j = 0; j <= m; j++) { cost[j] = j; cnt[j] = j; }
    for (let i = 1; i <= n; i++) {
        const r = ref[i - 1];
        nCost[0] = i; nCnt[0] = 0;
        let leftCost = i, leftCnt = 0;
        for (let j = 1; j <= m; j++) {
            const same = r === hyp[j - 1];
            const diag = same ? cost[j - 1] : cost[j - 1] + 1;
            const up = cost[j] + 1;
            const left = leftCost + 1;
            if (diag <= left && diag <= up) { leftCost = diag; leftCnt = same ? cnt[j - 1] : cnt[j - 1] + SUB; }
            else if (left <= up) { leftCost = left; leftCnt += 1; }
            else { leftCost = up; leftCnt = cnt[j]; }
            nCost[j] = leftCost; nCnt[j] = leftCnt;
        }
        [cost, nCost] = [nCost, cost];
        [cnt, nCnt] = [nCnt, cnt];
    }
    const a = cnt[m] % SUB, s = (cnt[m] - a) / SUB, d = cost[m] - s - a;
    return { wer: cost[m] / n, subs: s, dels: d, ins: a, refWords: n };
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

const requestedLang = (lang) => String(lang || 'en').trim().toLowerCase() || 'en';

/** The whisper model a clip in `lang` decodes with: English → WHISPER_MODEL, else WHISPER_MODEL_MULTI. */
function whisperModelFor(lang) {
    return requestedLang(lang) === 'en' ? WHISPER_MODEL : WHISPER_MODEL_MULTI;
}

/** Why a timeout is unusable, or null. Undefined means the default. */
function timeoutProblem(timeoutMs) {
    if (timeoutMs === undefined) return null;
    return Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= MAX_TIMEOUT_MS ? null
        : `invalid timeoutMs ${JSON.stringify(timeoutMs)}: a whole number of milliseconds from 1 to ${MAX_TIMEOUT_MS}`;
}

const positiveNumber = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;

/** The lane a run measures: 'batch' (VOD/clip backfill, the default) or 'live'. */
const LANES = ['batch', 'live'];
const laneOf = (lane) => (lane === undefined ? 'batch' : lane);
/** The threads production gives a decode on `lane` (transcribe.js _threads). */
const threadsOn = (lane) => threadsFor(laneOf(lane) === 'live');

/** Engine descriptors: how to spot availability and how a transcript comes back. */
function engineFor(id) {
    if (id === 'parakeet') return {
        id,
        // Production sends a language Parakeet cannot decode to whisper (transcribe.js
        // engineFor): scoring Parakeet on it would measure a run production never makes.
        available: (lang) => !parakeetDecodes(requestedLang(lang)) ? { ok: false, reason: `parakeet does not decode "${requestedLang(lang)}" (production sends it to whisper)` }
            : !exists(PARAKEET_BIN) ? { ok: false, reason: `parakeet-cli not found at ${PARAKEET_BIN}` }
            : !exists(PARAKEET_MODEL) ? { ok: false, reason: `parakeet model not found at ${PARAKEET_MODEL}` } : { ok: true, reason: null },
        args: (audio, lang, outBase, threads) => ['-t', String(threads), '-ps', '-np', '-m', PARAKEET_MODEL, '-f', audio],
        bin: PARAKEET_BIN,
        kind: 'parakeet-tokens',
    };
    if (id === 'whisper') return {
        id,
        available: (lang) => {
            const model = whisperModelFor(lang);
            const want = requestedLang(lang);
            if (!exists(WHISPER_BIN)) return { ok: false, reason: `whisper-cli not found at ${WHISPER_BIN}` };
            if (want !== 'en' && ENGLISH_ONLY_MODEL.test(model)) return { ok: false, reason: `whisper model ${model} is English-only; "${want}" needs a multilingual model (WHISPER_MODEL_MULTI)` };
            if (!exists(model)) return { ok: false, reason: `whisper model not found at ${model}${want !== 'en' ? ` ("${want}" needs a multilingual model, WHISPER_MODEL_MULTI)` : ''}` };
            return { ok: true, reason: null };
        },
        args: (audio, lang, outBase, threads) => ['-m', whisperModelFor(lang), '-f', audio, '-oj', '-of', outBase, '-t', String(threads), '-l', requestedLang(lang)],
        bin: WHISPER_BIN,
        kind: 'whisper-json',
    };
    return customEngine(id);
}

const TOKEN_LINE = /t0=\s*(-?\d+)\s+t1=\s*(-?\d+)\s+word_start=(true|false)\s+"(.*)"\s*$/;
const FILLER_RE = /(^|[\s,])(?:uh+|um+|uhm|erm|mm+)(?=[\s,.!?]|$)[,]?/gi;

/** Parakeet's transcript: `parakeet-cli -ps` prints every token on stderr (the same lines
 *  server/ai/transcribe.js parseParakeet reads), nothing usable on stdout. Join the pieces
 *  the way production does — word-start pieces carry the marks, control tokens drop out. */
function parseParakeetTokens(stderr) {
    let text = '';
    for (const line of String(stderr || '').split('\n')) {
        const m = TOKEN_LINE.exec(line);
        if (!m) continue;
        const raw = m[4];
        if (/^<.*>$/.test(raw)) continue;
        const piece = raw.replace(/\u2581/g, ' ');
        text += m[3] === 'true' && !piece.startsWith(' ') ? ` ${piece}` : piece;
    }
    return text.replace(FILLER_RE, '$1').replace(/\s+([,.!?])/g, '$1').replace(/\s+/g, ' ').replace(/^[,\s]+/, '').trim();
}

function runProcess(bin, args, { timeoutMs = 600000 } = {}) {
    return new Promise((resolve) => {
        const started = Date.now();
        let child;
        try { child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] }); }
        catch (e) { resolve({ ok: false, error: String(e.message || e), stdout: '', stderr: '', latencyMs: Date.now() - started }); return; }
        let stdout = '';
        let stderr = '';
        let settled = false;
        let exited = false;
        let timeoutRecord = null;
        let grace = null;
        // What went wrong while cleaning up after a timeout: reported with it, never in its place.
        const cleanupNotes = [];
        const settle = (result) => { if (settled) return; settled = true; clearTimeout(timer); clearTimeout(grace); resolve(result); };
        const settleTimedOut = () => settle({ ...timeoutRecord, error: [timeoutRecord.error, ...cleanupNotes].join('; '), stdout, stderr, latencyMs: Date.now() - started });
        // Decode as UTF-8 across chunk boundaries: `string += Buffer` decodes each chunk on its
        // own, so a character split between two reads became two U+FFFD and a false error.
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        // Bound the cleanup of the child we own: at the timeout kill it, stop reading its pipes
        // (a grandchild holding them would keep 'close' away, 400 ms became 1.50 s) and settle
        // once it has exited and been reaped — never while it can still write its output — or,
        // if the kernel has not reaped it within KILL_GRACE_MS, settle anyway and say so.
        // A cleanup step that fails (kill() emits 'error' or throws, e.g. EPERM) is added to the
        // timeout's error: the record stays timedOut and still waits for the exit or the grace.
        const timer = setTimeout(() => {
            timeoutRecord = { ok: false, timedOut: true, error: `timeout after ${timeoutMs}ms` };
            try { child.kill('SIGKILL'); } catch (e) { cleanupNotes.push(`SIGKILL failed: ${e.message || e}`); }
            for (const pipe of [child.stdout, child.stderr]) {
                try { pipe.destroy(); } catch (e) { cleanupNotes.push(`pipe not closed: ${e.message || e}`); }
            }
            if (exited) settleTimedOut();
            else grace = setTimeout(() => { cleanupNotes.push(`not reaped ${KILL_GRACE_MS}ms after SIGKILL`); settleTimedOut(); }, KILL_GRACE_MS);
        }, timeoutMs);
        child.stdout.on('data', (d) => { stdout += d; });
        child.stderr.on('data', (d) => { stderr += d; });
        child.on('exit', () => {
            exited = true;
            if (timeoutRecord) settleTimedOut();
        });
        child.on('error', (e) => {
            if (timeoutRecord) { cleanupNotes.push(`cleanup error: ${e.message || e}`); return; }
            settle({ ok: false, error: String(e.message || e), stdout, stderr, latencyMs: Date.now() - started });
        });
        child.on('close', (code) => {
            if (timeoutRecord) return;
            settle({ ok: code === 0, error: code === 0 ? null : `exit ${code}: ${stderr.trim().slice(0, 300)}`, stdout, stderr, latencyMs: Date.now() - started });
        });
    });
}

// A language whisper actually decoded in: a whisper.cpp code ("en", "hi", "haw"), never the
// "auto" it was asked for and never a blank or padded label.
const RESOLVED_LANG = /^[a-z]{2,3}$/;

/** Whisper's -oj JSON, validated: every segment has text, and the model and the language it
 *  actually decoded in are the ones asked for (an English-only model forces "en"). With "auto"
 *  the decoded language must still be resolved: an unresolved or blank label means the outcome
 *  is unknown, so an empty transcript is not proven silence. Returns { transcript, language }
 *  or { error }; an empty transcription array with a resolved language is real silence. */
function readWhisperJson(data, lang) {
    if (!data || typeof data !== 'object' || !Array.isArray(data.transcription)) return { error: 'whisper produced no valid JSON transcript' };
    const bad = data.transcription.findIndex((seg) => !seg || typeof seg !== 'object' || typeof seg.text !== 'string');
    if (bad >= 0) return { error: `whisper JSON segment ${bad} is malformed (no text)` };
    const want = requestedLang(lang);
    const label = data.result && typeof data.result.language === 'string' ? data.result.language.toLowerCase() : null;
    const got = label !== null && RESOLVED_LANG.test(label) ? label : null;
    if (!got) return { error: label === null ? 'whisper JSON has no resolved language' : `whisper JSON has no resolved language (got ${JSON.stringify(label)})` };
    if (want !== 'en' && !(data.model && data.model.multilingual === true)) return { error: `whisper ran an English-only model for "${want}"` };
    if (want !== 'auto' && got !== want) return { error: `whisper decoded "${got}", asked for "${want}"` };
    return { transcript: data.transcription.map((seg) => seg.text).join(' ').trim(), language: got };
}

/** Run one engine over one clip. Never throws: unavailable/failed engines come back as records. */
async function runClip(engineId, clip, opts = {}) {
    const engine = engineFor(engineId);
    const base = { engine: engineId, audio: clip.audio, lang: clip.lang || 'en' };
    if (!engine) return { ...base, ok: false, skipped: true, reason: `unknown engine ${engineId} (set SPEECH_BENCH_ENGINE_${String(engineId).toUpperCase()})` };
    const badTimeout = timeoutProblem(opts.timeoutMs);
    if (badTimeout) return { ...base, ok: false, error: badTimeout };
    if (!LANES.includes(laneOf(opts.lane))) return { ...base, ok: false, error: `invalid lane ${JSON.stringify(opts.lane)}: ${LANES.join(' or ')}` };
    // A clip whose audio is not there says so: it is a corpus problem, not an engine failure.
    if (!exists(clip.audio)) return { ...base, ok: false, skipped: true, inputMissing: true, reason: `audio file not found: ${clip.audio}` };
    const gate = engine.available(clip.lang);
    if (!gate.ok) return { ...base, ok: false, skipped: true, reason: gate.reason };
    // Whisper writes into a directory of this run's own, removed whole afterwards: a late
    // writer (a straggler the engine started) then finds no directory instead of recreating
    // the output file next to every other run's.
    let outDir = null;
    if (engine.kind === 'whisper-json') {
        try { outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'speech-bench-')); }
        catch (e) { return { ...base, ok: false, error: `no output directory: ${e.message || e}` }; }
    }
    const outBase = outDir ? path.join(outDir, 'out') : null;
    let transcript = '';
    let ok = false;
    let error = null;
    let run = {};
    let decodedLang;
    const lane = laneOf(opts.lane);
    const threads = engine.kind === 'stdout' ? null : threadsOn(lane);
    try {
        const args = engine.args(clip.audio, clip.lang, outBase, threads);
        run = opts.spawnImpl ? await opts.spawnImpl(engine.bin, args, opts) : await runProcess(engine.bin, args, opts);
        transcript = run.stdout || '';
        ok = !!run.ok;
        error = run.error || null;
        if (engine.kind === 'parakeet-tokens') {
            transcript = parseParakeetTokens(run.stderr || '');
        } else if (engine.kind === 'whisper-json') {
            // Missing, invalid or malformed JSON, or a decode in the wrong language, is a failed
            // run, never successful empty speech.
            let data = null;
            try { data = JSON.parse(fs.readFileSync(`${outBase}.json`, 'utf8')); } catch { data = null; }
            const read = readWhisperJson(data, clip.lang);
            decodedLang = read.language || 'unknown';
            if (read.error) {
                ok = false;
                transcript = '';
                if (!error) error = read.error;
            } else {
                transcript = read.transcript;
            }
        }
    } finally {
        if (outDir) { try { fs.rmSync(outDir, { recursive: true, force: true }); } catch { /* */ } }
    }
    const score = wer(clip.ref, transcript);
    return {
        ...base, ok, error, timedOut: !!run.timedOut, transcript: transcript.trim(), lane, threads,
        ...(decodedLang !== undefined ? { decodedLang } : {}),
        latencyMs: run.latencyMs, audioSec: positiveNumber(clip.audioSec) ? clip.audioSec : null,
        caseKind: score.refWords === 0 ? 'silence' : 'speech', ...score,
    };
}

/** What makes a corpus row unusable: the bench rejects the manifest rather than scoring
 *  guesses. `ref: ''` is a valid silence case; a missing ref is not. audioSec is required so
 *  latency and duration are always measured over the same cases. */
function clipProblems(clip) {
    const problems = [];
    if (!clip || typeof clip !== 'object') return ['row is not an object'];
    if (typeof clip.audio !== 'string' || !clip.audio.trim()) problems.push('audio is required');
    if (typeof clip.ref !== 'string') problems.push('ref is required (use "" for a silence case)');
    if (!positiveNumber(clip.audioSec)) problems.push('audioSec must be a positive number');
    if (clip.lang != null && typeof clip.lang !== 'string') problems.push('lang must be a string');
    return problems;
}

/** Run every engine over every clip serially (benchmarks measure one stream at a time).
 *  onRecord(records) is called after each record, so a caller can keep what is done. */
async function bench({ clips = [], engines = [], onRecord, ...opts } = {}) {
    const records = [];
    for (const clip of clips) {
        for (const engineId of engines) {
            records.push(await runClip(engineId, clip, opts));
            if (onRecord) onRecord(records);
        }
    }
    return records;
}

/** Per-engine rollup: micro-averaged WER (errors over reference words), latency, speed. */
function summarize(records = []) {
    const byEngine = new Map();
    for (const r of records) {
        if (!byEngine.has(r.engine)) byEngine.set(r.engine, { engine: r.engine, clips: 0, skipped: 0, failed: 0, errors: 0, refWords: 0, latencyCases: 0, latencyMs: 0, rateCases: 0, rateLatencyMs: 0, audioSec: 0, silenceCases: 0, silenceCorrect: 0, reasons: [] });
        const g = byEngine.get(r.engine);
        if (r.skipped) { g.skipped++; if (r.reason) g.reasons.push(r.reason); continue; }
        if (!r.ok) { g.failed++; if (r.error) g.reasons.push(r.error); continue; }
        if (r.caseKind === 'silence' || (r.refWords || 0) === 0) {
            // Valid silence is reported separately, never folded into WER as insertions.
            g.silenceCases++;
            if (!String(r.transcript || '').trim()) g.silenceCorrect++;
            continue;
        }
        g.clips++;
        g.errors += (r.subs || 0) + (r.dels || 0) + (r.ins || 0);
        g.refWords += r.refWords || 0;
        // Latency and speed only over the cases that measured them, and speed over cases that
        // measured both: a clip without a duration must not add its latency to the numerator.
        if (typeof r.latencyMs === 'number' && Number.isFinite(r.latencyMs) && r.latencyMs >= 0) {
            g.latencyCases++;
            g.latencyMs += r.latencyMs;
            if (positiveNumber(r.audioSec)) { g.rateCases++; g.rateLatencyMs += r.latencyMs; g.audioSec += r.audioSec; }
        }
    }
    return [...byEngine.values()].map((g) => ({
        engine: g.engine,
        clips: g.clips, skipped: g.skipped, failed: g.failed,
        silence: { cases: g.silenceCases, correctSilent: g.silenceCorrect, falseSpeech: g.silenceCases - g.silenceCorrect },
        wer: g.refWords ? g.errors / g.refWords : null,
        meanLatencyMs: g.latencyCases ? Math.round(g.latencyMs / g.latencyCases) : null,
        secondsPerAudioSecond: g.rateCases ? Number((g.rateLatencyMs / 1000 / g.audioSec).toFixed(3)) : null,
        speedCases: g.rateCases,
        reasons: [...new Set(g.reasons)],
    }));
}

module.exports = { normalizeWords, wer, engineFor, runClip, bench, summarize, parseParakeetTokens, clipProblems, timeoutProblem, threadsOn, LANES, MAX_TIMEOUT_MS };

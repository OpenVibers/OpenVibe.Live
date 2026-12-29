#!/usr/bin/env node
'use strict';
/**
 * Benchmark speech engines on representative clips (plan-media-brain, speech system step).
 *
 *   node scripts/speech-bench.js --manifest clips.jsonl --engines parakeet,whisper --out report.json
 *
 * clips.jsonl: one JSON object per line: {"audio": "a.wav", "ref": "reference transcript"
 * ("" is a silence case), "lang": "en", "audioSec": 12.5} — incomplete rows are rejected
 * before anything runs. `--timeout-ms` bounds each engine run (a whole number of ms; anything
 * else is rejected before anything runs). Engines: `parakeet` / `whisper` use Live's installed
 * binaries and models (same env names as server/ai/transcribe.js); any other id needs
 * SPEECH_BENCH_ENGINE_<ID>="bin --flag {audio} {lang}" (transcript on stdout) — that is how
 * the GPU-node candidates (Nemotron, Parakeet Unified, Voxtral, Canary-Qwen, Granite,
 * Qwen3-ASR) join the same report. Missing engines are reported as skipped with the reason;
 * silence cases ("" refs) are reported as correct silence vs false speech, apart from WER and
 * from failures. The exit code is 2 only when no engine completed any clip, speech or silence.
 * Flags take `--flag value` or `--flag=value`; an unknown flag or a flag without its value is
 * refused before anything runs. `--lane live|batch` (default batch) gives each engine the
 * threads production gives that lane. A row whose audio file is missing is rejected with the
 * other incomplete rows. With --out, the report is rewritten after every clip x engine, so a
 * run that dies part-way keeps what it measured.
 */
const fs = require('fs');
const path = require('path');
const { bench, summarize, clipProblems, timeoutProblem, LANES } = require('../server/ai/speech-bench');

const USAGE = 'usage: node scripts/speech-bench.js --manifest clips.jsonl --engines parakeet,whisper [--timeout-ms N] [--lane batch|live] [--out report.json]';
const FLAGS = ['--manifest', '--engines', '--timeout-ms', '--lane', '--out'];

/** --flag value and --flag=value alike. { flags } or { error }: an unknown flag, a repeated
 *  one or one without its value is an error, never silently dropped (--out=r.json used to
 *  exit 0 with no report, --timeout-ms=300 used to run with the 600 s default). */
function parseFlags(argv) {
    const flags = {};
    for (let i = 0; i < argv.length; i++) {
        const token = argv[i];
        const eq = token.indexOf('=');
        const name = token.startsWith('--') && eq > 0 ? token.slice(0, eq) : token;
        if (!FLAGS.includes(name)) return { error: `unknown argument ${JSON.stringify(token)}` };
        if (Object.prototype.hasOwnProperty.call(flags, name)) return { error: `${name} given twice` };
        let value;
        if (name !== token) value = token.slice(eq + 1);
        else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) value = argv[++i];
        flags[name] = value;
    }
    return { flags };
}

(async () => {
    const parsed = parseFlags(process.argv.slice(2));
    if (parsed.error) { console.error(`speech-bench: ${parsed.error} — nothing ran\n${USAGE}`); process.exit(1); }
    const { flags } = parsed;
    for (const name of ['--manifest', '--engines', '--lane', '--out']) {
        if (name in flags && !flags[name]) { console.error(`speech-bench: ${name} needs a value — nothing ran\n${USAGE}`); process.exit(1); }
    }
    const manifestPath = flags['--manifest'];
    if (!manifestPath) { console.error(USAGE); process.exit(1); }
    // A bad --timeout-ms is refused before anything runs, never replaced by the default
    // (abc) or turned into an instant timeout (-5).
    let timeoutMs;
    if ('--timeout-ms' in flags) {
        const raw = flags['--timeout-ms'];
        timeoutMs = /^\d+$/.test(String(raw)) ? Number(raw) : NaN;
        const bad = timeoutProblem(timeoutMs);
        if (bad) { console.error(`speech-bench: --timeout-ms ${raw === undefined ? '(missing)' : JSON.stringify(raw)}: ${bad} — nothing ran`); process.exit(1); }
    }
    const lane = flags['--lane'] || 'batch';
    if (!LANES.includes(lane)) { console.error(`speech-bench: --lane ${JSON.stringify(lane)}: ${LANES.join(' or ')} — nothing ran`); process.exit(1); }
    const dir = path.dirname(path.resolve(manifestPath));
    const lines = fs.readFileSync(manifestPath, 'utf8').split(/\n/).filter((l) => l.trim());
    const clips = [];
    const problems = [];
    lines.forEach((line, i) => {
        let c = null;
        try { c = JSON.parse(line); } catch { problems.push(`line ${i + 1}: not valid JSON`); return; }
        const bad = clipProblems(c);
        if (bad.length) { problems.push(`line ${i + 1}: ${bad.join('; ')}`); return; }
        const audio = path.resolve(dir, c.audio);
        // A missing audio file is the corpus's fault: refused here, never an engine failure.
        let isFile = false;
        try { isFile = fs.statSync(audio).isFile(); } catch { isFile = false; }
        if (!isFile) { problems.push(`line ${i + 1}: audio file not found: ${audio}`); return; }
        clips.push({ ...c, audio });
    });
    if (problems.length) {
        console.error(`speech-bench: ${problems.length} incomplete corpus row(s) — nothing ran:\n${problems.join('\n')}`);
        process.exit(1);
    }
    const engines = String(flags['--engines'] || 'parakeet,whisper').split(',').map((s) => s.trim()).filter(Boolean);
    const out = flags['--out'];
    const ranAt = new Date().toISOString();
    const total = clips.length * engines.length;
    // Replace the report whole (a temp file renamed over it): a reader never sees half a file,
    // and a repeat run replaces it rather than adding to it.
    const writeReport = (records) => {
        if (!out) return;
        const report = { ran_at: ranAt, lane, clips: clips.length, complete: records.length === total, records_done: records.length, records_total: total, engines: summarize(records), records };
        const tmp = `${out}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(report, null, 2));
        fs.renameSync(tmp, out);
    };
    const records = await bench({ clips, engines, lane, onRecord: writeReport, ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
    const summary = summarize(records);
    writeReport(records);
    const completed = (g) => g.clips + g.silence.cases;
    for (const g of summary) {
        const parts = [];
        if (g.clips) parts.push(`clips=${g.clips} wer=${g.wer.toFixed(4)} meanLatencyMs=${g.meanLatencyMs} secPerAudioSec=${g.secondsPerAudioSecond}`);
        if (g.silence.cases) parts.push(`silence=${g.silence.cases} correctSilent=${g.silence.correctSilent} falseSpeech=${g.silence.falseSpeech}`);
        if (g.failed || g.skipped) parts.push(`failed=${g.failed} skipped=${g.skipped} (${g.reasons.join('; ')})`);
        if (!completed(g) && !parts.length) parts.push('no clips');
        console.log(`${g.engine}: ${parts.join(' ')}`);
    }
    process.exit(summary.some((g) => completed(g) > 0) ? 0 : 2);
})().catch((e) => { console.error(e); process.exit(1); });

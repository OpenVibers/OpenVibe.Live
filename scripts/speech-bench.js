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
 */
const fs = require('fs');
const path = require('path');
const { bench, summarize, clipProblems, timeoutProblem } = require('../server/ai/speech-bench');

function arg(name, fallback) {
    const i = process.argv.indexOf(name);
    return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

(async () => {
    const manifestPath = arg('--manifest');
    if (!manifestPath) { console.error('usage: node scripts/speech-bench.js --manifest clips.jsonl --engines parakeet,whisper [--timeout-ms N] [--out report.json]'); process.exit(1); }
    // A bad --timeout-ms is refused before anything runs, never replaced by the default
    // (abc) or turned into an instant timeout (-5).
    let timeoutMs;
    const at = process.argv.indexOf('--timeout-ms');
    if (at >= 0) {
        const raw = process.argv[at + 1];
        timeoutMs = /^\d+$/.test(String(raw)) ? Number(raw) : NaN;
        const bad = timeoutProblem(timeoutMs);
        if (bad) { console.error(`speech-bench: --timeout-ms ${raw === undefined ? '(missing)' : JSON.stringify(raw)}: ${bad} — nothing ran`); process.exit(1); }
    }
    const dir = path.dirname(path.resolve(manifestPath));
    const lines = fs.readFileSync(manifestPath, 'utf8').split(/\n/).filter((l) => l.trim());
    const clips = [];
    const problems = [];
    lines.forEach((line, i) => {
        let c = null;
        try { c = JSON.parse(line); } catch { problems.push(`line ${i + 1}: not valid JSON`); return; }
        const bad = clipProblems(c);
        if (bad.length) { problems.push(`line ${i + 1}: ${bad.join('; ')}`); return; }
        clips.push({ ...c, audio: path.resolve(dir, c.audio) });
    });
    if (problems.length) {
        console.error(`speech-bench: ${problems.length} incomplete corpus row(s) — nothing ran:\n${problems.join('\n')}`);
        process.exit(1);
    }
    const engines = String(arg('--engines', 'parakeet,whisper')).split(',').map((s) => s.trim()).filter(Boolean);
    const records = await bench({ clips, engines, ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
    const summary = summarize(records);
    const report = { ran_at: new Date().toISOString(), clips: clips.length, engines: summary, records };
    const out = arg('--out');
    if (out) fs.writeFileSync(out, JSON.stringify(report, null, 2));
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

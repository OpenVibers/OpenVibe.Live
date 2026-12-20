#!/usr/bin/env node
'use strict';
/**
 * Benchmark speech engines on representative clips (plan-media-brain, speech system step).
 *
 *   node scripts/speech-bench.js --manifest clips.jsonl --engines parakeet,whisper --out report.json
 *
 * clips.jsonl: one JSON object per line: {"audio": "a.wav", "ref": "reference transcript"
 * ("" is a silence case), "lang": "en", "audioSec": 12.5} — incomplete rows are rejected
 * before anything runs. `--timeout-ms` bounds each engine run. Engines: `parakeet` / `whisper` use Live's installed
 * binaries and models (same env names as server/ai/transcribe.js); any other id needs
 * SPEECH_BENCH_ENGINE_<ID>="bin --flag {audio} {lang}" (transcript on stdout) — that is how
 * the GPU-node candidates (Nemotron, Parakeet Unified, Voxtral, Canary-Qwen, Granite,
 * Qwen3-ASR) join the same report. Missing engines are reported as skipped with the reason;
 * the exit code is 2 only when no engine could run at all.
 */
const fs = require('fs');
const path = require('path');
const { bench, summarize, clipProblems } = require('../server/ai/speech-bench');

function arg(name, fallback) {
    const i = process.argv.indexOf(name);
    return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

(async () => {
    const manifestPath = arg('--manifest');
    if (!manifestPath) { console.error('usage: node scripts/speech-bench.js --manifest clips.jsonl --engines parakeet,whisper [--out report.json]'); process.exit(1); }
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
    const timeoutMs = Number(arg('--timeout-ms')) || undefined;
    const records = await bench({ clips, engines, ...(timeoutMs ? { timeoutMs } : {}) });
    const summary = summarize(records);
    const report = { ran_at: new Date().toISOString(), clips: clips.length, engines: summary, records };
    const out = arg('--out');
    if (out) fs.writeFileSync(out, JSON.stringify(report, null, 2));
    for (const g of summary) {
        if (g.wer == null) console.log(`${g.engine}: skipped/failed (${g.reasons.join('; ') || 'no successful clips'})`);
        else console.log(`${g.engine}: clips=${g.clips} wer=${g.wer.toFixed(4)} meanLatencyMs=${g.meanLatencyMs} secPerAudioSec=${g.secondsPerAudioSecond}`);
    }
    process.exit(summary.some((g) => g.clips > 0) ? 0 : 2);
})().catch((e) => { console.error(e); process.exit(1); });

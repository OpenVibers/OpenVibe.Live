#!/usr/bin/env node
/**
 * Runs every deterministic test in test/ — the files named *.test.js — each in its own process,
 * a few at a time, and fails if any of them fails (openvibe-shared/test-runner).
 *
 *   npm test                       # everything
 *   npm test -- powerchat whip     # only files whose name contains one of the words
 *   npm test -- --strict           # a skipped test fails the run too
 *   npm test -- --fast home-lite   # opt-in: skip DB setup for the tests known to need none
 *   npm test -- --full home-lite   # use the original preload, even with --fast
 *
 * Database-backed tests use a migrated PostgreSQL database per process (test/helpers/pg-preload.mjs: PGlite, or the
 * containers with LIVE_TEST_STORE=pg) and in-process servers only; none of them needs the network,
 * OpenVibe.Network, OpenVibe.Media, a camera or a running site. Tests that do need those live
 * elsewhere (test/browser/ needs a running server and Chrome — see `npm run test:browser`).
 * The three standalone Chrome fixtures do not need a database; --full keeps the original preload.
 * The opt-in no-DB lane only takes tests of helpers/no-db-tests.json that load its guard first. In a Shared release that supports result reuse,
 * it honors the existing OV_TEST_CACHE_DIR / OV_TEST_CACHE policy; this runner never enables result reuse itself.
 * A test that cannot run part of itself here (no ffmpeg, no local model, no git history) prints
 * `<label>: skipped (<why>)`: that file is listed with ○ and not counted as passed.
 */
'use strict';
const { pathToFileURL } = require('url');
// One migrated PostgreSQL database per test process (PGlite, or the containers with LIVE_TEST_STORE=pg): plan T4.
const preload = pathToFileURL(require('path').join(__dirname, 'helpers', 'pg-preload.mjs')).href;
const runner = require('openvibe-shared/test-runner');
const argv = process.argv.slice(2);
const opts = { dir: __dirname, timeoutMs: 120000, pad: 44, hide: /^\[DB\] /, nodeArgs: ['--import', preload] };
if (argv.includes('--full')) opts.env = { OV_LIVE_TEST_FORCE_DB: '1' };
const { useFast, planFast, runSplit } = require('./helpers/fast-tests');
const plan = useFast(argv) ? planFast(__dirname, argv) : null;
if (!plan?.fast.length) {
    runner.main(opts);
} else {
    runSplit(runner, opts, argv, plan).then((code) => { process.exitCode = code; },
        (err) => { console.error(err); process.exitCode = 1; });
}

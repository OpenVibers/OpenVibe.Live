/**
 * Hosted CI runs test/private-frames-stay.test.js on a real ffmpeg, as a required run, not a skip.
 *
 * The shared test workflow runs `npm test` and then the job's `extra` step. npm test's runner has no ffmpeg, so
 * private-frames-stay (a private recording's frames never reach an outside AI) skips there; `extra` installs ffmpeg
 * and runs it again with OV_REQUIRE_FFMPEG=1, where a missing ffmpeg is a failure. Before 12-24 it failed on every
 * PR with `spawnSync ffmpeg ENOENT`; this keeps the install before the required run and the test's required mode.
 *
 *   node test/ci-ffmpeg-private-frames.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const ci = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');

// The shared test job, as written (two-space YAML, one job per `  name:` line).
const job = ci.split(/\n(?= {2}[A-Za-z][\w-]*:\s*$)/m).find(block => /^ {2}test:\s*$/m.test(block));
assert.ok(job, 'ci.yml has a test job');
assert.match(job, /uses: OpenVibers\/OpenVibe\.Shared\/\.github\/workflows\/test\.yml@/, 'the test job is the shared one');

const extra = job.match(/^ {6}extra:\s*\|\s*\n((?: {8}.*\n?)+)/m);
assert.ok(extra, 'the test job has an extra step');
const lines = extra[1].split('\n').map(l => l.trim()).filter(Boolean);
const install = lines.findIndex(l => /\bapt-get install\b.*\bffmpeg\b/.test(l));
const run = lines.findIndex(l => /(^|\s)OV_REQUIRE_FFMPEG=1\s+node test\/private-frames-stay\.test\.js$/.test(l));
assert.ok(install >= 0, 'the extra step installs ffmpeg');
assert.ok(run >= 0, 'the extra step runs private-frames-stay.test.js with OV_REQUIRE_FFMPEG=1');
assert.ok(install < run, 'ffmpeg is installed before the required private-frames-stay run');

// The required mode is real: without ffmpeg the test fails under OV_REQUIRE_FFMPEG=1, and it cuts real video.
const test = fs.readFileSync(path.join(__dirname, 'private-frames-stay.test.js'), 'utf8');
assert.match(test, /OV_REQUIRE_FFMPEG === '1'[^\n]*process\.exit\(1\)/, 'private-frames-stay fails, not skips, when ffmpeg is required');
assert.match(test, /execFileSync\('ffmpeg'/, 'private-frames-stay still cuts its video with real ffmpeg');

console.log('ci-ffmpeg-private-frames: ok');

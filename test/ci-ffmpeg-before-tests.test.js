/**
 * Hosted CI has ffmpeg while npm test runs, not only afterwards.
 *
 * The shared test workflow runs `apt-packages` before `npm test` and `extra` after it. Some tests cut real
 * media with ffmpeg and do not skip without it (test/private-frames-stay.test.js: a private recording's frames
 * never reach an outside AI), so installing ffmpeg in `extra` left them red with `spawnSync ffmpeg ENOENT`.
 *
 *   node test/ci-ffmpeg-before-tests.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const ci = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');

// The `with:` block of the shared test job, as written (two-space YAML, one job per `  name:` line).
const job = ci.split(/\n(?= {2}[A-Za-z][\w-]*:\s*$)/m).find(block => /^ {2}test:\s*$/m.test(block));
assert.ok(job, 'ci.yml has a test job');
assert.match(job, /uses: OpenVibers\/OpenVibe\.Shared\/\.github\/workflows\/test\.yml@/, 'the test job is the shared one');

const apt = job.match(/^ {6}apt-packages:\s*(.*)$/m);
assert.ok(apt, 'the test job installs packages before npm test (apt-packages)');
const packages = apt[1].replace(/^['"]|['"]$/g, '').split(/\s+/).filter(Boolean);
assert.ok(packages.includes('ffmpeg'), `ffmpeg is installed before npm test (apt-packages: ${apt[1]})`);

// A test that npm test runs and that calls ffmpeg unconditionally is why: keep the reason in view.
const needsIt = fs.readFileSync(path.join(__dirname, 'private-frames-stay.test.js'), 'utf8');
assert.match(needsIt, /execFileSync\('ffmpeg'/, 'private-frames-stay.test.js still cuts its video with real ffmpeg');

console.log('ci-ffmpeg-before-tests: ok');

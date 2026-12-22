'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { useFast } = require('./helpers/fast-tests');

const source = path.join(__dirname, '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'live-test-lane-'));
const audit = path.join(root, 'preloads.log');
const dir = path.join(root, 'test');
const selected = 'home-lite.test.js';
const another = 'restream-issues.test.js';
const ordinary = 'db-fixture.test.js';
const put = (file, text) => {
    const to = path.join(root, file);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, text);
};
const copy = (file) => put(file, fs.readFileSync(path.join(source, file)));
const env = { NODE_OPTIONS: '', LIVE_TEST_STORE: '', OV_LIVE_TEST_NO_DB: '', OV_TEST_STRICT: '', OV_TEST_ALLOW_EMPTY: '',
    OV_TEST_CACHE: 'off', OV_TEST_CACHE_DIR: '', OV_CHAT_INTERNAL_URL: '' };

try {
    // Real Live entry and locked Shared runner. A hermetic observer stands in only
    // for the migrated DB in this temporary project; no service or container needed.
    const manifest = require('./helpers/no-db-tests.json');
    for (const file of ['package.json', 'test/run.js', 'test/helpers/fast-tests.js', 'test/helpers/no-db-tests.json',
        'test/helpers/no-db-guard.js', `test/${selected}`, `test/${another}`, ...manifest.tests[selected], ...manifest.tests[another]]) {
        if (manifest.paths[file] !== null) copy(file);
    }
    // The mechanism is what is tested, on this copy's own fingerprints. The checked-in ones may be older than the files: such a
    // test simply runs the ordinary way. Until 12-22 this test wanted them current, so every Shared pin (package.json) and
    // every change of style.css turned main red, and pull requests collided on the generated lines.
    const own = { ...manifest, paths: { ...manifest.paths } };
    for (const file of Object.keys(own.paths)) {
        if (own.paths[file] !== null && fs.existsSync(path.join(root, file))) own.paths[file] = createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex');
    }
    const { name, type, exports: exp, imports, main } = JSON.parse(fs.readFileSync(path.join(root, 'package.json')));
    own.packageScope = createHash('sha256').update(JSON.stringify([name, type, exp, imports, main])).digest('hex');
    put('test/helpers/no-db-tests.json', JSON.stringify(own));
    const { planFast } = require(path.join(root, 'test/helpers/fast-tests.js'));   // reads the list beside it
    fs.mkdirSync(path.join(root, 'node_modules'));
    fs.symlinkSync(path.dirname(require.resolve('openvibe-shared/test-runner')), path.join(root, 'node_modules', 'openvibe-shared'), 'junction');
    put('test/helpers/pg-preload.mjs', `
import { appendFileSync } from 'node:fs';
import { basename } from 'node:path';
appendFileSync(new URL('../../preloads.log', import.meta.url), basename(process.argv[1]) + '\\n');
globalThis.__ovLiveTestDb = { source: process.env.LIVE_TEST_STORE || 'pglite' };
`);
    put(`test/${ordinary}`, `
const assert = require('node:assert/strict');
assert.equal(globalThis.__ovLiveTestDb.source, process.env.LIVE_TEST_STORE || 'pglite');
if (process.env.FIXTURE_SKIP === '1') console.log('fixture: skipped (strict demonstration)');
`);

    function cli(args, { preloads, code = 0, summary, extraEnv } = {}) {
        fs.rmSync(audit, { force: true });
        const child = spawnSync(process.execPath, ['test/run.js', ...args], {
            cwd: root, env: { ...process.env, ...env, ...extraEnv }, encoding: 'utf8', timeout: 60_000,
        });
        assert.equal(child.status, code, [child.error, child.stdout, child.stderr].filter(Boolean).join(' '));
        const observed = fs.existsSync(audit) ? fs.readFileSync(audit, 'utf8').trim().split('\n').sort() : [];
        assert.deepEqual(observed, [...preloads].sort(), [child.error, child.stdout, child.stderr].filter(Boolean).join(' '));
        if (summary) {
            assert.match(child.stdout, summary);
            assert.equal((child.stdout.match(/test files passed/g) || []).length, 1, 'the split emits one report');
        }
    }

    const fast = ['--fast', '--strict'];
    assert.equal(useFast([...fast, 'home-lite'], { NODE_OPTIONS: '--trace-warnings' }, []), false);
    assert.equal(useFast([...fast, 'home-lite'], {}, ['--trace-warnings']), false);
    assert.equal(useFast([...fast, 'home-lite'], { LIVE_TEST_STORE: 'unrecognized' }, []), false);
    assert.deepEqual(planFast(dir, [...fast, 'lite', 'home', 'restream']).fast, [selected, another]);
    cli([...fast, 'home-lite', 'lite', 'db-fixture'], { preloads: [ordinary], summary: /2\/2 test files passed \(1 no-DB, 0 from the test cache\)/ });
    cli([...fast, 'home-lite', 'db-fixture'], { preloads: [ordinary], code: 1, extraEnv: { FIXTURE_SKIP: '1' }, summary: /1\/2 .*1 skipped.*strict/ });
    cli(['--fast', 'no-such-test'], { preloads: [], code: 1 });
    cli(['--fast', '--allow-empty', 'no-such-test'], { preloads: [] });
    cli(['home-lite'], { preloads: [selected] });
    cli(['--fast', '--full', 'home-lite'], { preloads: [selected] });
    cli(['--fast'], { preloads: [selected, another, ordinary], summary: /3\/3 test files passed/ });
    cli([...fast, 'home-lite'], { preloads: [selected], extraEnv: { LIVE_TEST_STORE: 'pg' } });

    const baseline = planFast(dir, [...fast, 'home-lite', 'restream']);
    fs.appendFileSync(path.join(dir, selected), '\n// edit to test source\n');
    assert.equal(baseline.unchanged(), false);
    cli([...fast, 'home-lite', 'restream'], { preloads: [selected], summary: /2\/2 test files passed \(1 no-DB/ });
    copy(`test/${selected}`);
    fs.appendFileSync(path.join(root, 'public/css/home-fx.css'), '\n/* dependency edit */\n');
    cli([...fast, 'home-lite', 'restream'], { preloads: [selected], summary: /2\/2 test files passed \(1 no-DB/ });
    copy('public/css/home-fx.css');
    const css = path.join(root, 'public/css/home-fx.css');
    fs.renameSync(css, css + '.real');
    fs.symlinkSync(css + '.real', css);
    assert.deepEqual(planFast(dir, [...fast, 'home-lite']).ordinary, [selected], 'even identical symlinked bytes fail closed');
    fs.rmSync(css);
    fs.renameSync(css + '.real', css);
    put('test/helpers/package.json', '{}');
    cli([...fast, 'home-lite'], { preloads: [selected] }); // an unreviewed resolution boundary

    for (const key of ['__ovLiveTestDb', '__ovLiveTestDbClose', '__ovLiveDdl']) {
        for (const access of [`globalThis.${key}`, `globalThis.${key} = {}`]) {
            const poisoned = spawnSync(process.execPath, ['-e',
                `require('./test/helpers/no-db-guard.js'); try { ${access}; } catch (e) { console.error(e.message); }`],
            { cwd: root, env: { ...process.env, ...env, OV_LIVE_TEST_NO_DB: '1' }, encoding: 'utf8' });
            assert.equal(poisoned.status, 1, poisoned.stdout + poisoned.stderr);
            assert.ok(poisoned.stderr.includes(`No-DB test touched ${key}`), poisoned.stderr);
        }
    }
} finally {
    fs.rmSync(root, { recursive: true, force: true });
}
console.log('test-fast-lane: stable inventory; strict and full/PG fallbacks; file, dependency and DB guards verified');

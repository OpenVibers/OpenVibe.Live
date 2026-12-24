'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { useFast } = require('./helpers/fast-tests');

const source = path.join(__dirname, '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'live-test-lane-'));
const audit = path.join(root, 'preloads.log');
const dir = path.join(root, 'test');
const selected = 'home-lite.test.js';
const another = 'restream-issues.test.js';
const ordinary = 'db-fixture.test.js';
// what the two tests read, for the copy they run in
const READS = ['public/css/home-fx.css', 'public/css/style.css', 'public/index.html', 'public/js/home-fx.js', 'server/streaming/restream-issues.js'];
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
    const named = require('./helpers/no-db-tests.json');
    for (const file of named) {
        const first = fs.readFileSync(path.join(__dirname, file), 'utf8').match(/\brequire\([^)]*\);?/);
        assert.equal(first && first[0], "require('./helpers/no-db-guard.js');", `${file} is on the no-DB list, so it loads the guard before anything else`);
    }
    for (const file of ['package.json', 'test/run.js', 'test/helpers/fast-tests.js', 'test/helpers/no-db-tests.json',
        'test/helpers/no-db-guard.js', `test/${selected}`, `test/${another}`, ...READS]) copy(file);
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

    // a change of what the test reads keeps it on the lane; a test that drops the guard leaves it
    fs.appendFileSync(path.join(root, 'public/css/home-fx.css'), '\n/* dependency edit */\n');
    cli([...fast, 'home-lite', 'restream'], { preloads: [], summary: /2\/2 test files passed \(2 no-DB/ });
    const guard = "require('./helpers/no-db-guard.js');", source1 = fs.readFileSync(path.join(dir, selected), 'utf8');
    assert.ok(source1.includes(guard));
    put(`test/${selected}`, source1.replace(guard, ''));
    assert.deepEqual(planFast(dir, [...fast, 'home-lite']).ordinary, [selected], 'without the guard it runs the ordinary way');
    put(`test/${selected}`, source1.replace(guard, `${guard}\nrequire('../server/db/database');`));
    cli([...fast, 'home-lite'], { preloads: [], code: 1 });   // it needs the database now: red, by name
    put(`test/${selected}`, source1);

    for (const key of ['__ovLiveTestDb', '__ovLiveTestDbClose', '__ovLiveDdl']) {
        for (const access of [`globalThis.${key}`, `globalThis.${key} = {}`]) {
            const poisoned = spawnSync(process.execPath, ['-e',
                `require('./test/helpers/no-db-guard.js'); try { ${access}; } catch (e) { console.error(e.message); }`],
            { cwd: root, env: { ...process.env, ...env, OV_LIVE_TEST_NO_DB: '1' }, encoding: 'utf8' });
            assert.equal(poisoned.status, 1, poisoned.stdout + poisoned.stderr);
            assert.ok(poisoned.stderr.includes(`No-DB test touched ${key}`), poisoned.stderr);
        }
    }
    for (const name of ['openvibe-sdk/db', '../../server/db/database', './db/database.js', 'pg', '@electric-sql/pglite']) {
        const loaded = spawnSync(process.execPath, ['-e', `require('./test/helpers/no-db-guard.js'); try { require('${name}'); } catch (e) { console.error(e.message); }`],
            { cwd: root, env: { ...process.env, ...env, OV_LIVE_TEST_NO_DB: '1' }, encoding: 'utf8' });
        assert.equal(loaded.status, 1, loaded.stdout + loaded.stderr);
        assert.ok(loaded.stderr.includes(`No-DB test loaded ${name}`), loaded.stderr);
    }
} finally {
    fs.rmSync(root, { recursive: true, force: true });
}
console.log('test-fast-lane: stable inventory; strict and full/PG fallbacks; only guarded tests take the lane; the guard refuses the database, by name');

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const filtersOf = (argv) => argv.filter((arg) => !arg.startsWith('-'));
const useFast = (argv, env = process.env, execArgv = process.execArgv) =>
    argv.includes('--fast') && !argv.includes('--full') && filtersOf(argv).length > 0
    && (!env.LIVE_TEST_STORE || env.LIVE_TEST_STORE === 'pglite') && !env.NODE_OPTIONS && execArgv.length === 0;

const GUARD = "require('./helpers/no-db-guard.js');";

// no-db-tests.json names the tests that were read and need no database. Until 2026-12-23 it also held a hash of every file they
// read, so any change of style.css or index.html put the test back on the ordinary lane, and any two pull requests with such a
// change collided on the hashes: 21 of the 36 conflicted ones that night collided on nothing else. What keeps the lane honest is
// the guard each of these tests loads first: a test that starts to need the database fails there, by name.
function planFast(dir, argv) {
    try {
        const named = new Set(JSON.parse(fs.readFileSync(path.join(__dirname, 'no-db-tests.json'), 'utf8')));
        const filters = filtersOf(argv);
        const selected = fs.readdirSync(dir).filter((name) => /\.test\.js$/.test(name)
            && filters.some((filter) => name.includes(filter))).sort();
        const guarded = (file) => {
            const first = fs.readFileSync(path.join(dir, file), 'utf8').match(/\brequire\([^)]*\);?/);
            return Boolean(first) && first[0] === GUARD;
        };
        const fast = selected.filter((file) => named.has(file) && guarded(file));
        return { fast, ordinary: selected.filter((file) => !fast.includes(file)) };
    } catch {
        return null; // a missing or broken list keeps the normal preload
    }
}

async function runSplit(runner, opts, argv, plan, log = console.log) {
    const reports = [];
    async function lane(files, options) {
        if (!files.length) return;
        const selected = new Set(files);
        const lines = [];
        const report = await runner.run({ ...opts, ...options, argv,
            match: { test: (name) => selected.has(name) }, log: (line) => lines.push(line) });
        for (const line of lines) if (line !== `\n${report.summary}`) log(line);
        if (report.results.length !== files.length || report.results.some(({ file }) => !selected.delete(file))) {
            throw new Error('Live test inventory changed; rerun without --fast');
        }
        reports.push(report);
    }
    await lane(plan.fast, { nodeArgs: [], env: { ...opts.env, OV_LIVE_TEST_NO_DB: '1',
        OV_CHAT_INTERNAL_URL: process.env.OV_CHAT_INTERNAL_URL ?? '' } });
    await lane(plan.ordinary, {});
    const sum = (field) => reports.reduce((count, report) => count + (report[field] || 0), 0);
    const skipped = sum('skipped');
    const cached = sum('cached');
    const skipNote = skipped ? `, ${skipped} skipped${reports.some((report) => report.strict) ? ' — strict: skips fail the run' : ''}` : '';
    log(`\n${sum('passed')}/${plan.fast.length + plan.ordinary.length} test files passed${skipNote} (${plan.fast.length} no-DB, ${cached} from the test cache)`);
    return reports.some((report) => report.exitCode !== 0) ? 1 : 0;
}

module.exports = { useFast, planFast, runSplit };

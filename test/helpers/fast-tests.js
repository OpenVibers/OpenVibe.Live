'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const filtersOf = (argv) => argv.filter((arg) => !arg.startsWith('-'));
const useFast = (argv, env = process.env, execArgv = process.execArgv) =>
    argv.includes('--fast') && !argv.includes('--full') && filtersOf(argv).length > 0
    && (!env.LIVE_TEST_STORE || env.LIVE_TEST_STORE === 'pglite') && !env.NODE_OPTIONS && execArgv.length === 0;

const hash = (value) => createHash('sha256').update(value).digest('hex');
const unreadable = Symbol('unreadable');
function fingerprint(root, relative, scope = false) {
    const parts = relative.split('/');
    if (parts.some((part) => !part || part === '.' || part === '..' || part.includes('\\'))) return unreadable;
    let current = root;
    try {
        for (const [i, part] of parts.entries()) {
            if (!fs.lstatSync(current).isDirectory()) return unreadable; // includes symlinked directories
            current = path.join(current, part);
            if (i === parts.length - 1 && !fs.lstatSync(current).isFile()) return unreadable;
        }
        const bytes = fs.readFileSync(current);
        if (!scope) return hash(bytes);
        const { name, type, exports, imports, main } = JSON.parse(bytes);
        return hash(JSON.stringify([name, type, exports, imports, main]));
    } catch (err) {
        return err.code === 'ENOENT' ? null : unreadable;
    }
}

// Checked-in receipts for this specific cohort, not a runtime discovery heuristic.
// Source bytes, code/data reads and absent resolution candidates must all match.
function planFast(dir, argv) {
    try {
        const manifest = require('./no-db-tests.json');
        const root = path.dirname(dir);
        const filters = filtersOf(argv);
        const selected = fs.readdirSync(dir).filter((name) => /\.test\.js$/.test(name)
            && filters.some((filter) => name.includes(filter))).sort();
        const verify = () => {
            const seen = new Map();
            const matches = (relative) => {
                if (!seen.has(relative)) seen.set(relative, fingerprint(root, relative));
                return Object.hasOwn(manifest.paths, relative) && seen.get(relative) === manifest.paths[relative];
            };
            const common = fingerprint(root, 'package.json', true) === manifest.packageScope && manifest.common.every(matches);
            return (file) => common && Object.hasOwn(manifest.tests, file) && matches(`test/${file}`)
                && manifest.tests[file].every(matches);
        };
        const verified = verify();
        const fast = selected.filter(verified);
        const ordinary = selected.filter((file) => !fast.includes(file));
        return { fast, ordinary, unchanged: () => fast.every(verify()) };
    } catch {
        return null; // any missing or invalid receipt keeps the normal preload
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
    if (!plan.unchanged()) throw new Error('Live no-DB test inputs changed during the run; rerun without --fast');
    const sum = (field) => reports.reduce((count, report) => count + (report[field] || 0), 0);
    const skipped = sum('skipped');
    const cached = sum('cached');
    const skipNote = skipped ? `, ${skipped} skipped${reports.some((report) => report.strict) ? ' — strict: skips fail the run' : ''}` : '';
    log(`\n${sum('passed')}/${plan.fast.length + plan.ordinary.length} test files passed${skipNote} (${plan.fast.length} no-DB, ${cached} from the test cache)`);
    return reports.some((report) => report.exitCode !== 0) ? 1 : 0;
}

module.exports = { useFast, planFast, runSplit };

'use strict';
// Portability guard: no test may LOAD or START something from one person's home folder (a library required from a
// developer's checkout, a browser started from it, a file read from it, an environment variable whose default is
// there). Such a test passes on that one machine and skips, or checks nothing, everywhere else (CI included). A home
// path that is only text (a fixture folder, a sample cwd, a page that must not show one) is fine. Source only: nothing
// found here is executed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { TextDecoder } = require('node:util');

// Keep the spelling split so this guard does not report its own examples.
const ROOTS = ['home', 'Users'];
const HOME = '[\'"`]/(?:' + ROOTS.join('|') + ')/'; // a string literal that starts in a home folder
// What loads or starts the path in its first argument: modules, files read, processes started.
const LOADERS = '(?:\\brequire(?:\\.resolve)?|\\bimport|\\breadFile(?:Sync)?|\\bcreateReadStream|\\breaddir(?:Sync)?|\\bexistsSync|\\bstat(?:Sync)?'
    + '|\\bspawn(?:Sync)?|\\bexecFile(?:Sync)?|\\bexecSync|(?<![.\\w])exec|\\bfork)\\s*\\(';
const ENV_DEFAULT = '\\bprocess\\.env(?:\\.\\w+|\\[[^\\]]+\\])\\s*(?:\\|\\||\\?\\?)\\s*';
// Before the path in a first argument: an environment variable it defaults, or path.join/resolve( it starts.
const FIRST = '\\s*(?:' + ENV_DEFAULT + ')?(?:path\\.(?:join|resolve)\\(\\s*)?';

/** Every line of a source that loads or starts something from a home folder, as [line, what], one entry a line. */
function homeLoads(source) {
    const found = new Map();
    const at = (index, what) => { const line = source.slice(0, index).split('\n').length; if (!found.has(line)) found.set(line, what); };
    const scan = (re, what) => { for (const m of source.matchAll(re)) at(m.index, what); };
    // The first argument is what is loaded or started (later ones are its data: a --cwd for the program is only text).
    scan(new RegExp(LOADERS + FIRST + HOME, 'g'), 'loaded or started');
    scan(new RegExp('\\bfrom\\s+' + HOME, 'g'), 'imported');
    scan(new RegExp('\\bexecutablePath\\s*:\\s*' + HOME, 'g'), 'started');
    scan(new RegExp(ENV_DEFAULT + HOME, 'g'), 'an environment default');
    // A name given a home path, later loaded or started by that name.
    for (const m of source.matchAll(new RegExp('\\b(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*' + HOME, 'g'))) {
        const name = m[1].replace(/\$/g, '\\$');
        const use = new RegExp('(?:' + LOADERS + FIRST + '|\\bexecutablePath\\s*:\\s*)' + name + '\\b');
        if (use.test(source.slice(m.index + m[0].length))) at(m.index, 'named, then loaded or started');
    }
    // A list of places tried in turn, one of them a home folder, each loaded by the loop's name (Live's
    // stream-pip-style-chrome.test.js found Playwright this way until 12-30).
    for (const m of source.matchAll(new RegExp('\\bfor\\s*\\(\\s*(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s+of\\s+\\[[^\\]]*' + HOME, 'g'))) {
        const name = m[1].replace(/\$/g, '\\$');
        const use = new RegExp(LOADERS + FIRST + name + '\\b');
        if (use.test(source.slice(m.index + m[0].length))) at(m.index, 'tried in a list, then loaded or started');
    }
    return [...found].sort((a, b) => a[0] - b[0]);
}

// The rule on examples, each one line: what must be caught, and the text that must not be.
const home = (root) => ['', root, 'dev', 'work', 'Other', 'node_modules', 'lib'].join('/');
const caught = [
    `let lib; try { lib = require('lib'); } catch { lib = require(process.env.LIB_MODULE || '${home('home')}'); }`,
    `const lib = require('${home('Users')}');`,
    `import lib from '${home('home')}';`,
    `const lib = await import('${home('home')}/index.js');`,
    `const page = fs.readFileSync('${home('home')}/page.html', 'utf8');`,
    `child_process.spawn('${home('home')}/chrome', ['--headless']);`,
    `const out = execFileSync("${home('home')}/bin/tool");`,
    `const browser = await chromium.launch({ executablePath: '${home('Users')}/Chrome' });`,
    `const CHROME = process.env.CHROME_BIN || '${home('home')}/chrome';`,
    `const CHROME = process.env['CHROME_BIN'] ?? \`${home('home')}/chrome\`;`,
    `const LIB = '${home('home')}'; const lib = require(LIB);`,
    `const page = fs.readFileSync(path.join('${home('home')}', 'page.html'), 'utf8');`,
    `for (const where of [process.env.LIB_PATH, 'lib', '${home('home')}']) { try { return require(where); } catch { /* next */ } }`,
];
const textOnly = [
    `post('/api/v1/conductor', { folder: '${home('home')}', machine: NODE });`,
    `assert.strictEqual(env.HOME, '${home('home')}');`,
    `assert.ok(!r.text.includes('/${ROOTS[0]}/'), 'no local filesystem path on the page');`,
    `const OLD = '${home('home')}'; assert.strictEqual(moved(OLD), NEW);`,
    `const ls = await next.exec(['sh', '-c', 'ls -A /workspace ${home('home')} /tmp']);`,
    `const lib = require('./helpers/boot'); const cwd = '${home('home')}';`,
    `const cwd = '${home('home')}'; execFileSync(process.execPath, [file, '--cwd', cwd], { cwd: tmp });`,
    `execFileSync(process.execPath, [file, '--cwd', '${home('home')}']);`,
    `/^(.*)$/.exec('${home('home')}');`,
    `for (const shown of ['${home('home')}', '/tmp']) assert.ok(!page.includes(shown), 'no local path on the page');`,
];
for (const line of caught) assert.equal(homeLoads(line).length, 1, 'caught: ' + line);
for (const line of textOnly) assert.deepEqual(homeLoads(line), [], 'only text: ' + line);
assert.deepEqual(homeLoads(`const x = 1;\nconst lib = require(\n    '${home('home')}',\n);`).map(([n]) => n), [2], 'a call over lines is found on its first line');

const root = __dirname;
const violations = [];
let scanned = 0;
let nonText = 0;
let symlinks = 0;
const decoder = new TextDecoder('utf-8', { fatal: true });
function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) { symlinks++; continue; } // never follow a path outside the test tree
        if (entry.isDirectory()) { walk(full); continue; }
        if (!entry.isFile() || !/\.(?:c|m)?js$/.test(entry.name)) continue;
        const bytes = fs.readFileSync(full);
        let source;
        try {
            if (bytes.includes(0)) { nonText++; continue; }
            source = decoder.decode(bytes);
        } catch { nonText++; continue; }
        scanned++;
        for (const [line, what] of homeLoads(source)) violations.push('test/' + path.relative(root, full).split(path.sep).join('/') + ':' + line + ' ' + what);
    }
}
walk(root);
console.log('home-path guard: ' + scanned + ' scripts, ' + nonText + ' non-text, ' + symlinks + ' symlinks; ' + violations.length + ' loads from a home folder');
assert.ok(!violations.length, 'a test loads or starts something from a home folder (use a package, CHROME_BIN or openvibe-shared/browser-harness):\n' + violations.join('\n'));

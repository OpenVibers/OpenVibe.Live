'use strict';
/**
 * 12-13 (stream-health over the day's go-lives): two go-lives on Android 10 / Chrome 138 over mobile data reported ok
 * after 12.2 s and 12.0 s, against 0.4 s on an iPhone, and nothing said which step took the time. The go-live marks each
 * step (perm, create, tabs, capture) in ms since Go live; the ok report carries them; the server logs them as
 * "steps=create:…,tabs:…,capture:…", only short names and numbers.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const broadcast = read('public/js/broadcast.js');
const workspace = read('public/js/broadcast-workspace.js');
const routes = read('server/streaming/routes.js');

const fn = (src, name) => {
    const start = src.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `${name} is there`);
    let depth = 0;
    let i = src.indexOf('{', start);
    for (; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) break;
    }
    return src.slice(start, i + 1);
};

// The browser side: marks since Go live, carried by the report.
{
    let now = 1000;
    const window = { _goLiveStartedAt: 1000 };
    const env = { window, performance: { now: () => now }, document: { visibilityState: 'visible' }, navigator: {} };
    const make = new Function(...Object.keys(env), `${fn(broadcast, '_goLiveMark')}\n${fn(broadcast, '_goLiveDiag')}\nreturn { _goLiveMark, _goLiveDiag };`);
    const { _goLiveMark, _goLiveDiag } = make(...Object.values(env));
    now = 1040; _goLiveMark('perm');
    now = 1900; _goLiveMark('create');
    now = 1950; _goLiveMark('tabs');
    now = 12800; _goLiveMark('capture');
    now = 12810;
    const out = _goLiveDiag(null);
    assert.deepStrictEqual(out.steps, { perm: 40, create: 900, tabs: 950, capture: 11800 });
    assert.strictEqual(out.ms_since_go_live, 11810);
    // Before a go-live started nothing is marked.
    const idle = make(...Object.values({ ...env, window: {} }));
    idle._goLiveMark('create');
    assert.strictEqual(idle._goLiveDiag(null).steps, undefined);
}

// Each step is marked where it ends, and a new go-live starts with no marks.
assert.ok(/await requestMediaPermissions\(\);\s*_goLiveMark\('perm'\);/.test(broadcast), 'permission');
assert.ok(/const data = await api\('\/streams', \{[\s\S]{0,700}?\}\);\s*_goLiveMark\('create'\);/.test(broadcast), 'the stream on the server');
assert.ok(/await buildBroadcastTabs\(streamData\.id\);\s*_goLiveMark\('tabs'\);/.test(broadcast), 'the tabs');
assert.ok(/await startMediaCapture\(streamData\.id, \{ cameraId: createCamera, audioId: createAudio \}\);\s*\}\s*\/\/[^\n]*\n\s*syncBroadcastLiveButtonVisibility\(\);\s*_goLiveMark\('capture'\);/.test(broadcast), 'the camera and microphone');
assert.ok(/window\._goLiveStartedAt = performance\.now\(\);\s*window\._goLiveMarks = \{\};/.test(workspace), 'marks start empty on every Go live');

// The server side: the line names each step, and nothing else gets in.
{
    const goLiveStepsText = new Function(`${fn(routes, 'goLiveStepsText')}\nreturn goLiveStepsText;`)();
    assert.strictEqual(goLiveStepsText({ perm: 40, create: 900, tabs: 950, capture: 11800 }), 'steps=perm:40,create:900,tabs:950,capture:11800');
    assert.strictEqual(goLiveStepsText(null), '');
    assert.strictEqual(goLiveStepsText([1, 2]), '');
    assert.strictEqual(goLiveStepsText({ 'bad key': 1, 'x=1 ua=evil': 2, create: 'nope', tabs: null }), '', 'odd names and values are dropped');
    assert.strictEqual(goLiveStepsText({ create: -5, capture: 9e9 }), 'steps=create:0,capture:600000', 'clamped');
    const many = Object.fromEntries('abcdefghijk'.split('').map((c, i) => [`step${c}`, i]));
    assert.strictEqual(goLiveStepsText(many).split(',').length, 8, 'at most eight');
    assert.ok(routes.includes('goLiveStepsText(b.steps),'), 'the diag line carries them');
}

console.log('go-live steps: marked in the studio, carried by the ok report, logged by the server');

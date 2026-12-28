'use strict';
// The owner's dry-run Preview line describes what the director's private context held
// (server/ai/context/index.js viewerPlanTail → sources), never "undefined" for a count
// the private context no longer carries (raw chat lines and known people stay local).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const box = { style: {}, innerHTML: '' };
let answer = null;
const sandbox = {
    console,
    // A browser document and window take listeners: the script listens for the budget field's input and account changes.
    document: { getElementById: (id) => (id === 'aiv-preview' ? box : null), querySelectorAll: () => [], addEventListener: () => {} },
    addEventListener: () => {},
    esc: (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`),
    api: async (url) => { assert.equal(url, '/ai-viewers/preview'); return answer; },
};
sandbox.window = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/js/ai-viewers.js'), 'utf8'), sandbox, { filename: 'ai-viewers.js' });

const contextLine = () => /Context: ([^<]*)<\/div>/.exec(box.innerHTML)?.[1] || '';
const preview = async (sources) => {
    answer = { plan: { skip: true, lines: [], notes: '' }, cost: 0, usage: null,
        context: { stable_chars: 400, volatile_chars: 800, sources }, stable_preview: '', volatile_preview: '' };
    await sandbox.previewAiViewers(null);
    return contextLine();
};

(async () => {
    // The exact keys viewerPlanTail returns.
    let line = await preview({ heardAgeMs: 12000, chatStyle: true, rundown: 2, botHistories: 1 });
    assert.doesNotMatch(box.innerHTML, /undefined|NaN/);
    assert.match(line, /heard 12s ago · chat style sampled · 2 Rundown takes · 1 bot history/);

    line = await preview({ heardAgeMs: null, chatStyle: false, rundown: 1, botHistories: 0 });
    assert.doesNotMatch(box.innerHTML, /undefined|NaN/);
    assert.match(line, /heard nothing · no chat style yet · 1 Rundown take · 0 bot histories/);

    line = await preview({});
    assert.doesNotMatch(box.innerHTML, /undefined|NaN/);
    assert.match(line, /heard nothing · no chat style yet · 0 Rundown takes · 0 bot histories/);
    console.log('ai viewers Preview: context line from the private context counts, no undefined');
})().catch((e) => { console.error(e.stack || e); process.exitCode = 1; });

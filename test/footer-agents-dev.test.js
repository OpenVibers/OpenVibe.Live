'use strict';
// Plan seo-agents-1216 §2: a small visible "For AI agents & developers" section in Live's shared footer on every page,
// pointing at the same public discovery files and docs that agents read (agent card, MCP card, llms.txt, OpenAPI, API
// docs, network front door). The shared footer renders it in the full footer and inside the compact footer's expansion.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const footer = require('openvibe-shared/footer');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'footer-live.js'), 'utf8');
let captured = null;
const window = {
    OpenVibeFooter: { init(cfg) { captured = cfg; }, setVariant() {} },
    addEventListener() {},
};
const ctx = vm.createContext({
    window,
    OpenVibeFooter: window.OpenVibeFooter,
    location: { pathname: '/', origin: 'https://openvibe.live' },
    history: { pushState() {} },
    document: { readyState: 'complete', addEventListener() {} },
    setTimeout,
});
vm.runInContext(src, ctx);
assert.ok(captured && Array.isArray(captured.links), 'footer-live initialized the shared footer');
const group = captured.links.find((g) => g.heading === 'For AI agents & developers');
assert.ok(group, 'the footer declares the For AI agents & developers section');
const byName = Object.fromEntries(group.items.map((it) => [it.name, it.url]));
assert.strictEqual(byName['Agent card'], '/.well-known/agent.json');
assert.strictEqual(byName['MCP servers'], '/.well-known/mcp.json');
assert.strictEqual(byName['llms.txt'], '/llms.txt');
assert.strictEqual(byName['OpenAPI document'], '/openapi.json');
assert.strictEqual(byName['API & CLI docs'], '/documentation');
assert.strictEqual(byName['OpenVibe for agents'], 'https://openvibe.network/agents');
assert.ok(!/free|\$\s?0/i.test(group.heading + ' ' + group.items.map((it) => it.name).join(' ')), 'the owner copy rule holds');

const full = footer.buildHTML({ ...captured, variant: 'full' });
assert.ok(full.includes('<h2>For AI agents &amp; developers</h2>'), 'the full footer shows the section heading');
for (const url of Object.values(byName)) assert.ok(full.includes(`href="${url.replace(/&/g, '&amp;')}"`), `the full footer links ${url}`);
const compact = footer.buildHTML({ ...captured, variant: 'compact' });
assert.ok(compact.includes('For AI agents &amp; developers'), 'the compact footer keeps the section in its full expansion');
assert.ok(full.includes('rel="noopener"'), 'external links stay safe');
assert.ok(src.includes("heading: 'For AI agents & developers'"), 'the section is a visible named footer column');
console.log('footer agents/dev: visible agent & developer section on every page');

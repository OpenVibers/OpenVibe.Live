'use strict';
// The /glossary cards (recheck of #1565): on a phone each card looked tappable but only its 22 px title text was a
// link, every term (all of them Live pages) opened a new tab, and a failed load was a dead end with no way to retry.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'features', 'glossary.css'), 'utf8');
const client = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-glossary.js'), 'utf8');

// The whole card is the term's link: the title link stretches over the card, so the target is the card (70 px+).
assert.match(css, /\.glossary-term\s*\{[^}]*position:\s*relative/, 'the card is the positioning box for its link');
assert.match(css, /\.glossary-term dt a::after\s*\{[^}]*content:\s*''[^}]*position:\s*absolute[^}]*inset:\s*0/, 'the title link covers the whole card');
assert.match(css, /\.glossary-retry\s*\{[^}]*min-height:\s*44px/, 'Try again is a 44 px target');

const makeNode = (tag) => ({
    tagName: tag, className: '', textContent: '', dataset: {}, children: [], onclick: null,
    appendChild(child) { this.children.push(child); return child; },
    replaceChildren(...nodes) { this.children = nodes; },
});
const all = (node) => [node, ...node.children.flatMap(all)];
const host = makeNode('div'); host.id = 'glossary-list';
const document = { getElementById: (id) => (id === 'glossary-list' ? host : null), createElement: makeNode };
const window = {};
let fetches = 0;
let reply = async () => { throw new Error('offline'); };
vm.runInNewContext(client, { window, document, fetch: () => { fetches++; return reply(); }, Promise, Array, String, Error });

(async () => {
    // A failed load offers Try again, which loads again in place (no page reload).
    await window.loadGlossaryPage();
    const retry = all(host).find((n) => n.tagName === 'button');
    assert.ok(retry, 'a failed load shows a button');
    assert.strictEqual(retry.textContent, 'Try again');
    assert.strictEqual(retry.type, 'button');
    assert.strictEqual(typeof retry.onclick, 'function', 'Try again does something');
    reply = async () => ({ ok: true, json: async () => ({ terms: [{ label: 'WHIP ingest', url: 'https://openvibe.live/docs/whip', summary: 'Publish with WHIP.' }] }) });
    await retry.onclick();
    assert.strictEqual(fetches, 2, 'Try again fetches the glossary again');
    const link = all(host).find((n) => n.tagName === 'a');
    assert.ok(link && link.textContent === 'WHIP ingest', 'the terms replace the failure message');
    assert.ok(!all(host).some((n) => n.tagName === 'button'), 'the button is gone once the terms are shown');

    // Every term is a Live page: it opens in this tab, so Back returns to the glossary.
    assert.notStrictEqual(link.target, '_blank', 'a Live page does not open a new tab');
    console.log('glossary-cards: ok');
})().catch((err) => { console.error(err); process.exit(1); });

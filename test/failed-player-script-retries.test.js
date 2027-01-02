'use strict';
// Exercise only the player's real script-element helper, with inert element events.
// The fixture never loads or executes any script asset, connects to a player, or makes a request.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../public/js/stream-player.js'), 'utf8');
const start = source.indexOf('function loadExternalScriptOnce(src, ready) {');
const end = source.indexOf('\n}\n', start) + 3;
assert.ok(start >= 0 && end > start, 'the real player script helper is present');
const local = '/js/fixture.js';

function fixture() {
    const tags = [], appended = [];
    class Script extends EventTarget {
        constructor() { super(); this.dataset = {}; }
        remove() { const at = tags.indexOf(this); if (at >= 0) tags.splice(at, 1); }
        finish(type) { this['on' + type]?.(); this.dispatchEvent(new Event(type)); }
    }
    const document = {
        createElement(name) { assert.equal(name, 'script'); return new Script(); },
        querySelector(selector) { return tags.find(tag => selector === `script[data-external-src="${tag.dataset.externalSrc}"]`) || null; },
        head: { appendChild(tag) { tags.push(tag); appended.push(tag); } },
    };
    const load = vm.runInNewContext(`const externalScriptPromises = new Map();\n${source.slice(start, end)}\nloadExternalScriptOnce`, { document });
    function existing(loaded = false) {
        const tag = new Script();
        tag.dataset.externalSrc = encodeURIComponent(local);
        if (loaded) tag.dataset.loaded = 'true';
        tags.push(tag);
        return tag;
    }
    return { tags, appended, load, existing };
}

for (const preexisting of [false, true]) {
    test(`${preexisting ? 'existing' : 'new'} failed script is removed and a later request reuses only the successful script`, async () => {
        const f = fixture();
        const old = preexisting ? f.existing() : null;
        const first = f.load(local), tag = old || f.appended[0];
        assert.strictEqual(f.load(local), first, 'concurrent requests share the pending attempt');
        assert.equal(f.appended.length, preexisting ? 0 : 1);
        const rejected = assert.rejects(first, /Failed to load/);
        tag.finish('error');
        await rejected;
        assert.equal(f.tags.length, 0, 'the failed tag does not stay behind');
        const retry = f.load(local), fresh = f.appended.at(-1);
        assert.notStrictEqual(retry, first, 'retry is a fresh promise');
        assert.notStrictEqual(fresh, tag, 'retry creates a new tag');
        assert.equal(f.tags.length, 1);
        assert.strictEqual(f.load(local), retry, 'another concurrent retry uses that attempt');
        fresh.finish('load');
        await retry;
        assert.equal(fresh.dataset.loaded, 'true');
        assert.strictEqual(f.load(local), retry, 'a successful load is already available');
        assert.equal(f.tags.length, 1, 'no additional tag after success');
    });
}

test('an already-loaded element is reused; an absent URL creates nothing', async () => {
    const f = fixture(), tag = f.existing(true);
    await f.load(local);
    assert.deepEqual(f.tags, [tag]);
    assert.equal(f.appended.length, 0);
    await assert.rejects(f.load(''), /Missing script URL/);
    assert.deepEqual(f.tags, [tag]);
});

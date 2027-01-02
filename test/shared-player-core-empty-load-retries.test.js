'use strict';
// Exercise only the page asset cache: a synthetic script tag never loads a URL or starts a player.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (name) => fs.readFileSync(path.join(__dirname, '../public/js', name), 'utf8');
const code = read('stream-player.js').match(/function loadExternalScriptOnce\([\s\S]*?\n\}/)[0];
function fixture() {
    const tags = [], appended = [], cache = new Map();
    const document = {
        querySelector: (selector) => tags.find(t => selector === 'script[data-external-src="' + t.dataset.externalSrc + '"]') || null,
        createElement: () => {
            const script = { dataset: {}, remove() { tags.splice(tags.indexOf(this), 1); } };
            return script;
        },
        head: { appendChild(s) { tags.push(s); appended.push(s); } },
    };
    const load = new Function('document', 'externalScriptPromises', code + '\nreturn loadExternalScriptOnce;')(document, cache);
    return { tags, appended, cache, load, document };
}
(async () => {
    const f = fixture(), src = '/shared/ov-player-core.js';
    let ready = false;
    const first = f.load(src, () => ready);
    assert.equal(f.load(src, () => ready), first, 'concurrent callers share the pending load');
    f.tags[0].onload();
    await assert.rejects(first, 'a completed download without its expected export is not success');
    assert.equal(f.cache.size, 0);
    assert.equal(f.tags.length, 0);
    const second = f.load(src, () => ready);
    assert.equal(f.appended.length, 2, 'same URL can be attempted again');
    ready = true;
    f.tags[0].onload();
    await second;
    assert.equal(f.load(src, () => ready), second, 'a valid load still stays cached');
    assert.equal(f.appended.length, 2);

    const ordinary = fixture(), other = ordinary.load('/fixture.js');
    ordinary.tags[0].onload();
    await other;
    assert.equal(ordinary.load('/fixture.js'), other, 'existing callers without a validator still work');
    const existing = fixture();
    const empty = existing.document.createElement('script');
    empty.dataset.externalSrc = encodeURIComponent(src);
    empty.dataset.loaded = 'true';
    existing.document.head.appendChild(empty);
    await assert.rejects(existing.load(src, () => false), 'an already completed empty asset is also forgotten');
    assert.equal(existing.tags.length, 0);
    assert.equal(existing.cache.size, 0);

    const separate = fixture();
    const a = separate.load('/other-fixture.js');
    separate.tags[0].onload();
    await a;
    const b = separate.load(src, () => false);
    separate.tags[1].onload();
    await assert.rejects(b);
    assert.equal(separate.tags.length, 1, 'only the incomplete script is forgotten');
    assert.equal(separate.load('/other-fixture.js'), a);
    // A download that errors forgets its dead tag too: a retry of the same URL appends a fresh tag and gets an answer,
    // instead of listening on a script that already failed (a JSMpeg viewer would never reach its CDN fallback).
    const failed = fixture(), local = '/js/jsmpeg.min.js';
    const broken = failed.load(local);
    failed.tags[0].onerror();
    await assert.rejects(broken, /Failed to load/);
    assert.equal(failed.tags.length, 0, 'the errored tag is removed');
    assert.equal(failed.cache.size, 0);
    const again = failed.load(local);
    assert.notEqual(again, broken);
    assert.equal(failed.appended.length, 2, 'the retry fetches the same URL again');
    const retryAnswer = Promise.race([again.then(() => 'loaded', () => 'failed'), new Promise(ok => setImmediate(() => ok('hung')))]);
    failed.tags[0].onerror();
    assert.equal(await retryAnswer, 'failed', 'a retry that fails again answers, so the fallback runs');

    assert.match(read('stream-player-shared.js'), /loadExternalScriptOnce\(core, \(\) => !!window\.OVPlayer\)/, 'the shared row uses the validated load');
    console.log('empty core asset can retry at the same URL; valid and ordinary loads stay cached');
})().catch(e => { console.error(e); process.exitCode = 1; });

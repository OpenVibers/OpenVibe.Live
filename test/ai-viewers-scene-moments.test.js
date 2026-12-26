'use strict';
// AI viewers V2 scene-change vision moments (plan-ai-viewers-1219 §1): the first readable live stream memory is a
// baseline; only visual content changes emit one vision/scene_change event. The visual key compares FULL normalized
// valid content before display limits (description past 300 chars, tag membership past the 6-tag display cap),
// ignores row ids/offsets, heard suffixes, description whitespace/case and tag order/duplicates; a description edit,
// tag membership add/remove or suffix change emits once. Malformed rows/tags/descriptions are rejected without
// changing state; only explicit fresh live provenance counts (recording/backfill/cached/stale rows are ignored).
// Polls are per-stream sequenced: older late results are discarded, forget/clear/opt-out invalidate pending polls and
// clear state, and re-enabling starts from a fresh baseline. Description/tags stay bounded, capture time drives event timing, offline/failing/malformed inputs knock nothing over, and state stays bounded/LRU.
//   node test/ai-viewers-scene-moments.test.js
const assert = require('assert');
const S = require('../server/ai/viewers/scene-moments');

let failures = 0;
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const iso = (ms = NOW) => new Date(ms).toISOString();
const live = (row = {}, captured = NOW) => ({ source: 'live', captured_at: iso(captured), ...row });

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}
async function settle() {
    for (let i = 0; i < 6; i++) await Promise.resolve();
}
function deferredSource(options = {}) {
    const reads = [];
    const source = S.createSceneMomentSource({
        readLatest: () => {
            const d = deferred();
            reads.push(d);
            return d.promise;
        },
        now: () => NOW,
        ...options,
    });
    return { source, reads };
}

test('first poll records a baseline and returns null; the same row stays quiet', async () => {
    const row = live({ id: 11, description: 'A quiet forest clearing', tags: '["night","forest"]', offset_seconds: 30 });
    let reads = 0;
    const source = S.createSceneMomentSource({
        readLatest: async (streamId, readOpts) => {
            reads++;
            assert.strictEqual(streamId, 7);
            assert.ok(readOpts && readOpts.maxAgeMs > 0 && Number.isFinite(readOpts.nowMs));
            return row;
        },
        now: () => NOW,
    });
    assert.strictEqual(await source.poll({ id: 7, is_live: 1 }), null, 'first poll is only a baseline');
    assert.deepStrictEqual(source.snapshot(7), { id: '11', description: 'A quiet forest clearing', tags: ['forest', 'night'] });
    assert.strictEqual(source.size(), 1);
    assert.strictEqual(await source.poll({ id: 7, is_live: 1 }), null, 'unchanged same row is quiet');
    assert.strictEqual(await source.poll({ id: 7, is_live: 1 }), null);
    assert.strictEqual(reads, 3);
    assert.deepStrictEqual(source.snapshot(7), { id: '11', description: 'A quiet forest clearing', tags: ['forest', 'night'] });
});

test('description change emits one event with canonical tags, visualChange and at; repeated rows stay quiet', async () => {
    let row = live({ id: 1, description: 'Menu screen', tags: '[]' });
    const source = S.createSceneMomentSource({ readLatest: async () => row, now: () => NOW });
    assert.strictEqual(await source.poll({ id: 4, is_live: 1 }), null);
    row = live({
        id: 2,
        description: 'A boss enters the arena, health bar full',
        tags: '["phase 2","boss fight"]',
        created_at: '2026-12-19 21:15:30',
    });
    const event = await source.poll({ id: 4, is_live: 1 });
    assert.deepStrictEqual(event, {
        source: 'vision',
        kind: 'scene_change',
        text: 'A boss enters the arena, health bar full',
        tags: ['boss fight', 'phase 2'],
        visualChange: true,
        at: NOW,
        streamId: 4,
    });
    assert.strictEqual(await source.poll({ id: 4, is_live: 1 }), null, 'the same new row does not repeat');
    row = live({ id: 3, description: 'A boss enters the arena, health bar full', tags: '["boss fight","phase 2"]', offset_seconds: 45 });
    assert.strictEqual(await source.poll({ id: 4, is_live: 1 }), null, 'a newer row with the same visual content stays quiet');
    assert.strictEqual(await source.poll({ id: 4, is_live: 1 }), null);
    assert.deepStrictEqual(source.snapshot(4).tags, ['boss fight', 'phase 2']);
});

test('baseline and repeated new memory row ids with identical visual content stay quiet', async () => {
    const rows = [
        live({ id: 1, description: 'Opening shot', tags: null, offset_seconds: 0 }, NOW - 1000),
        live({ id: 2, description: 'Opening shot', tags: null, offset_seconds: 10 }, NOW - 2000),
        live({ id: 3, description: 'Opening shot', tags: null, offset_seconds: 20 }, NOW - 3000),
        live({ id: 4, description: '  opening    shot  ', tags: '[]', offset_seconds: 30 }, NOW - 4000),
    ];
    let index = 0;
    const source = S.createSceneMomentSource({ readLatest: async () => rows[Math.min(index++, rows.length - 1)], now: () => NOW });
    for (let i = 0; i < rows.length; i++) {
        assert.strictEqual(await source.poll({ id: 5, is_live: true }), null, `row ${i} is quiet`);
    }
    assert.strictEqual(await source.poll({ id: 5, is_live: true }), null, 'offsets/heard/ids never count as visual changes');
});

test('a tags-only membership change emits once; tag reordering and duplicate tags stay quiet', async () => {
    const at = 123456;
    let row = live({ id: 10, description: 'Player stands near a door', tags: '["door"]' }, at);
    const source = S.createSceneMomentSource({ readLatest: async () => row, now: () => at });
    assert.strictEqual(await source.poll({ id: 3, is_live: 1 }), null);
    row = live({ id: 10, description: 'Player stands near a door', tags: '["door"]' }, at);
    assert.strictEqual(await source.poll({ id: 3, is_live: 1 }), null, 'same tags stay quiet');
    row = live({ id: 11, description: 'Player stands near a door', tags: '["door","door"," door "]' }, at);
    assert.strictEqual(await source.poll({ id: 3, is_live: 1 }), null, 'duplicate tags are not a scene change');
    row = live({ id: 12, description: 'Player stands near a door', tags: '["locked","door"]' }, at);
    const event = await source.poll({ id: 3, is_live: 1 });
    assert.deepStrictEqual(event, {
        source: 'vision',
        kind: 'scene_change',
        text: 'Player stands near a door',
        tags: ['door', 'locked'],
        visualChange: true,
        at,
        streamId: 3,
    });
    assert.strictEqual(await source.poll({ id: 3, is_live: 1 }), null, 'unchanged after the tags update is quiet');
    row = live({ id: 12, description: 'Player stands near a door', tags: '["locked","door"]' }, at);
    assert.strictEqual(await source.poll({ id: 3, is_live: 1 }), null, 'tag reordering is quiet');
    row = live({ id: 13, description: 'Player stands near a door', tags: '["locked","door","locked"]' }, at);
    assert.strictEqual(await source.poll({ id: 3, is_live: 1 }), null, 'reordered duplicates are quiet');
    row = live({ id: 14, description: 'Player stands near a door', tags: '["locked"]' }, at);
    const removed = await source.poll({ id: 3, is_live: 1 });
    assert.deepStrictEqual(removed.tags, ['locked'], 'removing a tag emits once with the remaining tags');
    assert.strictEqual(removed.text, 'Player stands near a door');
    assert.strictEqual(await source.poll({ id: 3, is_live: 1 }), null);
    row = live({ id: 15, description: 'Player stands near a door', tags: '[]' }, at);
    const removedLast = await source.poll({ id: 3, is_live: 1 });
    assert.deepStrictEqual(removedLast.tags, [], 'removing the last tag still emits while the description exists');
    assert.strictEqual(await source.poll({ id: 3, is_live: 1 }), null);
});

test('an actual description edit emits once; blank text and no tags is quiet', async () => {
    let row = live({ id: 1, description: 'Opening shot', tags: null }, 50);
    const source = S.createSceneMomentSource({ readLatest: async () => row, now: () => 50 });
    assert.strictEqual(await source.poll({ id: 5, is_live: true }), null);
    row = live({ id: 2, description: 'Opening shot', tags: null }, 50);
    assert.strictEqual(await source.poll({ id: 5, is_live: true }), null, 'a new id alone is quiet');
    row = live({ id: 3, description: 'Opening shot, camera pans', tags: null }, 50);
    const event = await source.poll({ id: 5, is_live: true });
    assert.strictEqual(event.text, 'Opening shot, camera pans');
    assert.strictEqual(event.visualChange, true);
    row = live({ id: 4, description: 'Opening shot, camera pans', tags: null }, 50);
    assert.strictEqual(await source.poll({ id: 5, is_live: true }), null, 'repeated rows with the new visual stay quiet');
    row = live({ id: 5, description: '   ', tags: '[]' }, 50);
    assert.strictEqual(await source.poll({ id: 5, is_live: true }), null, 'nothing to say and no tags is quiet');
    assert.deepStrictEqual(source.snapshot(5), { id: '5', description: '', tags: [] }, 'state still follows the latest memory');
    row = live({ id: 6, description: 'Back to gameplay', tags: '[]' }, 50);
    assert.strictEqual((await source.poll({ id: 5, is_live: true })).text, 'Back to gameplay');
    // Missing/null description is valid empty content, not malformed.
    let row2 = live({ id: 1, description: null, tags: '["x"]' }, 50);
    const source2 = S.createSceneMomentSource({ readLatest: async () => row2, now: () => 50 });
    assert.strictEqual(await source2.poll({ id: 6, is_live: true }), null);
    assert.deepStrictEqual(source2.snapshot(6), { id: '1', description: '', tags: ['x'] });
    row2 = live({ id: 2, description: 'Now visible', tags: '["x"]' }, 50);
    assert.strictEqual((await source2.poll({ id: 6, is_live: true })).text, 'Now visible');
});

test('reverting to an earlier visual value is a new change and emits once', async () => {
    let row = live({ id: 1, description: 'Menu screen', tags: '["menu"]' }, 70);
    const source = S.createSceneMomentSource({ readLatest: async () => row, now: () => 70 });
    assert.strictEqual(await source.poll({ id: 17, is_live: 1 }), null);
    row = live({ id: 2, description: 'Gameplay explosion', tags: '["menu","action"]' }, 70);
    const first = await source.poll({ id: 17, is_live: 1 });
    assert.strictEqual(first.text, 'Gameplay explosion');
    assert.deepStrictEqual(first.tags, ['action', 'menu']);
    row = live({ id: 3, description: 'Menu screen', tags: '["menu"]' }, 70);
    const reverted = await source.poll({ id: 17, is_live: 1 });
    assert.strictEqual(reverted.text, 'Menu screen');
    assert.deepStrictEqual(reverted.tags, ['menu']);
    assert.strictEqual(await source.poll({ id: 17, is_live: 1 }), null, 'the reverted value is not repeated');
});

test('the trailing " — heard: ..." suffix is stripped and speech-only updates with new ids stay quiet', async () => {
    let row = live({ id: 1, description: 'A dragon lands on the roof — heard: ora eres muy fuerte amigo', tags: null }, 77);
    const source = S.createSceneMomentSource({ readLatest: async () => row, now: () => 77 });
    assert.strictEqual(await source.poll({ id: 6, is_live: 1 }), null);
    assert.deepStrictEqual(source.snapshot(6), { id: '1', description: 'A dragon lands on the roof', tags: [] });
    row = live({ id: 1, description: 'A dragon lands on the roof — heard: different raw speech', tags: null }, 77);
    assert.strictEqual(await source.poll({ id: 6, is_live: 1 }), null, 'only the raw heard clause changed');
    row = live({ id: 2, description: 'A dragon lands on the roof — heard: ya llego', tags: null, offset_seconds: 80 }, 77);
    assert.strictEqual(await source.poll({ id: 6, is_live: 1 }), null, 'new row id plus a changed heard suffix is still quiet');
    row = live({ id: 3, description: 'A dragon lands on the roof', tags: null }, 77);
    assert.strictEqual(await source.poll({ id: 6, is_live: 1 }), null, 'dropping the heard suffix is still the same visual');
    row = live({ id: 4, description: '  a   DRAGON lands on the roof  — heard: still talking ', tags: null }, 77);
    assert.strictEqual(await source.poll({ id: 6, is_live: 1 }), null, 'case/whitespace/heard-only changes are quiet');
    row = live({ id: 5, description: 'The dragon takes off — heard: ya se fue', tags: null }, 77);
    const event = await source.poll({ id: 6, is_live: 1 });
    assert.strictEqual(event.text, 'The dragon takes off');
    assert.strictEqual(S.cleanDescription('Line one\n\t — heard: blah\nmore ignored'), 'Line one');
});

test('description changes past the 300-char display clip emit once; whitespace/case/heard changes stay quiet', async () => {
    const head = 'h'.repeat(300);
    let row = live({ id: 1, description: `${head} first tail`, tags: null }, NOW);
    const source = S.createSceneMomentSource({ readLatest: async () => row, now: () => NOW });
    assert.strictEqual(await source.poll({ id: 8, is_live: 1 }), null);
    assert.strictEqual(source.snapshot(8).description, head);
    assert.strictEqual(source.snapshot(8).description.length, S.SCENE_TEXT_MAX);

    row = live({ id: 2, description: `${head} second tail`, tags: null }, NOW);
    const event = await source.poll({ id: 8, is_live: 1 });
    assert.ok(event, 'a change at char 301 emits');
    assert.strictEqual(event.text, head, 'event text is still clipped to 300 chars');
    assert.strictEqual(event.text.length, 300);
    assert.strictEqual(source.snapshot(8).description.length, 300);
    assert.strictEqual(await source.poll({ id: 8, is_live: 1 }), null, 'the same tail does not repeat');

    row = live({ id: 3, description: `  ${head.toUpperCase()}   SECOND   TAIL   — heard: changed speech`, tags: null }, NOW);
    assert.strictEqual(await source.poll({ id: 8, is_live: 1 }), null, 'case/whitespace/heard changes in the full description are quiet');

    const prefix499 = `${head}${'b'.repeat(199)}`;
    row = live({ id: 4, description: `${prefix499}X rest`, tags: null }, NOW);
    const at500 = await source.poll({ id: 8, is_live: 1 });
    assert.ok(at500, 'a difference at char 500 emits');
    assert.ok(at500.text.length <= S.SCENE_TEXT_MAX);
    assert.strictEqual(await source.poll({ id: 8, is_live: 1 }), null);
    row = live({ id: 5, description: `${prefix499}Y rest`, tags: null }, NOW);
    assert.ok(await source.poll({ id: 8, is_live: 1 }), 'another char-500 change emits once');
    assert.strictEqual(await source.poll({ id: 8, is_live: 1 }), null);
});

test('tags are canonical sorted display max 6; full valid membership past the cap drives the visual key', async () => {
    let row = live({ id: 1, description: 'Stage', tags: JSON.stringify(['tag-06', 'tag-01', 'tag-05', 'tag-02', 'tag-04', 'tag-03']) }, NOW);
    const source = S.createSceneMomentSource({ readLatest: async () => row, now: () => NOW });
    assert.strictEqual(await source.poll({ id: 3, is_live: 1 }), null);
    assert.deepStrictEqual(source.snapshot(3).tags, ['tag-01', 'tag-02', 'tag-03', 'tag-04', 'tag-05', 'tag-06']);

    row = live({ id: 2, description: 'Stage', tags: JSON.stringify(['tag-03', 'tag-03', ' tag-02 ', 'tag-06', 'tag-01', 'tag-05', 'tag-04']) }, NOW);
    assert.strictEqual(await source.poll({ id: 3, is_live: 1 }), null, 'reordering/duplicating 6 tags is quiet');
    assert.deepStrictEqual(source.snapshot(3).tags, ['tag-01', 'tag-02', 'tag-03', 'tag-04', 'tag-05', 'tag-06']);

    // Add the 7th tag: membership changes, display stays capped at 6 sorted tags.
    row = live({ id: 3, description: 'Stage', tags: JSON.stringify(['tag-07', 'tag-06', 'tag-05', 'tag-04', 'tag-03', 'tag-02', 'tag-01']) }, NOW);
    const added7 = await source.poll({ id: 3, is_live: 1 });
    assert.ok(added7, 'adding the 7th tag emits once');
    assert.strictEqual(added7.tags.length, 6);
    assert.deepStrictEqual(added7.tags, ['tag-01', 'tag-02', 'tag-03', 'tag-04', 'tag-05', 'tag-06']);
    assert.strictEqual(await source.poll({ id: 3, is_live: 1 }), null);

    row = live({ id: 4, description: 'Stage', tags: JSON.stringify(['tag-07', 'tag-07', ' tag-06 ', 'tag-05', 'tag-04', 'tag-03', 'tag-02', 'tag-01']) }, NOW);
    assert.strictEqual(await source.poll({ id: 3, is_live: 1 }), null, 'reordering/duplicating 7 tags above the display cap is quiet');
    assert.deepStrictEqual(source.snapshot(3).tags, ['tag-01', 'tag-02', 'tag-03', 'tag-04', 'tag-05', 'tag-06']);

    row = live({ id: 5, description: 'Stage', tags: JSON.stringify(['tag-06', 'tag-01', 'tag-05', 'tag-02', 'tag-04', 'tag-03']) }, NOW);
    const removed7 = await source.poll({ id: 3, is_live: 1 });
    assert.ok(removed7, 'removing the 7th tag emits once');
    assert.strictEqual(removed7.tags.length, 6);
    assert.strictEqual(await source.poll({ id: 3, is_live: 1 }), null);

    // 8 tags: reorder/duplicates quiet; changing a non-displayed 8th tag still emits (bounded full membership).
    row = live({ id: 6, description: 'Stage', tags: JSON.stringify(['tag-08', 'tag-07', 'tag-01', 'tag-02', 'tag-03', 'tag-04', 'tag-05', 'tag-06']) }, NOW);
    assert.ok(await source.poll({ id: 3, is_live: 1 }), 'adding the 8th tag emits');
    row = live({ id: 7, description: 'Stage', tags: JSON.stringify(['tag-06', 'tag-05', 'tag-04', 'tag-03', 'tag-02', 'tag-01', 'tag-08', 'tag-07', 'tag-07']) }, NOW);
    assert.strictEqual(await source.poll({ id: 3, is_live: 1 }), null, 'reordering/duplicating 8 tags is quiet');
    row = live({ id: 8, description: 'Stage', tags: JSON.stringify(['tag-09', 'tag-07', 'tag-01', 'tag-02', 'tag-03', 'tag-04', 'tag-05', 'tag-06']) }, NOW);
    const changedAboveCap = await source.poll({ id: 3, is_live: 1 });
    assert.ok(changedAboveCap, 'a non-displayed tag membership change above the cap emits once');
    assert.strictEqual(changedAboveCap.tags.length, 6);
    assert.strictEqual(await source.poll({ id: 3, is_live: 1 }), null);
});

test('tag case changes emit while normalized tag whitespace changes are quiet', async () => {
    let row = live({ id: 1, description: 'Sign', tags: '["Door Frame"]' }, NOW);
    const source = S.createSceneMomentSource({ readLatest: async () => row, now: () => NOW });
    assert.strictEqual(await source.poll({ id: 2, is_live: 1 }), null);
    row = live({ id: 2, description: 'Sign', tags: '["  Door   Frame  "]' }, NOW);
    assert.strictEqual(await source.poll({ id: 2, is_live: 1 }), null, 'whitespace around/between tag words normalizes to the same tag');
    row = live({ id: 3, description: 'Sign', tags: '["door frame"]' }, NOW);
    const event = await source.poll({ id: 2, is_live: 1 });
    assert.ok(event, 'a tag case change is a membership change');
    assert.deepStrictEqual(event.tags, ['door frame']);
});

test('descriptions collapse whitespace and clip to 300 chars; tags display cap is 6 sorted clipped tags', async () => {
    const long = `${'word '.repeat(100)}\n\t  end`;
    let row = live({ id: 1, description: 'level\n\t\t  one   start', tags: null }, 9);
    const source = S.createSceneMomentSource({ readLatest: async () => row, now: () => 9 });
    assert.strictEqual(await source.poll({ id: 8, is_live: 1 }), null);
    row = live({
        id: 2,
        description: long,
        tags: JSON.stringify([
            '  tag   one  ',
            ` ${'x'.repeat(120)} `,
            'three', 'four', 'five', 'six', 'seven', 'eight',
        ]),
    }, 9);
    const event = await source.poll({ id: 8, is_live: 1 });
    assert.ok(event.text.length <= S.SCENE_TEXT_MAX);
    assert.strictEqual(event.text, long.replace(/\s+/g, ' ').trim().slice(0, 300).trim());
    assert.strictEqual(S.cleanDescription('a'.repeat(400)).length, 300);
    assert.strictEqual(S.cleanDescription('a'.repeat(400)), 'a'.repeat(300));
    assert.strictEqual(event.tags.length, 6);
    assert.deepStrictEqual(event.tags, ['eight', 'five', 'four', 'seven', 'six', 'tag one']);
    assert.ok(event.tags.every((t) => t.length <= 60));
    assert.deepStrictEqual(S.cleanTags([' a ', 42]), ['42', 'a']);
    assert.deepStrictEqual(S.cleanTags([]), []);
    assert.deepStrictEqual(S.cleanTags(null), []);
    assert.deepStrictEqual(S.cleanTags('[]'), []);
});

test('cleanTags dedupes/sorts canonical tags and rejects malformed tags distinctly from valid empty', () => {
    assert.deepStrictEqual(
        S.cleanTags(['f', 'e', 'd', 'c', 'b', 'a', 'a', 'b', 'c']),
        ['a', 'b', 'c', 'd', 'e', 'f']
    );
    assert.deepStrictEqual(
        S.cleanTags(['a', 'a', 'b', 'b', 'a', 'c', 'c', 'd', 'e', 'f', 'g']),
        ['a', 'b', 'c', 'd', 'e', 'f'],
        'six sorted unique tags fill the display bound; later distinct tags are still in the key but not displayed'
    );
    assert.deepStrictEqual(S.cleanTags(['x', 'x', 'x']), ['x']);
    const clipped = S.cleanTags([`${'y'.repeat(90)}`, `${'y'.repeat(90)}`]);
    assert.deepStrictEqual(clipped, ['y'.repeat(60)]);
    const malformed = [
        'not json', '{broken', '{"a":1}', 'null', '42', '', 42, true, { x: 1 }, [null], [{ x: 1 }],
        ['a', null], ['a', ''], ['a', {}], ['a', true], [['nested']], [42, NaN],
    ];
    for (const bad of malformed) {
        assert.strictEqual(S.cleanTags(bad), null, `malformed tags ${String(bad)}`);
    }
    assert.strictEqual(S.normalizeTags(undefined).length, 0);
    assert.strictEqual(S.normalizeTags(null).length, 0);
    assert.strictEqual(S.normalizeTags('[]').length, 0);
    assert.strictEqual(S.normalizeTags(['a', 'a']).length, 1);
});

test('malformed tags/descriptions reject the whole row, preserve state, and never manufacture removal/recovery cues', async () => {
    let row = live({ id: 1, description: 'Baseline scene', tags: '["a","b"]' }, NOW);
    const source = S.createSceneMomentSource({ readLatest: async () => row, now: () => NOW });
    assert.strictEqual(await source.poll({ id: 12, is_live: 1 }), null);
    const baseline = { id: '1', description: 'Baseline scene', tags: ['a', 'b'] };
    assert.deepStrictEqual(source.snapshot(12), baseline);

    const badTags = [
        'not json', '{broken', '{"a":1}', 'null', '"[]"', '42', 42, 0, true, false, { x: 1 },
        [null], [{ x: 1 }], ['a', null], ['a', ''], ['a', {}], ['a', true], [['nested']], [42, NaN],
    ];
    for (let i = 0; i < badTags.length; i++) {
        row = live({ id: 100 + i, description: `Changed after bad tags ${i}`, tags: badTags[i] }, NOW);
        assert.strictEqual(await source.poll({ id: 12, is_live: 1 }), null, `malformed tags ${i} is quiet`);
        assert.deepStrictEqual(source.snapshot(12), baseline, `malformed tags ${i} preserves state`);
        assert.strictEqual(source.size(), 1);
    }

    const badDescriptions = [
        { x: 1 }, ['array'], true, false, Symbol('s'), NaN, Infinity, 1n,
    ];
    for (let i = 0; i < badDescriptions.length; i++) {
        row = live({ id: 200 + i, description: badDescriptions[i], tags: '[]' }, NOW);
        assert.strictEqual(await source.poll({ id: 12, is_live: 1 }), null, `malformed description ${i} is quiet`);
        assert.deepStrictEqual(source.snapshot(12), baseline, `malformed description ${i} preserves state`);
    }

    // Back to the same valid baseline: no synthetic removal/recovery cue.
    row = live({ id: 1, description: 'Baseline scene', tags: '["a","b"]' }, NOW);
    assert.strictEqual(await source.poll({ id: 12, is_live: 1 }), null, 'malformed rows did not remove tags');
    assert.deepStrictEqual(source.snapshot(12), baseline);

    // Explicit valid empty tags genuinely remove membership and emit once; adding back emits once.
    row = live({ id: 9, description: 'Baseline scene', tags: '[]' }, NOW);
    const removed = await source.poll({ id: 12, is_live: 1 });
    assert.ok(removed, 'valid empty tags emits once');
    assert.deepStrictEqual(removed.tags, []);
    assert.strictEqual(await source.poll({ id: 12, is_live: 1 }), null);
    row = live({ id: 10, description: 'Baseline scene', tags: null }, NOW);
    assert.strictEqual(await source.poll({ id: 12, is_live: 1 }), null, 'null tags are valid empty like []');
    row = live({ id: 11, description: 'Baseline scene', tags: '["a","b"]' }, NOW);
    const addedBack = await source.poll({ id: 12, is_live: 1 });
    assert.ok(addedBack, 'adding the tags back emits once');
    assert.deepStrictEqual(addedBack.tags, ['a', 'b']);
    assert.strictEqual(await source.poll({ id: 12, is_live: 1 }), null);
});

test('malformed rows before baseline never create state; read failures keep last state', async () => {
    let mode = 'throw';
    const badRows = [null, undefined, 'nope', 42, [], {}, { id: null, description: 'x' }, { id: '  ' }, { id: {}, description: 'x' }];
    let badIndex = 0;
    const source = S.createSceneMomentSource({
        readLatest: async () => {
            if (mode === 'throw') throw new Error('db down');
            if (mode === 'bad') return badRows[badIndex++];
            return mode;
        },
        now: () => 101,
    });
    assert.strictEqual(await source.poll({ id: 20, is_live: 1 }), null, 'read failure before baseline');
    assert.strictEqual(source.size(), 0);
    mode = 'bad';
    for (let i = 0; i < badRows.length; i++) {
        assert.strictEqual(await source.poll({ id: 20, is_live: 1 }), null, `malformed row ${i}`);
    }
    assert.strictEqual(source.size(), 0, 'malformed rows never create state');
    mode = live({ id: 1, description: 'First real scene', tags: null }, 101);
    assert.strictEqual(await source.poll({ id: 20, is_live: 1 }), null, 'first readable row after failures is the baseline');
    mode = 'throw';
    assert.strictEqual(await source.poll({ id: 20, is_live: 1 }), null, 'failure after baseline is quiet');
    assert.deepStrictEqual(source.snapshot(20), { id: '1', description: 'First real scene', tags: [] });
    mode = live({ id: 1, description: 'First real scene', tags: null }, 101);
    assert.strictEqual(await source.poll({ id: 20, is_live: 1 }), null, 'failure did not force a repeat');
    mode = live({ id: 2, description: 'Second scene', tags: null }, 101);
    assert.strictEqual((await source.poll({ id: 20, is_live: 1 })).text, 'Second scene');
    mode = live({ id: 3, description: 'Third scene', tags: null }, 101);
    const withBadOptions = await source.poll({ id: 20, is_live: 1 }, null);
    assert.strictEqual(withBadOptions.text, 'Third scene', 'malformed poll options do not throw');
    assert.strictEqual(withBadOptions.at, 101);
});

test('live provenance is required: recording/backfill/cached/legacy/stale/malformed rows are ignored', async () => {
    let row = null;
    let reads = 0;
    const source = S.createSceneMomentSource({ readLatest: async () => { reads++; return row; }, now: () => NOW });
    const ignored = [
        { id: 1, description: 'Recording scene', tags: ['rec'], source: 'recording', captured_at: iso(NOW) },
        { id: 1, description: 'Backfill scene', tags: ['bf'], origin: 'backfill', captured_at: iso(NOW) },
        { id: 1, description: 'Cached scene', tags: ['cache'], source: 'cached', captured_at: iso(NOW) },
        { id: 1, description: 'Legacy scene', tags: ['old'], captured_at: iso(NOW) },
        { id: 1, description: 'Live marker false', tags: [], live: false, captured_at: iso(NOW) },
        { id: 1, description: 'Conflict marker', tags: [], source: 'live', origin: 'recording', captured_at: iso(NOW) },
        { id: 1, description: 'Conflict live flag', tags: [], source: 'live', live: 0, captured_at: iso(NOW) },
        { id: 1, description: 'Bad source type', tags: [], source: 42, captured_at: iso(NOW) },
        { id: 1, description: 'No timestamp', tags: [], source: 'live' },
        { id: 1, description: 'Null timestamp', tags: [], source: 'live', captured_at: null },
        { id: 1, description: 'Bad timestamp', tags: [], source: 'live', captured_at: 'not a date' },
        { id: 1, description: 'Bad timestamp type', tags: [], source: 'live', captured_at: { at: NOW } },
        { id: 1, description: 'Boolean timestamp', tags: [], source: 'live', captured_at: true },
        { id: 1, description: 'Stale live', tags: [], source: 'live', captured_at: iso(NOW - S.SCENE_LIVE_MAX_AGE_MS - 1) },
        { id: 1, description: 'Future live', tags: [], source: 'live', captured_at: iso(NOW + S.SCENE_LIVE_FUTURE_SKEW_MS + 1) },
    ];
    for (const bad of ignored) {
        row = bad;
        assert.strictEqual(await source.poll({ id: 30, is_live: 1 }), null, `ignored provenance ${bad.description}`);
        assert.strictEqual(source.snapshot(30), null, 'ignored rows never create a baseline');
        assert.strictEqual(source.size(), 0);
    }
    assert.ok(reads >= ignored.length);

    row = live({ id: 2, description: 'Live one', tags: ['a'] }, NOW);
    assert.strictEqual(await source.poll({ id: 30, is_live: 1 }), null, 'fresh live row becomes baseline');
    assert.deepStrictEqual(source.snapshot(30), { id: '2', description: 'Live one', tags: ['a'] });

    for (const bad of ignored) {
        row = { ...bad, description: `Ignored after baseline ${bad.description}` };
        assert.strictEqual(await source.poll({ id: 30, is_live: 1 }), null, `post-baseline ignored ${bad.description}`);
        assert.deepStrictEqual(source.snapshot(30), { id: '2', description: 'Live one', tags: ['a'] }, 'ignored row keeps baseline');
        assert.strictEqual(source.size(), 1);
    }

    row = live({ id: 3, description: 'Live two', tags: ['b'] }, NOW);
    const event = await source.poll({ id: 30, is_live: 1 });
    assert.ok(event, 'a fresh live change after ignored rows emits');
    assert.strictEqual(event.text, 'Live two');
    assert.deepStrictEqual(event.tags, ['b']);
    assert.strictEqual(event.at, NOW);
});

test('live provenance accepts source/origin/live aliases and UTC/ISO/Date/number capture stamps; freshness is configurable', async () => {
    const forms = [
        ['source', 'live', '2026-12-20 11:58:00'],
        ['origin', 'live', '2026-12-20T11:58:00.250Z'],
        ['source', ' LIVE ', '2026-12-20T12:58:00+01:00'],
    ];
    for (let i = 0; i < forms.length; i++) {
        const [field, value, stamp] = forms[i];
        let row = live({ id: 1, description: 'Form baseline', tags: null }, NOW);
        row = { id: 1, description: 'Form baseline', tags: null, [field]: value, captured_at: stamp };
        const source = S.createSceneMomentSource({ readLatest: async () => row, now: () => NOW });
        assert.strictEqual(await source.poll({ id: 40 + i, is_live: 1 }), null, `form ${i} baseline`);
        assert.ok(source.snapshot(40 + i), `form ${i} accepted as fresh live`);
        row = { id: 2, description: 'Form change', tags: null, live: true, capturedAt: new Date(NOW - 1000) };
        assert.ok(await source.poll({ id: 40 + i, is_live: 1 }), 'live:true + capturedAt alias emits change');
    }

    let now = NOW;
    let row = live({ id: 1, description: 'Fresh', tags: null }, NOW - 5000);
    const limited = S.createSceneMomentSource({ readLatest: async () => row, now: () => now, maxAgeMs: 1000 });
    assert.strictEqual(await limited.poll({ id: 50, is_live: 1 }), null, 'stale beyond custom maxAgeMs ignored');
    assert.strictEqual(limited.size(), 0);
    row = live({ id: 1, description: 'Fresh', tags: null }, NOW - 1000);
    assert.strictEqual(await limited.poll({ id: 50, is_live: 1 }), null, 'exact maxAgeMs boundary accepted');
    assert.ok(limited.snapshot(50));

    const aliasLimited = S.createSceneMomentSource({
        readLatest: async () => live({ id: 1, description: 'Alias', tags: null }, NOW - 400),
        now: () => NOW,
        maxStaleMs: 500,
    });
    assert.strictEqual(await aliasLimited.poll({ id: 51, is_live: 1 }), null);
    assert.ok(aliasLimited.snapshot(51), 'maxStaleMs alias bounds freshness too');
    now = NOW + 100000;
    row = live({ id: 2, description: 'Too stale now', tags: null }, NOW - 1000);
    assert.strictEqual(await limited.poll({ id: 50, is_live: 1 }), null, 'clock advancing past max age ignores the row');
    assert.deepStrictEqual(limited.snapshot(50), { id: '1', description: 'Fresh', tags: [] }, 'stale row keeps earlier state');
});

test('replayed duplicate live frames stay quiet; a fresh live frame after ignored rows works', async () => {
    let row = live({ id: 1, description: 'Replay scene', tags: '["a"]' }, NOW);
    const source = S.createSceneMomentSource({ readLatest: async () => row, now: () => NOW });
    assert.strictEqual(await source.poll({ id: 60, is_live: 1 }), null);
    row = live({ id: 2, description: 'Replay scene', tags: '["a"]' }, NOW - 1000);
    assert.strictEqual(await source.poll({ id: 60, is_live: 1 }), null, 'replayed same visual/content is quiet');
    row = live({ id: 3, description: 'Replay scene', tags: '["a"]' }, NOW);
    assert.strictEqual(await source.poll({ id: 60, is_live: 1 }), null, 'replayed same frame with new id is quiet');
    assert.strictEqual(source.snapshot(60).id, '3');
    row = { id: 4, description: 'Recording interruption', tags: [], source: 'recording', captured_at: iso(NOW) };
    assert.strictEqual(await source.poll({ id: 60, is_live: 1 }), null);
    assert.strictEqual(source.snapshot(60).description, 'Replay scene');
    row = live({ id: 5, description: 'Fresh next scene', tags: '["a"]' }, NOW);
    const event = await source.poll({ id: 60, is_live: 1 });
    assert.ok(event);
    assert.strictEqual(event.text, 'Fresh next scene');
});

test('capture time supplies at for SQL and offset/UTC ISO regardless of created_at', async () => {
    const cases = [
        ['2026-12-20 11:59:50', '2026-12-20 12:00:30', NOW - 10000],
        ['2026-12-20T11:59:50.250Z', '2099-12-20T12:00:00Z', NOW - 9750],
        ['2026-12-20T12:59:50+01:00', 'not a date', NOW - 10000],
        [NOW - 10000, null, NOW - 10000],
    ];
    for (const [captured_at, created_at, expected] of cases) {
        let row = live({id: 1, description:'Old scene'}, NOW - 20000);
        const s = S.createSceneMomentSource({ readLatest: async () => row, now: () => NOW });
        assert.strictEqual(await s.poll({id: 1, is_live:1}), null);
        row = live({id:2, description:'New scene', captured_at, created_at});
        assert.strictEqual((await s.poll({id: 1, is_live:1})).at, expected);
    }
    assert.strictEqual(S.parseCreatedAt('garbage'), null);
    assert.strictEqual(S.parseCreatedAt(''), null);
    assert.strictEqual(S.parseCreatedAt(null), null);
});

test('null/missing-id streams and offline streams are quiet and never read', async () => {
    let reads = 0;
    const source = S.createSceneMomentSource({
        readLatest: async () => { reads++; return live({ id: 1, description: 'scene', tags: null }); },
        now: () => NOW,
    });
    for (const bad of [null, undefined, {}, { id: null }, { id: undefined }, { id: '   ' }, 'stream-7']) {
        assert.strictEqual(await source.poll(bad), null);
    }
    assert.strictEqual(await source.poll({ id: 9, is_live: false }), null);
    assert.strictEqual(await source.poll({ id: 9, is_live: 0 }), null);
    assert.strictEqual(reads, 0);
    assert.strictEqual(source.size(), 0);

    // Offline after a baseline is quiet, does not read, and does not disturb the last visual state.
    let online = true;
    let readCount = 0;
    const after = S.createSceneMomentSource({
        readLatest: async () => {
            readCount++;
            return online
                ? live({ id: readCount === 1 ? 1 : 2, description: readCount === 1 ? 'scene' : 'different scene', tags: null }, NOW)
                : live({ id: 9, description: 'offline noise', tags: null }, NOW);
        },
        now: () => NOW,
    });
    assert.strictEqual(await after.poll({ id: 9, is_live: true }), null, 'baseline');
    online = false;
    assert.strictEqual(await after.poll({ id: 9, is_live: false }), null, 'offline is quiet');
    assert.strictEqual(await after.poll({ id: 9, is_live: 0 }), null, 'offline 0 is quiet');
    assert.strictEqual(readCount, 1, 'offline streams are never read');
    online = true;
    assert.strictEqual((await after.poll({ id: 9, is_live: true })).text, 'different scene', 'offline did not reset state');
});

test('out-of-order polls: a newer poll wins and a late older result is discarded without rewinding or emitting', async () => {
    const { source, reads } = deferredSource();
    const stream = { id: 70, is_live: 1 };
    let p = source.poll(stream);
    await settle();
    reads[0].resolve(live({ id: 1, description: 'Baseline', tags: ['a'] }, NOW));
    assert.strictEqual(await p, null);

    // A starts, B starts and resolves first with a new scene: B emits; late A cannot rewind or emit.
    const pollA = source.poll(stream);
    await settle();
    const pollB = source.poll(stream);
    await settle();
    assert.strictEqual(reads.length, 3);
    reads[2].resolve(live({ id: 3, description: 'Scene B', tags: ['a'] }, NOW));
    const eventB = await pollB;
    assert.strictEqual(eventB.text, 'Scene B');
    assert.deepStrictEqual(source.snapshot(70), { id: '3', description: 'Scene B', tags: ['a'] });
    reads[1].resolve(live({ id: 2, description: 'Scene A', tags: ['a'] }, NOW));
    assert.strictEqual(await pollA, null, 'older late result is ignored silently');
    assert.deepStrictEqual(source.snapshot(70), { id: '3', description: 'Scene B', tags: ['a'] }, 'state is not rewound');
    assert.strictEqual(source.size(), 1);

    // A resolves before B, but B was started later: A is still an older response and cannot commit.
    const pollC = source.poll(stream);
    await settle();
    const pollD = source.poll(stream);
    await settle();
    reads[3].resolve(live({ id: 4, description: 'Scene C', tags: ['a'] }, NOW));
    assert.strictEqual(await pollC, null, 'older response that resolves first is discarded');
    assert.deepStrictEqual(source.snapshot(70), { id: '3', description: 'Scene B', tags: ['a'] });
    reads[4].resolve(live({ id: 5, description: 'Scene D', tags: ['a'] }, NOW));
    const eventD = await pollD;
    assert.strictEqual(eventD.text, 'Scene D');
    assert.deepStrictEqual(source.snapshot(70), { id: '5', description: 'Scene D', tags: ['a'] });
    const replay = source.poll(stream);
    await settle();
    reads[5].resolve(live({ id: 6, description: 'Scene D', tags: ['a'] }, NOW));
    assert.strictEqual(await replay, null, 'latest committed scene stays quiet afterwards');
    assert.strictEqual(source.size(), 1);
});

test('forget during an in-flight poll discards the late result and the next poll starts a fresh baseline', async () => {
    const { source, reads } = deferredSource();
    const stream = { id: 71, is_live: 1 };
    let p = source.poll(stream);
    await settle();
    reads[0].resolve(live({ id: 1, description: 'Baseline', tags: null }, NOW));
    assert.strictEqual(await p, null);

    const inFlight = source.poll(stream);
    await settle();
    source.forget(71);
    assert.strictEqual(source.snapshot(71), null);
    reads[1].resolve(live({ id: 2, description: 'Late forgotten scene', tags: null }, NOW));
    assert.strictEqual(await inFlight, null, 'late result after forget emits nothing');
    assert.strictEqual(source.snapshot(71), null, 'late result does not repopulate state');
    assert.strictEqual(source.size(), 0);

    const fresh = source.poll(stream);
    await settle();
    reads[2].resolve(live({ id: 3, description: 'Fresh baseline', tags: null }, NOW));
    assert.strictEqual(await fresh, null, 'first poll after forget is a fresh baseline, not a cue');
    assert.deepStrictEqual(source.snapshot(71), { id: '3', description: 'Fresh baseline', tags: [] });

    // forget then newer poll B starts before old A resolves: old A cannot kill B's token/state.
    const oldA = source.poll(stream);
    await settle();
    source.forget(71);
    const newB = source.poll(stream);
    await settle();
    reads[4].resolve(live({ id: 4, description: 'New B baseline', tags: null }, NOW));
    assert.strictEqual(await newB, null);
    reads[3].resolve(live({ id: 5, description: 'Stale old A scene', tags: null }, NOW));
    assert.strictEqual(await oldA, null);
    assert.deepStrictEqual(source.snapshot(71), { id: '4', description: 'New B baseline', tags: [] });
    assert.strictEqual(source.size(), 1);
});

test('clear invalidates multiple in-flight polls; late results cannot repopulate or kill a newer poll', async () => {
    const { source, reads } = deferredSource();
    const s1 = { id: 72, is_live: 1 };
    const s2 = { id: 73, is_live: 1 };
    let p = source.poll(s1);
    await settle();
    reads[0].resolve(live({ id: 1, description: 'One baseline', tags: null }, NOW));
    await p;
    p = source.poll(s2);
    await settle();
    reads[1].resolve(live({ id: 1, description: 'Two baseline', tags: null }, NOW));
    await p;
    assert.strictEqual(source.size(), 2);

    const a1 = source.poll(s1);
    await settle();
    const a2 = source.poll(s2);
    await settle();
    assert.strictEqual(reads.length, 4);
    source.clear();
    assert.strictEqual(source.size(), 0);
    reads[2].resolve(live({ id: 2, description: 'Late clear 1', tags: null }, NOW));
    reads[3].resolve(live({ id: 2, description: 'Late clear 2', tags: null }, NOW));
    assert.strictEqual(await a1, null);
    assert.strictEqual(await a2, null);
    assert.strictEqual(source.size(), 0);
    assert.strictEqual(source.snapshot(72), null);
    assert.strictEqual(source.snapshot(73), null);

    // clear while old poll pending, start newer poll after clear, then old resolves late.
    const old = source.poll(s1);
    await settle();
    source.clear();
    const fresh = source.poll(s1);
    await settle();
    reads[5].resolve(live({ id: 3, description: 'Fresh after clear', tags: null }, NOW));
    assert.strictEqual(await fresh, null, 'newer poll after clear baselines');
    reads[4].resolve(live({ id: 9, description: 'Old after clear', tags: null }, NOW));
    assert.strictEqual(await old, null);
    assert.deepStrictEqual(source.snapshot(72), { id: '3', description: 'Fresh after clear', tags: [] });
    assert.strictEqual(source.size(), 1);
});

test('opt-out via stream fields clears state, discards pending results and resumes from a fresh baseline', async () => {
    const { source, reads } = deferredSource();
    let p = source.poll({ id: 74, is_live: 1 });
    await settle();
    reads[0].resolve(live({ id: 1, description: 'Before opt-out', tags: ['a'] }, NOW));
    await p;
    assert.ok(source.snapshot(74));

    const readsBefore = reads.length;
    assert.strictEqual(await source.poll({ id: 74, is_live: 1, ai_derivation_enabled: 0 }), null);
    assert.strictEqual(source.snapshot(74), null, 'opted-out stream state is cleared');
    assert.strictEqual(source.size(), 0);
    assert.strictEqual(reads.length, readsBefore, 'opted-out poll does not read or emit');

    // Re-enable: a changed description is only a fresh baseline, never a cue.
    p = source.poll({ id: 74, is_live: 1, ai_derivation_enabled: 1 });
    await settle();
    reads[reads.length - 1].resolve(live({ id: 2, description: 'After re-enable', tags: ['a'] }, NOW));
    assert.strictEqual(await p, null, 're-enabled stream starts from baseline');
    assert.deepStrictEqual(source.snapshot(74), { id: '2', description: 'After re-enable', tags: ['a'] });
    p = source.poll({ id: 74, is_live: 1 });
    await settle();
    reads[reads.length - 1].resolve(live({ id: 3, description: 'Next real change', tags: ['a'] }, NOW));
    const event = await p;
    assert.strictEqual(event.text, 'Next real change');

    // Explicit stream opt-out field also clears.
    assert.strictEqual(await source.poll({ id: 74, is_live: 1, opted_out: true }), null);
    assert.strictEqual(source.snapshot(74), null);
});

test('opt-out hook before/during/after poll discards pending results and fails closed on error', async () => {
    let optedOut = false;
    let hookError = false;
    const { source, reads } = deferredSource({
        isOptedOut: async () => {
            if (hookError) throw new Error('opt-out read failed');
            return optedOut;
        },
    });
    const stream = { id: 75, is_live: 1 };

    // Opt-out before any baseline: no state, no read.
    optedOut = true;
    assert.strictEqual(await source.poll(stream), null);
    assert.strictEqual(reads.length, 0);
    assert.strictEqual(source.size(), 0);

    // Baseline, then opt out between polls: state clears and no cue emits.
    optedOut = false;
    let p = source.poll(stream);
    await settle();
    reads[0].resolve(live({ id: 1, description: 'Baseline', tags: ['a'] }, NOW));
    assert.strictEqual(await p, null);
    assert.ok(source.snapshot(75));
    optedOut = true;
    assert.strictEqual(await source.poll(stream), null);
    assert.strictEqual(source.snapshot(75), null);
    assert.strictEqual(reads.length, 1, 'no read while opted out');

    // Re-enable: fresh baseline (not a cue), then a real change emits.
    optedOut = false;
    p = source.poll(stream);
    await settle();
    reads[1].resolve(live({ id: 2, description: 'Re-enabled baseline', tags: ['a'] }, NOW));
    assert.strictEqual(await p, null, 're-enable baseline is quiet');
    assert.ok(source.snapshot(75));
    p = source.poll(stream);
    await settle();
    reads[2].resolve(live({ id: 3, description: 'Real change', tags: ['a'] }, NOW));
    assert.strictEqual((await p).text, 'Real change');

    // Opt-out during an in-flight poll: late result discarded, state cleared, no emit.
    const inFlight = source.poll(stream);
    await settle();
    assert.strictEqual(reads.length, 4);
    optedOut = true;
    reads[3].resolve(live({ id: 4, description: 'In-flight change', tags: ['a'] }, NOW));
    assert.strictEqual(await inFlight, null, 'opt-out mid-flight discards pending result');
    assert.strictEqual(source.snapshot(75), null, 'opt-out mid-flight clears state');
    assert.strictEqual(source.size(), 0);

    // Re-enable after mid-flight opt-out: fresh baseline then change emits.
    optedOut = false;
    p = source.poll(stream);
    await settle();
    reads[4].resolve(live({ id: 5, description: 'Recovered baseline', tags: ['a'] }, NOW));
    assert.strictEqual(await p, null);
    assert.ok(source.snapshot(75));
    p = source.poll(stream);
    await settle();
    reads[5].resolve(live({ id: 6, description: 'Recovered change', tags: ['a'] }, NOW));
    assert.strictEqual((await p).text, 'Recovered change');

    // Hook error fails closed: clears state, emits nothing, does not throw.
    hookError = true;
    assert.strictEqual(await source.poll(stream), null);
    assert.strictEqual(source.snapshot(75), null, 'hook failure fails closed and clears state');
    assert.strictEqual(source.size(), 0);
    assert.strictEqual(reads.length, 6, 'hook failure happens before reading');
});

test('source optOut/optIn hooks clear state, discard pending polls and re-enable from a fresh baseline', async () => {
    const { source, reads } = deferredSource();
    const stream = { id: 83, is_live: 1 };
    let p = source.poll(stream);
    await settle();
    reads[0].resolve(live({ id: 1, description: 'Baseline', tags: ['a'] }, NOW));
    await p;
    assert.ok(source.snapshot(83));

    const inFlight = source.poll(stream);
    await settle();
    source.optOut(83);
    assert.strictEqual(source.snapshot(83), null);
    assert.strictEqual(source.size(), 0);
    reads[1].resolve(live({ id: 2, description: 'Late after optOut', tags: ['a'] }, NOW));
    assert.strictEqual(await inFlight, null);
    assert.strictEqual(source.snapshot(83), null);
    const readCount = reads.length;
    assert.strictEqual(await source.poll(stream), null, 'while locally opted out poll is quiet');
    assert.strictEqual(reads.length, readCount, 'locally opted out polls do not read');

    source.optIn(83);
    p = source.poll(stream);
    await settle();
    reads[reads.length - 1].resolve(live({ id: 3, description: 'Fresh after optIn', tags: ['a'] }, NOW));
    assert.strictEqual(await p, null, 'optIn restarts with a baseline');
    assert.ok(source.snapshot(83));
    p = source.poll(stream);
    await settle();
    reads[reads.length - 1].resolve(live({ id: 4, description: 'Post optIn change', tags: ['a'] }, NOW));
    assert.strictEqual((await p).text, 'Post optIn change');
});

test('consent generation changes reset the baseline even without an opt-out poll and discard in-flight reads', async () => {
    let row = live({ id: 1, description: 'Before toggle', tags: ['a'] }, NOW);
    let stream = { id: 97, is_live: 1, ai_derivation_enabled: 1, ai_derivation_generation: 1 };
    const source = S.createSceneMomentSource({ readLatest: async () => row, now: () => NOW });
    assert.strictEqual(await source.poll(stream), null);
    assert.deepStrictEqual(source.snapshot(97), { id: '1', description: 'Before toggle', tags: ['a'] });

    stream = { ...stream, ai_derivation_generation: 2 };
    row = live({ id: 2, description: 'After re-enable', tags: ['b'] }, NOW);
    assert.strictEqual(await source.poll(stream), null, 'generation change starts a fresh baseline');
    assert.deepStrictEqual(source.snapshot(97), { id: '2', description: 'After re-enable', tags: ['b'] });
    row = live({ id: 3, description: 'Real next change', tags: ['b'] }, NOW);
    assert.strictEqual((await source.poll(stream)).text, 'Real next change');

    const { source: inFlightSource, reads } = deferredSource();
    const mutable = { id: 98, is_live: 1, ai_derivation_enabled: 1, ai_derivation_generation: 1 };
    const stale = inFlightSource.poll(mutable);
    await settle();
    mutable.ai_derivation_generation = 2;
    reads[0].resolve(live({ id: 4, description: 'Stale read result', tags: ['c'] }, NOW));
    assert.strictEqual(await stale, null, 'generation change during an in-flight read discards it');
    assert.strictEqual(inFlightSource.snapshot(98), null);
    const fresh = inFlightSource.poll(mutable);
    await settle();
    reads[1].resolve(live({ id: 5, description: 'Fresh baseline', tags: ['c'] }, NOW));
    assert.strictEqual(await fresh, null, 'the next poll after a generation change is a baseline');
    assert.strictEqual(inFlightSource.snapshot(98).description, 'Fresh baseline');
});

test('state is bounded to maxStreams, forgetting the least recently seen stream; forget/clear/snapshot work', async () => {
    const rows = new Map();
    const source = S.createSceneMomentSource({
        readLatest: async (streamId) => rows.get(streamId) || live({ id: streamId, description: `scene ${streamId}`, tags: null }, 5),
        now: () => 5,
        maxStreams: 2,
    });
    assert.strictEqual(await source.poll({ id: 1, is_live: 1 }), null);
    assert.strictEqual(await source.poll({ id: 2, is_live: 1 }), null);
    assert.strictEqual(source.size(), 2);
    assert.strictEqual(await source.poll({ id: 1, is_live: 1 }), null, 'stream 1 becomes the most recently seen');
    assert.strictEqual(await source.poll({ id: 3, is_live: 1 }), null);
    assert.strictEqual(source.size(), 2);
    assert.strictEqual(source.snapshot(2), null, 'stream 2 was the least recently seen and is forgotten');
    assert.ok(source.snapshot(1));
    assert.ok(source.snapshot(3));
    assert.strictEqual(source.snapshot(99), null);
    assert.strictEqual(source.snapshot(null), null);

    const snap = source.snapshot(1);
    snap.tags.push('mutated');
    snap.description = 'mutated';
    assert.deepStrictEqual(source.snapshot(1), { id: '1', description: 'scene 1', tags: [] }, 'snapshot is a copy');

    source.forget(1);
    assert.strictEqual(source.size(), 1);
    assert.strictEqual(source.snapshot(1), null);
    assert.strictEqual(await source.poll({ id: 1, is_live: 1 }), null, 'forgotten stream starts again from a baseline');
    source.clear();
    assert.strictEqual(source.size(), 0);
    assert.strictEqual(source.snapshot(3), null);

    const defaults = S.createSceneMomentSource({
        readLatest: async (id) => live({ id, description: `s${id}`, tags: null }, Date.now()),
    });
    for (let id = 1; id <= S.SCENE_MAX_STREAMS + 1; id++) assert.strictEqual(await defaults.poll({ id, is_live: 1 }), null);
    assert.strictEqual(S.SCENE_MAX_STREAMS, 200);
    assert.strictEqual(defaults.size(), 200);
    assert.strictEqual(defaults.snapshot(1), null);
    assert.ok(defaults.snapshot(2));
    assert.ok(defaults.snapshot(201));
});

test('full tag suffix changes survive the display limit and invalid observations preserve the scene', async () => {
    const lead = 'x'.repeat(S.SCENE_TAG_MAX);
    const stream = { id: 94, is_live: 1 };
    let row = live({ id: 1, description: 'Control panel', scene_tags: [lead + ' version A'], tags: ['legacy'] });
    const s = S.createSceneMomentSource({ readLatest: async () => row, now: () => NOW });
    assert.strictEqual(await s.poll(stream), null);
    row = live({ id: 2, description: 'Control panel', scene_tags: [lead + ' version B'], tags: ['legacy'] });
    assert.deepStrictEqual((await s.poll(stream)).tags, [lead]);
    assert.strictEqual(await s.poll(stream), null);
    row = live({ id: 3, description: 'Control panel', scene_tags: '[null]', tags: [] });
    assert.strictEqual(await s.poll(stream), null);
    assert.strictEqual(s.snapshot(94).id, '2');
    row = live({ id: 4, description: 'Control panel', scene_tags: [], tags: ['different legacy'] });
    assert.deepStrictEqual((await s.poll(stream)).tags, [], 'verified empty is a change, unknown never is');
    assert.strictEqual(await s.poll(stream), null);
    row = live({ id: 5, description: 'Control panel', scene_tags: [lead+' one',lead+' two','other'] });
    assert.deepStrictEqual((await s.poll(stream)).tags, ['other',lead], 'clip only the presentation and dedupe there');
});

test('a deleted or delayed scene never rewinds the observation fence, including same-time older ids', async () => {
    let row = live({ id: 1, description: 'Original', stream_id: 95, broadcast_id: 12 }, NOW - 2000);
    const s = S.createSceneMomentSource({ readLatest: async () => row, now: () => NOW });
    const stream = { id: 95, is_live: true, broadcast_id: 12, started_at: iso(NOW - 5000) };
    assert.strictEqual(await s.poll(stream), null);
    row = live({ id: 11, description: 'Current', stream_id: 95, broadcast_id: 12, created_at: iso(NOW + 55000) }, NOW - 1000);
    assert.strictEqual((await s.poll(stream)).at, NOW - 1000);
    for (const older of [
        live({ id: 3, description: 'Previous same tick', stream_id: 95, broadcast_id: 12 }, NOW - 1000),
        live({ id: 30, description: 'Older observed frame written later', stream_id: 95, broadcast_id: 12 }, NOW - 1800),
        null,
        live({ id: 31, description: 'Wrong stream', stream_id: 96, broadcast_id: 12 }),
        live({ id: 32, description: 'Wrong broadcast', stream_id: 95, broadcast_id: 11 }),
        live({ id: 33, description: 'Before part started', stream_id: 95, broadcast_id: 12 }, NOW - 5100),
    ]) {
        row = older;
        assert.strictEqual(await s.poll(stream), null);
        assert.strictEqual(s.snapshot(95).description, 'Current');
    }
    row = live({ id: 34, description: 'New after deletion', stream_id: 95, broadcast_id: 12 });
    assert.strictEqual((await s.poll(stream)).text, 'New after deletion');
    const nextBroadcast = { ...stream, broadcast_id: 99 };
    row = live({ id: 35, description: 'First frame of next broadcast', stream_id: 95, broadcast_id: 99 });
    assert.strictEqual(await s.poll(nextBroadcast), null, 'new broadcast baselines without announcing its first frame');
    assert.strictEqual(s.snapshot(95).description, 'First frame of next broadcast');
});

test('a superseded consent denial or error cannot erase a newer baseline, before or after the DB read', async () => {
    for (const phase of ['before','after']) for (const ending of ['denial','error'])
    for (const reset of ['forget','clear','optOut']) {
        const stream = { id: 96, is_live: true };
        const denied = deferred(), reached = deferred();
        let checks = 0, reads = 0, useDelayed = false;
        const hook = async () => {
            if (useDelayed && ++checks === (phase === 'before' ? 1 : 2)) {
                reached.resolve();
                return await denied.promise;
            }
            return false;
        };
        let row = live({ id: 1, description: 'Original' }, NOW - 2000);
        const s = S.createSceneMomentSource({ readLatest: async () => { reads++; return row; }, isOptedOut: hook, now: () => NOW });
        assert.strictEqual(await s.poll(stream), null);
        useDelayed = true;
        const stale = s.poll(stream);
        await reached.promise;
        assert.strictEqual(reads, phase === 'before' ? 1 : 2, phase);
        s[reset](96);
        if (reset === 'optOut') s.optIn(96);
        row = live({ id: 2, description: 'New generation baseline' }, NOW - 1000);
        useDelayed = false;
        assert.strictEqual(await s.poll(stream), null);
        if (ending === 'denial') denied.resolve(true);
        else denied.reject(new Error('fixture consent lookup failure'));
        assert.strictEqual(await stale, null, phase + ending + reset);
        assert.strictEqual(s.snapshot(96).description, 'New generation baseline', phase + ending + reset);
        row = live({ id: 3, description: 'New generation cue' });
        assert.strictEqual((await s.poll(stream)).text, 'New generation cue');
        assert.strictEqual(await s.poll(stream), null);
    }
});


// Load the real handoff with only dummy references. No filesystem mutations or service calls are possible.
// The dummy database keeps what another connection would see: the committed thumbnail_url and the
// status of each transaction id, the way PostgreSQL's pg_xact_status reports it.
//   outcome 'confirmed'      COMMIT acknowledged
//   'lost-committed'         committed, the acknowledgement lost
//   'late'                   the caller is told it failed while the COMMIT is still in flight; f.commitLate() lands it
//   'rolled-back'            definitely rolled back after the rename
//   'retry-refused'          a deadlock rolls the first attempt back; the SDK's retry finds the part gone and commits nothing
//   'unreadable'             outcome unknown and the status read fails or answers nothing
function handoffFixture({ outcome = 'confirmed', refusal = false, status } = {}) {
    const { readFileSync } = require('node:fs');
    const path = require('node:path');
    const vm = require('node:vm');
    const held = new Set(['private/ref-A']);
    const part = { id: 1, user_id: 2, broadcast_id: 3, ai_derivation_enabled: 1, ai_derivation_generation: 4 };
    const reference = { staging: 'private', tempPath: 'private/ref-A', dir: 'published', file: 'ref-A', url: '/reference/A' };
    const committed = { thumbnail_url: null };
    const states = new Map();
    let moves = 0, checks = 0, attempt = 0, xid = 700, pending = null, late = null;
    const fakeFs = {
        renameSync(from, to) {
            assert.ok(held.delete(from), 'only the existing dummy reference can move');
            held.add(to);
            moves++;
        },
        rmSync(name) {
            if (name === reference.staging) held.delete(reference.tempPath);
            else held.delete(name);
        },
    };
    const db = {
        async tx(fn) {
            for (;;) {
                attempt++;
                const id = String(++xid);
                pending = null;
                states.set(id, 'in progress');
                db.current = id;
                await fn();
                db.current = null;
                if (outcome === 'retry-refused' && attempt === 1) { states.set(id, 'aborted'); continue; }
                if (outcome === 'rolled-back') { states.set(id, 'aborted'); throw Error('dummy rollback'); }
                if (outcome === 'late') {
                    late = () => { states.set(id, 'committed'); if (pending) committed.thumbnail_url = pending; };
                    throw Error('dummy commit outcome unknown');
                }
                states.set(id, 'committed');
                if (pending) committed.thumbnail_url = pending;
                if (outcome !== 'confirmed' && outcome !== 'retry-refused') throw Error('dummy write acknowledgment unavailable');
                return;
            }
        },
        async lockCurrentSceneStream() { return outcome === 'retry-refused' && attempt > 1 ? null : part; },
        async setStreamMemoryThumbnail(id, url) {
            if (refusal) return { changes: 0 };
            pending = url;
            return { changes: 1 };
        },
        async get(sql, params) {
            if (/pg_current_xact_id\(\)/.test(sql)) {
                assert.ok(db.current, 'the transaction id is read inside the handoff transaction');
                return { xid: db.current };
            }
            assert.strictEqual(db.current, null, 'settlement reads run after the handoff returned');
            checks++;
            if (/pg_xact_status/.test(sql)) {
                if (outcome === 'unreadable') { if (status === 'throw') throw Error('dummy read deadline'); return status; }
                return { state: states.get(String(params[0])) ?? null };
            }
            // Any other read sees only committed data: a late COMMIT is not visible yet.
            if (/thumbnail_url/.test(sql)) return { ...committed };
            throw Error('unexpected dummy read: ' + sql);
        },
    };
    const fakeRequire = name => {
        if (name === 'fs') return fakeFs;
        if (name === 'path') return path.posix;
        if (name === '../db/database') return db;
        if (name === '../paths') return { dir: () => 'unused' };
        if (name === '../utils/limit') return () => undefined;
        if (['./ai-analysis', '../labels', '../streaming/auto-title-sources', './viewers/scene-moments', './stream-vision', './frame-visibility'].includes(name)) {
            return Object.freeze({});
        }
        throw Error('Only dummy dependencies are allowed in this fixture');
    };
    const filename = require.resolve('../server/ai/stream-memory-job');
    const publish = vm.runInNewContext(readFileSync(filename, 'utf8') + '\n_publishMomentFrame',
        { require: fakeRequire, console: { warn() {} }, module: { exports: {} } }, { filename });
    return {
        moves: () => moves, checks: () => checks, commitLate: () => late(), named: () => committed.thumbnail_url,
        remains: () => held.has('published/ref-A'), staged: () => held.has(reference.tempPath),
        run: () => publish(reference, part, part, 5),
    };
}

test('unknown handoff, late commit: the JPEG stays until the transaction is settled', async () => {
    const f = handoffFixture({ outcome: 'late' });
    assert.strictEqual(await f.run(), false, 'not reported as committed while the outcome is unknown');
    assert.strictEqual(f.named(), null, 'a reader still sees the old row');
    assert.strictEqual(f.remains(), true, 'an in-progress transaction keeps the JPEG it may name');
    f.commitLate();
    assert.strictEqual(f.named(), '/reference/A', 'the late COMMIT names the frame');
    assert.strictEqual(f.remains(), true, 'and the frame it names exists');
    assert.strictEqual(f.moves(), 1);
    assert.strictEqual(f.staged(), false, 'private staging is always removed');
});

test('thumbnail handoff removes the JPEG only on a definite rollback', async () => {
    for (const [description, options, result, keeps] of [
        ['acknowledged commit', { outcome: 'confirmed' }, true, true],
        ['committed, acknowledgement lost', { outcome: 'lost-committed' }, true, true],
        ['rolled back after the rename', { outcome: 'rolled-back' }, false, false],
        ['retried after a rollback, retry commits nothing', { outcome: 'retry-refused' }, false, false],
        ['status read fails', { outcome: 'unreadable', status: 'throw' }, false, true],
        ['status read answers nothing', { outcome: 'unreadable', status: undefined }, false, true],
        ['status unknown (null)', { outcome: 'unreadable', status: { state: null } }, false, true],
        ['status not a settlement', { outcome: 'unreadable', status: { state: 42 } }, false, true],
    ]) {
        const f = handoffFixture(options);
        assert.strictEqual(await f.run(), result, description);
        assert.strictEqual(f.remains(), keeps, description);
        if (f.remains()) assert.ok(f.named() === '/reference/A' || options.outcome === 'unreadable', description + ': a kept JPEG is named or unsettled');
        else assert.strictEqual(f.named(), null, description + ': a removed JPEG is never named');
        assert.strictEqual(f.moves(), 1, description);
        assert.strictEqual(f.staged(), false, description);
        if (options.outcome === 'confirmed') assert.strictEqual(f.checks(), 0, 'a settled normal reply needs no settlement read');
    }
    const refused = handoffFixture({ refusal: true });
    assert.strictEqual(await refused.run(), false);
    assert.strictEqual(refused.moves(), 0, 'a refused handoff moves nothing');
    assert.strictEqual(refused.checks(), 0);
    assert.strictEqual(refused.staged(), false);
});

(async () => {
    for (const { name, fn } of tests) {
        try {
            await fn();
            console.log('  ✓', name);
        } catch (err) {
            failures++;
            console.log('  ✗', name, '\n    ', err && err.message ? err.message : err);
        }
    }
    if (failures) {
        console.log(`\n${failures} failed`);
        process.exitCode = 1;
    } else {
        console.log(`\n${tests.length} passed`);
    }
})();

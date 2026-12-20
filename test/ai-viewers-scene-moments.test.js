'use strict';
// AI viewers V2 scene-change vision moments (plan-ai-viewers-1219 §1): the first readable stream memory is a
// baseline; only visual content changes emit one vision/scene_change event. The change key ignores row ids and
// offsets, hearing-only speech suffixes, whitespace/case and tag order/duplicates; a description edit or tag
// membership add/remove emits once (combined changes emit once, reverting emits once). Description/tags are
// bounded, created_at is UTC/ISO with a nowMs fallback, and offline/failing/malformed inputs knock nothing over.
// State stays bounded and can be forgotten, cleared and snapshotted.
//   node test/ai-viewers-scene-moments.test.js
const assert = require('assert');
const S = require('../server/ai/viewers/scene-moments');

let failures = 0;
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('first poll records a baseline and returns null; the same row stays quiet', async () => {
    const row = { id: 11, description: 'A quiet forest clearing', tags: '["forest","night"]', offset_seconds: 30 };
    let reads = 0;
    const source = S.createSceneMomentSource({ readLatest: async (streamId) => { reads++; assert.strictEqual(streamId, 7); return row; } });
    assert.strictEqual(await source.poll({ id: 7, is_live: 1 }), null, 'first poll is only a baseline');
    assert.deepStrictEqual(source.snapshot(7), { id: '11', description: 'A quiet forest clearing', tags: ['forest', 'night'] });
    assert.strictEqual(source.size(), 1);
    assert.strictEqual(await source.poll({ id: 7, is_live: 1 }), null, 'unchanged same row is quiet');
    assert.strictEqual(await source.poll({ id: 7, is_live: 1 }), null);
    assert.strictEqual(reads, 3);
    assert.deepStrictEqual(source.snapshot(7), { id: '11', description: 'A quiet forest clearing', tags: ['forest', 'night'] });
});

test('description change emits one event with tags, visualChange and at; repeated rows stay quiet', async () => {
    let row = { id: 1, description: 'Menu screen', tags: '[]' };
    const source = S.createSceneMomentSource({ readLatest: async () => row, now: () => 999 });
    assert.strictEqual(await source.poll({ id: 4, is_live: 1 }), null);
    row = {
        id: 2,
        description: 'A boss enters the arena, health bar full',
        tags: '["boss fight","phase 2"]',
        created_at: '2026-12-19 21:15:30',
    };
    const event = await source.poll({ id: 4, is_live: 1 });
    assert.deepStrictEqual(event, {
        source: 'vision',
        kind: 'scene_change',
        text: 'A boss enters the arena, health bar full',
        tags: ['boss fight', 'phase 2'],
        visualChange: true,
        at: Date.UTC(2026, 11, 19, 21, 15, 30),
        streamId: 4,
    });
    assert.strictEqual(await source.poll({ id: 4, is_live: 1 }), null, 'the same new row does not repeat');
    row = { id: 3, description: 'A boss enters the arena, health bar full', tags: '["boss fight","phase 2"]', offset_seconds: 45 };
    assert.strictEqual(await source.poll({ id: 4, is_live: 1 }), null, 'a newer row with the same visual content stays quiet');
    assert.strictEqual(await source.poll({ id: 4, is_live: 1 }), null);
    assert.deepStrictEqual(source.snapshot(4).tags, ['boss fight', 'phase 2']);
});

test('baseline and repeated new memory row ids with identical visual content stay quiet', async () => {
    const rows = [
        { id: 1, description: 'Opening shot', tags: null, offset_seconds: 0 },
        { id: 2, description: 'Opening shot', tags: null, offset_seconds: 10 },
        { id: 3, description: 'Opening shot', tags: null, offset_seconds: 20 },
        { id: 4, description: '  opening    shot  ', tags: '[]', offset_seconds: 30 },
    ];
    let index = 0;
    const source = S.createSceneMomentSource({ readLatest: async () => rows[Math.min(index++, rows.length - 1)], now: () => 50 });
    for (let i = 0; i < rows.length; i++) {
        assert.strictEqual(await source.poll({ id: 5, is_live: true }), null, `row ${i} is quiet`);
    }
    assert.strictEqual(await source.poll({ id: 5, is_live: true }), null, 'offsets/heard/ids never count as visual changes');
});

test('a tags-only membership change emits once; tag reordering and duplicate tags stay quiet', async () => {
    let row = { id: 10, description: 'Player stands near a door', tags: '["door"]' };
    const source = S.createSceneMomentSource({ readLatest: async () => row, now: () => 123456 });
    assert.strictEqual(await source.poll({ id: 3, is_live: 1 }), null);
    row = { id: 10, description: 'Player stands near a door', tags: '["door"]' };
    assert.strictEqual(await source.poll({ id: 3, is_live: 1 }), null, 'same tags stay quiet');
    row = { id: 11, description: 'Player stands near a door', tags: '["door","door"," door "]' };
    assert.strictEqual(await source.poll({ id: 3, is_live: 1 }), null, 'duplicate tags are not a scene change');
    row = { id: 10, description: 'Player stands near a door', tags: '["door","locked"]' };
    const event = await source.poll({ id: 3, is_live: 1 });
    assert.deepStrictEqual(event, {
        source: 'vision',
        kind: 'scene_change',
        text: 'Player stands near a door',
        tags: ['door', 'locked'],
        visualChange: true,
        at: 123456,
        streamId: 3,
    });
    assert.strictEqual(await source.poll({ id: 3, is_live: 1 }), null, 'unchanged after the tags update is quiet');
    row = { id: 12, description: 'Player stands near a door', tags: '["locked","door"]' };
    assert.strictEqual(await source.poll({ id: 3, is_live: 1 }), null, 'tag reordering is quiet');
    row = { id: 13, description: 'Player stands near a door', tags: '["locked","door","locked"]' };
    assert.strictEqual(await source.poll({ id: 3, is_live: 1 }), null, 'reordered duplicates are quiet');
    row = { id: 14, description: 'Player stands near a door', tags: '["locked"]' };
    const removed = await source.poll({ id: 3, is_live: 1 });
    assert.deepStrictEqual(removed.tags, ['locked'], 'removing a tag emits once with the remaining tags');
    assert.strictEqual(removed.text, 'Player stands near a door');
    assert.strictEqual(await source.poll({ id: 3, is_live: 1 }), null);
    row = { id: 15, description: 'Player stands near a door', tags: '[]' };
    const removedLast = await source.poll({ id: 3, is_live: 1 });
    assert.deepStrictEqual(removedLast.tags, [], 'removing the last tag still emits while the description exists');
    assert.strictEqual(await source.poll({ id: 3, is_live: 1 }), null);
});

test('an actual description edit emits once; blank text and no tags is quiet', async () => {
    let row = { id: 1, description: 'Opening shot', tags: null };
    const source = S.createSceneMomentSource({ readLatest: async () => row, now: () => 50 });
    assert.strictEqual(await source.poll({ id: 5, is_live: true }), null);
    row = { id: 2, description: 'Opening shot', tags: null };
    assert.strictEqual(await source.poll({ id: 5, is_live: true }), null, 'a new id alone is quiet');
    row = { id: 3, description: 'Opening shot, camera pans', tags: null };
    const event = await source.poll({ id: 5, is_live: true });
    assert.strictEqual(event.text, 'Opening shot, camera pans');
    assert.strictEqual(event.visualChange, true);
    row = { id: 4, description: 'Opening shot, camera pans', tags: null };
    assert.strictEqual(await source.poll({ id: 5, is_live: true }), null, 'repeated rows with the new visual stay quiet');
    row = { id: 5, description: '   ', tags: '[]' };
    assert.strictEqual(await source.poll({ id: 5, is_live: true }), null, 'nothing to say and no tags is quiet');
    assert.deepStrictEqual(source.snapshot(5), { id: '5', description: '', tags: [] }, 'state still follows the latest memory');
    row = { id: 6, description: 'Back to gameplay', tags: '[]' };
    assert.strictEqual((await source.poll({ id: 5, is_live: true })).text, 'Back to gameplay');
});

test('reverting to an earlier visual value is a new change and emits once', async () => {
    let row = { id: 1, description: 'Menu screen', tags: '["menu"]' };
    const source = S.createSceneMomentSource({ readLatest: async () => row, now: () => 70 });
    assert.strictEqual(await source.poll({ id: 17, is_live: 1 }), null);
    row = { id: 2, description: 'Gameplay explosion', tags: '["menu","action"]' };
    const first = await source.poll({ id: 17, is_live: 1 });
    assert.strictEqual(first.text, 'Gameplay explosion');
    assert.deepStrictEqual(first.tags, ['menu', 'action']);
    row = { id: 3, description: 'Menu screen', tags: '["menu"]' };
    const reverted = await source.poll({ id: 17, is_live: 1 });
    assert.strictEqual(reverted.text, 'Menu screen');
    assert.deepStrictEqual(reverted.tags, ['menu']);
    assert.strictEqual(await source.poll({ id: 17, is_live: 1 }), null, 'the reverted value is not repeated');
});

test('the trailing " — heard: ..." suffix is stripped and speech-only updates with new ids stay quiet', async () => {
    let row = { id: 1, description: 'A dragon lands on the roof — heard: ora eres muy fuerte amigo', tags: null };
    const source = S.createSceneMomentSource({ readLatest: async () => row, now: () => 77 });
    assert.strictEqual(await source.poll({ id: 6, is_live: 1 }), null);
    assert.deepStrictEqual(source.snapshot(6), { id: '1', description: 'A dragon lands on the roof', tags: [] });
    row = { id: 1, description: 'A dragon lands on the roof — heard: different raw speech', tags: null };
    assert.strictEqual(await source.poll({ id: 6, is_live: 1 }), null, 'only the raw heard clause changed');
    row = { id: 2, description: 'A dragon lands on the roof — heard: ya llego', tags: null, offset_seconds: 80 };
    assert.strictEqual(await source.poll({ id: 6, is_live: 1 }), null, 'new row id plus a changed heard suffix is still quiet');
    row = { id: 3, description: 'A dragon lands on the roof', tags: null };
    assert.strictEqual(await source.poll({ id: 6, is_live: 1 }), null, 'dropping the heard suffix is still the same visual');
    row = { id: 4, description: '  a   DRAGON lands on the roof  — heard: still talking ', tags: null };
    assert.strictEqual(await source.poll({ id: 6, is_live: 1 }), null, 'case/whitespace/heard-only changes are quiet');
    row = { id: 5, description: 'The dragon takes off — heard: ya se fue', tags: null };
    const event = await source.poll({ id: 6, is_live: 1 });
    assert.strictEqual(event.text, 'The dragon takes off');
    assert.strictEqual(S.cleanDescription('Line one\n\t — heard: blah\nmore ignored'), 'Line one');
});

test('descriptions collapse whitespace and clip to 300 chars; tags are bounded to 6 clipped tags', async () => {
    const long = `${'word '.repeat(100)}\n\t  end`;
    let row = { id: 1, description: 'level\n\t\t  one   start', tags: null };
    const source = S.createSceneMomentSource({ readLatest: async () => row, now: () => 9 });
    assert.strictEqual(await source.poll({ id: 8, is_live: 1 }), null);
    row = {
        id: 2,
        description: long,
        tags: JSON.stringify([
            '  tag   one  ',
            ` ${'x'.repeat(120)} `,
            'three', 'four', 'five', 'six', 'seven', 'eight',
        ]),
    };
    const event = await source.poll({ id: 8, is_live: 1 });
    assert.ok(event.text.length <= S.SCENE_TEXT_MAX);
    assert.strictEqual(event.text, long.replace(/\s+/g, ' ').trim().slice(0, 300).trim());
    assert.strictEqual(S.cleanDescription('a'.repeat(400)).length, 300);
    assert.strictEqual(S.cleanDescription('a'.repeat(400)), 'a'.repeat(300));
    assert.strictEqual(event.tags.length, 6);
    assert.deepStrictEqual(event.tags.slice(0, 2), ['tag one', 'x'.repeat(60)]);
    assert.deepStrictEqual(event.tags.slice(2), ['three', 'four', 'five', 'six']);
    assert.ok(event.tags.every((t) => t.length <= 60));

    // Native arrays are accepted too, and blank/non-string entries are dropped.
    assert.deepStrictEqual(S.cleanTags([' a ', '', null, { nope: true }, 42]), ['a', '42']);
});

test('duplicate tags are deduped and do not consume the six-tag bound', () => {
    assert.deepStrictEqual(
        S.cleanTags(['a', 'a', 'b', 'b', 'a', 'c', 'c', 'd', 'e', 'f', 'g']),
        ['a', 'b', 'c', 'd', 'e', 'f'],
        'six unique tags fill the bound; later distinct tags are dropped'
    );
    assert.deepStrictEqual(S.cleanTags(['x', 'x', 'x']), ['x']);
    const clipped = S.cleanTags([`${'y'.repeat(90)}`, `${'y'.repeat(90)}`]);
    assert.deepStrictEqual(clipped, ['y'.repeat(60)]);
});

test('invalid tags JSON is treated as no tags without throwing', async () => {
    let row = { id: 1, description: 'Start', tags: 'not json' };
    const source = S.createSceneMomentSource({ readLatest: async () => row, now: () => 20 });
    assert.strictEqual(await source.poll({ id: 12, is_live: 1 }), null);
    assert.deepStrictEqual(source.snapshot(12), { id: '1', description: 'Start', tags: [] });
    for (const bad of ['{broken', '{"a":1}', '{bad', 42, { x: 1 }, [null, {}]]) {
        assert.deepStrictEqual(S.cleanTags(bad), [], `bad tags ${String(bad)}`);
    }
    row = { id: 2, description: 'Changed after bad tags', tags: '{broken' };
    const event = await source.poll({ id: 12, is_live: 1 });
    assert.ok(event, 'changed description still emits');
    assert.deepStrictEqual(event.tags, []);
    assert.deepStrictEqual(source.snapshot(12).tags, []);
});

test('created_at accepts UTC SQL and ISO stamps; unparseable or missing falls back to nowMs', async () => {
    const cases = [
        [{ id: 2, description: 'a', created_at: '2026-12-19 21:15:30' }, Date.UTC(2026, 11, 19, 21, 15, 30)],
        [{ id: 3, description: 'a', created_at: '2026-12-19T21:15:30.250Z' }, Date.UTC(2026, 11, 19, 21, 15, 30, 250)],
        [{ id: 4, description: 'a', created_at: '2026-12-19T22:15:30+01:00' }, Date.UTC(2026, 11, 19, 21, 15, 30)],
        [{ id: 5, description: 'a', created_at: 'not a date' }, 5555],
        [{ id: 6, description: 'a' }, 5555],
    ];
    const reads = new Map();
    const source = S.createSceneMomentSource({
        readLatest: async (streamId) => {
            const n = reads.get(streamId) || 0;
            reads.set(streamId, n + 1);
            return n === 0 ? { id: 1, description: 'baseline', tags: null } : cases[streamId - 1][0];
        },
        now: () => 4444,
    });
    for (let i = 0; i < cases.length; i++) {
        const streamId = i + 1;
        assert.strictEqual(await source.poll({ id: streamId, is_live: 1 }), null, `baseline ${i}`);
        const event = await source.poll({ id: streamId, is_live: 1 }, { nowMs: 5555 });
        assert.strictEqual(event.at, cases[i][1], `case ${i}`);
    }
    assert.strictEqual(S.parseCreatedAt('garbage'), null);
    assert.strictEqual(S.parseCreatedAt(''), null);
    assert.strictEqual(S.parseCreatedAt(null), null);
    assert.strictEqual(S.parseCreatedAt('2026-12-19 21:15:30'), Date.UTC(2026, 11, 19, 21, 15, 30));
});

test('null/missing-id streams and offline streams are quiet and never read', async () => {
    let reads = 0;
    const source = S.createSceneMomentSource({
        readLatest: async () => { reads++; return { id: 1, description: 'scene', tags: null }; },
    });
    for (const bad of [null, undefined, {}, { id: null }, { id: undefined }, { id: '   ' }, 'stream-7']) {
        assert.strictEqual(await source.poll(bad), null);
    }
    assert.strictEqual(await source.poll({ id: 9, is_live: false }), null);
    assert.strictEqual(await source.poll({ id: 9, is_live: 0 }), null);
    assert.strictEqual(reads, 0);
    assert.strictEqual(source.size(), 0);

    // Offline after a baseline is quiet, does not read, and does not disturb the last visual state.
    let live = true;
    const after = S.createSceneMomentSource({
        readLatest: async () => {
            reads++;
            return live
                ? { id: reads === 1 ? 1 : 2, description: reads === 1 ? 'scene' : 'different scene', tags: null }
                : { id: 9, description: 'offline noise', tags: null };
        },
        now: () => 1,
    });
    assert.strictEqual(await after.poll({ id: 9, is_live: true }), null, 'baseline');
    live = false;
    assert.strictEqual(await after.poll({ id: 9, is_live: false }), null, 'offline is quiet');
    assert.strictEqual(await after.poll({ id: 9, is_live: 0 }), null, 'offline 0 is quiet');
    assert.strictEqual(reads, 1, 'offline streams are never read');
    live = true;
    assert.strictEqual((await after.poll({ id: 9, is_live: true })).text, 'different scene', 'offline did not reset state');
});

test('read failures and malformed rows are quiet without throwing and keep the last good state', async () => {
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
    mode = { id: 1, description: 'First real scene', tags: null };
    assert.strictEqual(await source.poll({ id: 20, is_live: 1 }), null, 'first readable row after failures is the baseline');
    mode = 'throw';
    assert.strictEqual(await source.poll({ id: 20, is_live: 1 }), null, 'failure after baseline is quiet');
    assert.deepStrictEqual(source.snapshot(20), { id: '1', description: 'First real scene', tags: [] });
    mode = { id: 1, description: 'First real scene', tags: null };
    assert.strictEqual(await source.poll({ id: 20, is_live: 1 }), null, 'failure did not force a repeat');
    mode = { id: 2, description: 'Second scene', tags: null };
    assert.strictEqual((await source.poll({ id: 20, is_live: 1 })).text, 'Second scene');
    mode = { id: 3, description: 'Third scene', tags: null };
    const withBadOptions = await source.poll({ id: 20, is_live: 1 }, null);
    assert.strictEqual(withBadOptions.text, 'Third scene', 'malformed poll options do not throw');
    assert.strictEqual(withBadOptions.at, 101);
});

test('state is bounded to maxStreams, forgetting the least recently seen stream; forget/clear/snapshot work', async () => {
    const rows = new Map();
    const source = S.createSceneMomentSource({
        readLatest: async (streamId) => rows.get(streamId) || { id: streamId, description: `scene ${streamId}`, tags: null },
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

    const defaults = S.createSceneMomentSource({ readLatest: async (id) => ({ id, description: `s${id}`, tags: null }) });
    for (let id = 1; id <= S.SCENE_MAX_STREAMS + 1; id++) assert.strictEqual(await defaults.poll({ id, is_live: 1 }), null);
    assert.strictEqual(S.SCENE_MAX_STREAMS, 200);
    assert.strictEqual(defaults.size(), 200);
    assert.strictEqual(defaults.snapshot(1), null);
    assert.ok(defaults.snapshot(2));
    assert.ok(defaults.snapshot(201));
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

'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { buildDailyReel } = require('../server/recap/daily-reel');

const day = '2026-12-18';
const stream = { id: 101, title: 'Synthetic recap', started_at: day + 'T10:00:00Z' };
function reel(durations, ids = []) {
    return buildDailyReel([{ stream, clips: durations.map((duration_seconds, i) => ({
        id: ids[i] ?? i + 1, duration_seconds, view_count: durations.length - i, start_seconds: i,
    })) }], day);
}

const exact = [25.01, 49.44, 54.84, 50.71];
for (const [label, durations, ids, total] of [
    ['decimal boundary, numbers', exact, [1, 2, 3, 4], 180],
    ['decimal boundary, strings', exact.map(String), [1, 2, 3, 4], 180],
    ['whole sum just below the cap despite independent display rounding',
        [25.0100006, 49.4400006, 54.8399996, 50.7099991], [1, 2, 3, 4], 179.9999999],
    ['a true positive margin above the cap', [25.01, 49.44, 54.84, 50.7100001], [1, 2, 3], 129.29],
    ['equal at the small positive floor, including exponent form', [179.9999995, 5e-7], [1, 2], 180],
    ['mathematical equality despite binary running-sum drift', [0.02, 128.58, 51.4], [1, 2, 3], 180],
    ['a supplied decimal just over the cap is not rounded to equality', ['180.0000000000000001', 30], [2], 30],
    ['numeric and textual exponent durations sum exactly', [30, '1.500e+2'], [1, 2], 180],
    ['clip below the existing display floor stays out', [180, 1e-8], [1], 180],
    ['ordinary fractional caps', Array(12).fill(15.49), Array.from({ length: 11 }, (_, i) => i + 1), 170.39],
    ['millisecond fractions', Array(12).fill(15.0004), Array.from({ length: 11 }, (_, i) => i + 1), 165.0044],
    ['sub-microsecond fractions in the aggregate', Array(12).fill(15.0000004),
        Array.from({ length: 11 }, (_, i) => i + 1), 165.0000044],
    ['unchanged clip-count cap', Array(13).fill(10), Array.from({ length: 12 }, (_, i) => i + 1), 120],
    ['skip overweight clips before accepting a later fit', [100, 90, 79.9999999], [1, 3], 179.9999999],
    ['invalid and individually over-limit values are skipped', [0, -1, 'bad', '1e400', 180.0000001, 30], [6], 30],
]) {
    test(label, () => {
        const built = reel(durations);
        assert.deepEqual(built.clips.map((c) => c.clip_id), ids);
        assert.equal(built.clip_count, ids.length);
        assert.equal(built.total_duration_seconds, total);
        assert.equal(JSON.parse(JSON.stringify(built)).total_duration_seconds, total);
    });
}

test('individual clip duration presentation remains at microsecond precision', () => {
    const built = reel([25.0100006, 49.4400006, 54.8399996, 50.7099991]);
    assert.deepEqual(built.clips.map((c) => c.duration_seconds), [25.010001, 49.440001, 54.84, 50.709999]);
    assert.ok(built.clips.every((c) => !Object.keys(c).some((key) => key.startsWith('_'))));
});

test('deduplication uses the same clip ID before adding duration', () => {
    const built = reel([60, 60, 60, 5], [1, '1', 3, 4]);
    assert.deepEqual(built.clips.map((c) => c.clip_id), [1, 3, 4]);
    assert.equal(built.total_duration_seconds, 125);
});

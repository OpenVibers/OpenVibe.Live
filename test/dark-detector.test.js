'use strict';
// "Very dark" means nothing in the picture is lit (12-15, the owner on Go Live: "dark detector is too sensitive and
// imprecise": his dim room, with his face and a lit wall plainly visible, averaged under 28 and was called very dark).
// _bcLightOf judges a frame by its average and its brightest tenth and twentieth (the same rule as openvibe-shared 4.441.0's
// OVCapture.light); frames are 32 x 18 like the detector's.
//   node test/dark-detector.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const src = fs.readFileSync(path.join(__dirname, '../public/js/broadcast.js'), 'utf8');
const start = src.indexOf('function _bcLumaStats(');
const end = src.indexOf('/* What the camera did while live', start);
assert.ok(start > 0 && end > start, 'the rule is there');
const ctx = {};
vm.runInNewContext(src.slice(start, end) + '\nthis.stats = _bcLumaStats; this.lightOf = _bcLightOf;', ctx);

// A 32 x 18 frame (576 pixels) from shares of grey levels: [[share, level], …].
const frame = (parts) => {
    const px = [];
    parts.forEach(([share, level]) => { const n = Math.round(share * 576); for (let i = 0; i < n; i++) px.push(level, level, level, 255); });
    return ctx.stats(px);
};
// His frame: most of the room at 15, a lit wall strip and his face (about an eighth of the picture) at 80-140.
const his = frame([[0.82, 14], [0.08, 40], [0.06, 85], [0.04, 130]]);
assert.ok(his.mean < 28, `it averages under the old line (${his.mean.toFixed(1)})`);
assert.strictEqual(ctx.lightOf(his), 'ok', 'a dim room with a lit face and wall is fine');
// His second frame ("still way too sensitive"): dimmer still, his face (about a twentieth of the picture) plainly visible.
const second = frame([[0.84, 12], [0.1, 30], [0.06, 75]]);
assert.ok(second.mean < 20, `darker than the first (${second.mean.toFixed(1)})`);
assert.strictEqual(ctx.lightOf(second), 'ok', 'a face you can see is enough');
// A dark room: everything dim, a faint glow in a corner.
assert.strictEqual(ctx.lightOf(frame([[0.92, 9], [0.08, 30]])), 'dark', 'nothing lit: very dark');
// A covered lens.
assert.strictEqual(ctx.lightOf(frame([[1, 3]])), 'black');
assert.strictEqual(ctx.lightOf(frame([[0.97, 2], [0.03, 40]])), 'black', 'a speck of light in a black picture is still black');
// A normal picture.
assert.strictEqual(ctx.lightOf(frame([[0.5, 60], [0.5, 150]])), 'ok');
// An average alone (an older reading) keeps a stricter line than before.
assert.strictEqual(ctx.lightOf(18), 'dark');
assert.strictEqual(ctx.lightOf(22), 'ok');
assert.strictEqual(ctx.lightOf(null), 'ok', 'nothing known is never dark');
// Firefox and Safari (no ImageCapture) read the frame from the page's own video of the camera, not the average alone;
// a frame that said fine is believed for a minute.
assert.ok(/if \(typeof ImageCapture === 'undefined'\) \{[\s\S]{0,400}getVideoTracks\(\)\.includes\(track\)[\s\S]{0,700}_bcLumaStats/.test(src), 'no ImageCapture: the page\'s own video of the camera');
assert.ok(/ss\._lightOkUntil = Date\.now\(\) \+ 60000;/.test(src) && /Date\.now\(\) < \(ss\._lightOkUntil \|\| 0\)\) state = 'ok';/.test(src), 'believed for a minute');
console.log('dark detector: a dim room with something lit is fine; very dark only when nothing is lit');

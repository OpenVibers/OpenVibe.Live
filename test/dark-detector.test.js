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

// A 64 x 36 frame (2304 pixels, the sample the studio reads since 12-20) from shares of grey levels: [[share, level], …].
const frame = (parts) => {
    const px = [];
    parts.forEach(([share, level]) => { const n = Math.round(share * 2304); for (let i = 0; i < n; i++) px.push(level, level, level, 255); });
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
// 12-20 (the owner: "the black detection is bad and in the way … same with dark detection in general"): his studio's own
// readings that evening (production cam ev=light). "Black" at an average of 7, brightest tenth 10, while his face showed;
// "dark" at 9-18 (brightest tenth 14-30) through a night walk. All of them are fine now.
assert.strictEqual(ctx.lightOf({ mean: 7, p90: 10, p95: 11, p99: 14 }), 'ok', 'his dim face, once called only black');
assert.strictEqual(ctx.lightOf({ mean: 9, p90: 14, p95: 18, p99: 40 }), 'ok', 'a night street, once called very dark');
assert.strictEqual(ctx.lightOf({ mean: 16, p90: 28, p95: 34, p99: 60 }), 'ok', 'a face lit by a phone');
assert.strictEqual(ctx.lightOf(frame([[0.92, 9], [0.08, 30]])), 'ok', 'a dim room with a faint glow is a picture');
// Very dark: almost nothing in the picture.
assert.strictEqual(ctx.lightOf(frame([[0.96, 4], [0.04, 10]])), 'dark', 'nothing lit: very dark');
// A covered lens.
assert.strictEqual(ctx.lightOf(frame([[1, 3]])), 'black');
assert.strictEqual(ctx.lightOf(frame([[1, 1]])), 'black');
assert.strictEqual(ctx.lightOf(frame([[0.97, 2], [0.03, 40]])), 'dark', 'a light anywhere in the picture is not black (12-20): very dark');
// A normal picture.
assert.strictEqual(ctx.lightOf(frame([[0.5, 60], [0.5, 150]])), 'ok');
// An average alone (an older reading).
assert.strictEqual(ctx.lightOf(5), 'dark');
assert.strictEqual(ctx.lightOf(2), 'black');
assert.strictEqual(ctx.lightOf(18), 'ok', 'an average of 18 is a picture (12-20)');
assert.strictEqual(ctx.lightOf(null), 'ok', 'nothing known is never dark');
// Firefox and Safari (no ImageCapture) read the frame from the page's own video of the camera, not the average alone;
// a frame that said fine is believed for a minute.
assert.ok(/if \(typeof ImageCapture === 'undefined'\) \{[\s\S]{0,400}getVideoTracks\(\)\.includes\(track\)[\s\S]{0,700}_bcLumaStats/.test(src), 'no ImageCapture: the page\'s own video of the camera');
// 12-20 review of #1626: the frame's own word decides (a dark frame is never said as black), an unknown frame clears a
// standing note instead of keeping it, a note put away comes back once its time is up, and the pre-live check says
// nothing without a frame.
assert.ok(/state = _bcLightOf\(seen\);/.test(src), 'the frame decides black or dark');
assert.ok(/if \(seen == null\) \{\s*if \(!standing\) return;\s*state = 'ok';/.test(src), 'an unknown clears a standing note');
assert.ok(/!changed && \(state === 'black' \|\| state === 'dark'\)[^\n]*!document\.getElementById\('bc-light-note'\)\) \{\s*_showBroadcastLightNote\(state, screen\);/.test(src), 'a put-away note comes back while it is still true');
const ws = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'broadcast-workspace.js'), 'utf8');
assert.ok(/if \(seen == null\) return;\s*if \(_bcLightOf\(seen\) === 'ok'\) \{ _glPvLight\(stream\); return; \}\s*d = \{ \.\.\.d, state: _bcLightOf\(seen\) \};/.test(ws), 'pre-live: no frame, no warning; the frame decides');
const bcss = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'broadcast.css'), 'utf8');
assert.ok(/#bc-light-note \{ flex-wrap/.test(bcss) && !/\n\.bc-light-note \{ flex-wrap/.test(bcss), 'the chip rules touch only the light note (the recording offer shares the class)');
const scss = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'style.css'), 'utf8');
assert.ok(/\.camera-paused-note\.camera-dark-note \{[^}]*pointer-events: none/.test(scss), "the viewers' pill never takes the DVR bar's input");
const fcss = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'features', 'broadcast.css'), 'utf8');
assert.ok(/bcs-chat-peek \.chat-messages > \* \{ animation-play-state: paused; opacity: 1 !important; \}/.test(fcss), 'a peek pauses the age, never restarts it');
assert.ok(/ss\._lightOkUntil = Date\.now\(\) \+ 60000;/.test(src) && /Date\.now\(\) < \(ss\._lightOkUntil \|\| 0\)\) state = 'ok';/.test(src), 'believed for a minute');
console.log('dark detector: a dim room with something lit is fine; very dark only when nothing is lit');

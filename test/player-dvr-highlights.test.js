'use strict';
/**
 * The live DVR highlights track (plan-dvr §4/§5): snapshot markers map from the recording object to the bar's stream
 * time, draw as ticks, and the previous/next moment controls skip between watchable highlights without landing in a gap
 * or the pending tail.
 *
 *   node test/player-dvr-highlights.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'public/js/stream-player.js'), 'utf8');
function extract(name) {
    const m = new RegExp('(?:async )?function ' + name + '\\(').exec(src);
    assert.ok(m, `${name}() must exist`);
    let i = m.index + m[0].length;
    for (let parens = 1; parens; i++) { if (src[i] === '(') parens++; else if (src[i] === ')') parens--; }
    i = src.indexOf('{', i);
    for (let depth = 0; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(m.index, i + 1); }
    }
    throw new Error(`unbalanced ${name}`);
}

function node() {
    return {
        style: {}, children: [], firstChild: null, className: '', attrs: {},
        setAttribute(k, v) { this.attrs[k] = v; },
        appendChild(n) { this.children.push(n); if (!this.firstChild) this.firstChild = n; },
        removeChild(n) { const i = this.children.indexOf(n); if (i >= 0) this.children.splice(i, 1); this.firstChild = this.children[0] || null; },
    };
}
const els = {
    'video-element': { currentTime: 0 },
    'dvr-progress-bar': null,
    'dvr-progress-markers': null,
    'dvr-prev-marker': { hidden: true, disabled: true, title: '', onclick: null },
    'dvr-next-marker': { hidden: true, disabled: true, title: '', onclick: null },
};
const seeked = [];
const ctx = {
    Math, Number, document: {
        getElementById: (id) => els[id] || null,
        createElement: () => node(),
    },
    OVDvrTime: require('../public/js/dvr-time.js'),
    getLiveStreamElapsedSeconds: () => 0,
    _dvrSeekBar: (barSec) => seeked.push(Math.round(barSec * 1000) / 1000),
};
vm.createContext(ctx);
vm.runInContext(['_dvrFmtTime', '_dvrRecorded', '_dvrLiveEdge', '_dvrModel', '_dvrSpan', '_dvrGapAt', '_dvrMarkerRows', '_dvrMarkerNav', '_dvrStepMarker', '_dvrMarkersPaint'].map(extract).join('\n'), ctx);
vm.runInContext(src.slice(src.indexOf('const _DVR_GAP_WORDS'), src.indexOf('\n', src.indexOf('const _DVR_GAP_WORDS')) + 1), ctx);
const set = (state) => vm.runInContext('var dvrState = ' + JSON.stringify({
    active: true, isLive: true, seekable: true, earlier: [], activeAt: null, playingPart: null,
    duration: 300, recorded: 300, gap: null, gaps: null, markers: null, _mr: null,
    ...state,
}) + ';', ctx);

// One recording object starting 10 s into the stream, with a gap and a marker in it / beyond the playable edge.
const part1 = { vodId: 6025, at: 2, end: 9, src: 'https://media.test/p1', hls: true };
const markers = [
    { at_ms: 250000, kind: 'highlight', label: 'Laugh' },
    { at_ms: 50000, kind: 'chapter', label: 'Intro' },
    { at_ms: 125000, kind: 'highlight', label: 'In gap' },
    { at_ms: 1000000, kind: 'highlight', label: 'Future' },
];
set({ earlier: [part1], activeAt: 10, duration: 300, recorded: 300, markers, gaps: [{ from: 120000, to: 150000, reason: 'restart' }] });
let rows = vm.runInContext('_dvrMarkerRows(_dvrModel())', ctx);
assert.strictEqual(JSON.stringify(rows.map((r) => r.label)), JSON.stringify(['Intro', 'Laugh']), 'watchable markers map to stream time, sorted, skipping gaps and beyond the edge');
assert.strictEqual(rows[0].streamSec, 60, 'recording object elapsed 50 s starts at activeAt 10 s → stream second 60');
assert.strictEqual(rows[1].streamSec, 260);
assert.ok(rows[0].fraction > 0 && rows[0].fraction < rows[1].fraction);

// Live edge: next is disabled, previous lands on the last highlight.
els['video-element'].currentTime = 0;
let nav = vm.runInContext('_dvrMarkerNav(_dvrModel(), _dvrMarkerRows(_dvrModel()))', ctx);
assert.strictEqual(nav.next, null);
assert.strictEqual(nav.prev.label, 'Laugh');
assert.strictEqual(vm.runInContext('_dvrStepMarker(1)', ctx), false, 'nothing ahead of the live edge');
assert.strictEqual(seeked.length, 0);
assert.strictEqual(vm.runInContext('_dvrStepMarker(-1)', ctx), true);
assert.deepStrictEqual(seeked.pop(), 258, 'previous from live seeks the latest highlight in the recording time (260 - bar start 2)');

// Rewound between highlights: previous and next step around the playhead.
set({ isLive: false, playingPart: null, earlier: [part1], activeAt: 10, duration: 300, recorded: 300, markers, gaps: [{ from: 120000, to: 150000, reason: 'restart' }] });
els['video-element'].currentTime = 100;   // stream 110
nav = vm.runInContext('_dvrMarkerNav(_dvrModel(), _dvrMarkerRows(_dvrModel()))', ctx);
assert.strictEqual(nav.prev.label, 'Intro');
assert.strictEqual(nav.next.label, 'Laugh');
vm.runInContext('_dvrStepMarker(1)', ctx);
assert.deepStrictEqual(seeked.pop(), 258);
vm.runInContext('_dvrStepMarker(-1)', ctx);
assert.deepStrictEqual(seeked.pop(), 58);
els['video-element'].currentTime = 50;   // exactly on Intro: tolerance skips the marker just passed
nav = vm.runInContext('_dvrMarkerNav(_dvrModel(), _dvrMarkerRows(_dvrModel()))', ctx);
assert.strictEqual(nav.prev, null, 'the marker within the 250 ms tolerance is not stepped back onto');
assert.strictEqual(nav.next.label, 'Laugh');

// An earlier part has no highlight behind it; next reaches the recording's first highlight.
set({ isLive: false, playingPart: part1, earlier: [part1], activeAt: 10, duration: 300, recorded: 300, markers, gaps: [{ from: 120000, to: 150000, reason: 'restart' }] });
els['video-element'].currentTime = 2;   // stream 4
nav = vm.runInContext('_dvrMarkerNav(_dvrModel(), _dvrMarkerRows(_dvrModel()))', ctx);
assert.strictEqual(nav.prev, null);
assert.strictEqual(nav.next.label, 'Intro');
vm.runInContext('_dvrStepMarker(1)', ctx);
assert.deepStrictEqual(seeked.pop(), 58);

// Painting: ticks and buttons follow the rows; no markers hides the controls and clears stale ticks.
els['dvr-progress-bar'] = node();
els['dvr-progress-markers'] = node();
els['dvr-prev-marker'] = { hidden: true, disabled: true, title: '' };
els['dvr-next-marker'] = { hidden: true, disabled: true, title: '' };
set({ earlier: [], activeAt: 0, duration: 300, recorded: 300, markers: [{ at_ms: 30000, kind: 'highlight', label: 'One' }, { at_ms: 120000, kind: 'chapter', label: 'Two' }] });
vm.runInContext('_dvrMarkersPaint(_dvrModel())', ctx);
assert.strictEqual(els['dvr-progress-markers'].children.length, 2);
assert.strictEqual(els['dvr-progress-markers'].children[0].className, 'dvr-marker is-highlight');
assert.strictEqual(els['dvr-progress-markers'].children[1].className, 'dvr-marker is-chapter');
assert.ok(Math.abs(parseFloat(els['dvr-progress-markers'].children[0].style.left) - 10) < 1e-6, '30 s of a 300 s bar is 10%');
assert.strictEqual(els['dvr-prev-marker'].hidden, false);
assert.strictEqual(els['dvr-prev-marker'].disabled, false);
assert.strictEqual(els['dvr-prev-marker'].title, 'Previous highlight: Two');
assert.strictEqual(els['dvr-next-marker'].hidden, false);
assert.strictEqual(els['dvr-next-marker'].disabled, true, 'nothing after the live edge');
set({ earlier: [], activeAt: 0, duration: 300, recorded: 300, markers: [] });
vm.runInContext('_dvrMarkersPaint(_dvrModel())', ctx);
assert.strictEqual(els['dvr-progress-markers'].children.length, 0);
assert.strictEqual(els['dvr-prev-marker'].hidden, true);
assert.strictEqual(els['dvr-next-marker'].hidden, true);

// Integration: the channel fragment carries the controls and rail; the player paints markers on the DVR tick and wires clicks.
const frag = fs.readFileSync(path.join(root, 'public/fragments/channel.html'), 'utf8');
assert.ok(frag.includes('id="dvr-progress-markers"') && frag.includes('id="dvr-prev-marker"') && frag.includes('id="dvr-next-marker"'));
assert.ok(/id="dvr-prev-marker"[^>]*aria-label="Previous highlight"/.test(frag));
assert.ok(/id="dvr-next-marker"[^>]*aria-label="Next highlight"/.test(frag));
const css = fs.readFileSync(path.join(root, 'public/css/style.css'), 'utf8');
assert.match(css, /\.dvr-marker \{[^}]*position: absolute;[^}]*pointer-events: none|\.dvr-progress-markers \{[^}]*pointer-events: none;/);
assert.match(css, /\.dvr-step-btn \{[^}]*width: 28px;/);
assert.match(src, /_dvrGapPaint\(\);\n\s*if \(typeof _dvrMarkersPaint === 'function'\) _dvrMarkersPaint\(m\);/);
assert.match(src, /prevMoment\.onclick = \(e\) =>[\s\S]*_dvrStepMarker\(-1\)/);
assert.match(src, /nextMoment\.onclick = \(e\) =>[\s\S]*_dvrStepMarker\(1\)/);
assert.match(src, /if \(dvrState\.active\) updateDVRUI\(\);/);

console.log('player-dvr-highlights: marker mapping, gap/future filtering, prev/next stepping, ticks, controls and wiring ok');

'use strict';
/**
 * Share at this moment and wall-clock ?t= deep links in the live player's DVR bar (plan-dvr §1 & §4):
 * - public/js/dvr-time.js parses ?t=2026-12-17T07:40:12Z (or an offset) and relative ?t=-90s / -2m / -1h into stream
 *   seconds, builds the ISO tag and the page link with the moment's t (other query parameters kept);
 * - the player reads ?t= on init, waits for the DVR bar and for a shared moment the recording has not reached yet (its
 *   playlist is re-read, not landing earlier), then seeks to the exact stream time; an invalid value is ignored;
 * - the share button (in the DVR bar, with the real fragment/CSS) copies the page URL with the current moment: the live
 *   edge while live, the rewound stream time (an earlier part included) while rewound; it never triggers a bar seek;
 * - _dvrMomentMs and the button state work in the VM without a browser.
 *
 *   node test/player-dvr-moment.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const T = require(path.join(root, 'public', 'js', 'dvr-time.js'));
const start = Date.parse('2026-12-17T09:00:00Z');

// ── dvr-time helpers ──
assert.strictEqual(T.parseSeek('2026-12-17T07:40:12Z', { streamStartMs: Date.parse('2026-12-17T07:00:00Z'), liveSec: 3000 }), 2412);
assert.strictEqual(T.parseSeek('2026-12-17T09:40:12+02:00', { streamStartMs: Date.parse('2026-12-17T07:00:00Z'), liveSec: 3000 }), 2412, 'a timezone offset names the same instant');
assert.strictEqual(T.parseSeek('2026-12-17T07:40:12.500Z', { streamStartMs: Date.parse('2026-12-17T07:00:00Z') }), 2412.5, 'fractional seconds are kept');
assert.strictEqual(T.parseSeek('-90s', { liveSec: 1000 }), 910, 'relative seconds before the live edge');
assert.strictEqual(T.parseSeek('-2m', { liveSec: 1000 }), 880);
assert.strictEqual(T.parseSeek('-1h', { liveSec: 1000 }), -2600);
assert.strictEqual(T.parseSeek('2026-12-17T07:40:12Z', { streamStartMs: 0 }), null, 'an ISO link needs the known stream start');
assert.strictEqual(T.parseSeek('-90s', {}), null, 'a relative link needs the live edge');
for (const bad of ['', 'abc', '90', '2026-12-17T07:40:12', '2026-02-30T07:40:12Z', null, undefined]) {
    assert.strictEqual(T.parseSeek(bad, { streamStartMs: start, liveSec: 100 }), null, `reject ${JSON.stringify(bad)}`);
}
assert.strictEqual(T.momentIso(Date.parse('2026-12-17T07:40:12.987Z')), '2026-12-17T07:40:12Z', 'momentIso is whole seconds UTC');
assert.strictEqual(T.momentIso(NaN), null);
assert.strictEqual(T.momentLink('https://openvibe.live/@alex/irl?foo=1#chat', Date.parse('2026-12-17T07:40:12.987Z')),
    'https://openvibe.live/@alex/irl?foo=1&t=2026-12-17T07:40:12Z#chat', 'the link keeps other parameters and the hash');
assert.strictEqual(T.momentLink('https://openvibe.live/@alex/irl?t=old', start), 'https://openvibe.live/@alex/irl?t=2026-12-17T09:00:00Z', 'an old t is replaced');

// ── the player helpers ──
const src = fs.readFileSync(path.join(root, 'public', 'js', 'stream-player.js'), 'utf8');
function extract(name) {
    const m = new RegExp('(?:async )?function ' + name + '\\(').exec(src);
    assert.ok(m, name + '() must exist');
    let i = m.index + m[0].length;
    for (let parens = 1; parens; i++) { if (src[i] === '(') parens++; else if (src[i] === ')') parens--; }
    i = src.indexOf('{', i);
    for (let depth = 0; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) return src.slice(m.index, i + 1);
    }
    throw new Error('unbalanced ' + name);
}

const calls = [], copied = [], timers = [];
const video = { currentTime: 0 };
const els = {
    'dvr-progress-fill': { style: {} },
    'dvr-progress-pending': { hidden: false, style: {} },
    'dvr-progress-missing': { hidden: false, style: {}, children: [], appendChild(el) { this.children.push(el); } },
    'dvr-time-display': { hidden: false, textContent: '', title: '' },
    'video-container': { classList: { set: new Set(), add(c) { this.set.add(c); }, remove(c) { this.set.delete(c); } } },
    'video-element': video,
    'dvr-progress-bar': { getBoundingClientRect: () => ({ left: 0, width: 300 }) },
    'dvr-progress-wrap': { getBoundingClientRect: () => ({ left: 0, width: 340 }) },
};
const ctx = {
    Math, Number, Date, URL, URLSearchParams, Promise, calls, video, copied,
    document: {
        getElementById: (id) => els[id] || null,
        createElement: () => ({ hidden: false, style: {}, setAttribute() {}, select() {}, remove() {} }),
        body: { appendChild() {} },
        execCommand: () => false,
    },
    location: { href: 'https://openvibe.live/@alex/irl?foo=1#chat' },
    navigator: { clipboard: { writeText: (text) => { copied.push(text); return Promise.resolve(); } } },
    setTimeout: (fn, ms) => { timers.push([fn, ms]); return timers.length; },
    clearTimeout: () => {},
    OVDvrTime: T,
    getLiveStreamElapsedSeconds: () => 0,
    jumpToLive: () => calls.push(['live']),
    switchToDVR: (t, part = null) => calls.push([Math.round(t * 1000) / 1000, part ? part.vodId : 'rec']),
};
vm.createContext(ctx);
let probes = 0;
vm.runInContext('function _probeDvrPlaylist() { return Promise.resolve(); }', ctx);
ctx.__probe = () => { probes++; };
vm.runInContext('function _probeDvrPlaylist() { __probe(); return Promise.resolve(); }', ctx);
vm.runInContext(['_dvrFmtTime', '_dvrRecorded', '_dvrLiveEdge', '_dvrModel', '_dvrLandable', '_dvrSpan', '_dvrBarTime', '_dvrRecordingReady', '_dvrGo', '_dvrSeekBar', '_dvrLinkSeekTarget', '_dvrApplyLinkSeek', '_dvrMomentMs', '_dvrSyncShareButton', '_dvrShareMoment', '_dvrCopyText', '_dvrLegacyCopy'].map(extract).join('\n'), ctx);
const part1 = { vodId: 6025, at: 2, end: 30, src: 'https://media.test/o/med_1/master.m3u8', hls: true };
const baseState = {
    active: true, isLive: true, streamId: 3413, streamStartTime: start, duration: 400, seekable: true,
    clockChecked: true, clockUnavailable: false, momentUnavailable: null,
    hlsUrl: 'https://media.test/v/6026/dvr.m3u8', vodFile: null, earlier: [part1], activeAt: 31, playingPart: null,
    recorded: 100, partEnds: {}, serverNow: 200, serverNowAt: Date.now() + 1e12, linkSeek: null, linkSeekTarget: null, linkSeekDone: false, linkSeekProbeAt: 0,
    linkSeekClockProbeAt: 0, linkSeekLiveProbeAt: 0, linkSeekUnavailable: false,
};
const set = (extra = {}) => vm.runInContext('var dvrState = ' + JSON.stringify({ ...baseState, ...extra }) + ';', ctx);

// An ISO ?t= link lands on that wall-clock moment (stream second 60 → recording local 29).
set({ linkSeek: '2026-12-17T09:01:00Z' });
vm.runInContext('_dvrApplyLinkSeek()', ctx);
assert.strictEqual(vm.runInContext('dvrState.linkSeekDone', ctx), true);
assert.deepStrictEqual(calls.pop(), [29, 'rec'], 'the ISO moment seeks to its exact stream time in the recording part');
vm.runInContext('_dvrApplyLinkSeek()', ctx);
assert.strictEqual(calls.length, 0, 'the applied link is not sought again');

// Relative -90s lands 90 seconds before the live edge (200 - 90 = 110 → recording local 79).
set({ linkSeek: '-90s' });
vm.runInContext('_dvrApplyLinkSeek()', ctx);
assert.deepStrictEqual(calls.pop(), [79, 'rec'], 'a relative moment lands 90 s before the live edge');

// A relative moment waits while only the short clip-buffer fallback clock is known, then lands once the verified live edge arrives.
set({ linkSeek: '-90s', streamStartTime: 0, serverNow: null, clockChecked: false });
vm.runInContext('_dvrApplyLinkSeek()', ctx);
assert.strictEqual(calls.length, 0, 'a relative moment is not resolved against the fallback clock');
assert.strictEqual(vm.runInContext('dvrState.linkSeekDone', ctx), false, 'it stays pending until the server clock is known');
// Even with the server's stream start known, a relative moment waits for the server's own now_sec; the viewer's
// skewed browser clock must not produce a target.
set({ linkSeek: '-90s', streamStartTime: start, serverNow: null, clockChecked: true });
vm.runInContext('_dvrApplyLinkSeek()', ctx);
assert.strictEqual(calls.length, 0, 'a relative moment does not use the viewer clock when server now_sec is missing');
assert.strictEqual(vm.runInContext('dvrState.linkSeekDone', ctx), false);
set({ linkSeek: '-90s', serverNow: 200, clockChecked: true });
vm.runInContext('_dvrApplyLinkSeek()', ctx);
assert.deepStrictEqual(calls.pop(), [79, 'rec'], 'the verified server clock resolves the waited relative moment');

// A future ISO moment waits for the stream to reach it and the recording to contain it, instead of going live.
set({ linkSeek: new Date(start + 260 * 1000).toISOString(), serverNow: 200, clockChecked: true });
vm.runInContext('_dvrApplyLinkSeek()', ctx);
assert.strictEqual(calls.length, 0, 'a future timestamp is not consumed as Go Live');
assert.strictEqual(vm.runInContext('dvrState.linkSeekDone', ctx), false);
vm.runInContext('dvrState.serverNow = 300; _dvrApplyLinkSeek()', ctx);   // stream reached it, recording (through 131) has not
assert.strictEqual(calls.length, 0, 'a timestamp the recording has not yet is kept pending');
vm.runInContext('dvrState.recorded = 240; _dvrApplyLinkSeek()', ctx);   // recording now through 271
assert.deepStrictEqual(calls.pop(), [229, 'rec'], 'once it enters the playable window the future moment lands exactly');

// An ISO timestamp exactly at the exclusive recording end stays pending (dvrEnd is not playable yet) instead of Go Live.
set({ linkSeek: new Date(start + 131 * 1000).toISOString(), serverNow: 200, clockChecked: true });
vm.runInContext('_dvrApplyLinkSeek()', ctx);
assert.strictEqual(calls.length, 0, 'a timestamp exactly at the recording end does not jump to live');
assert.strictEqual(vm.runInContext('dvrState.linkSeekDone', ctx), false);
vm.runInContext('dvrState.recorded = 105; _dvrApplyLinkSeek()', ctx);   // recording now through 136
assert.deepStrictEqual(calls.pop(), [100, 'rec'], 'it lands once the recording extends past that timestamp');
probes = 0;

// A moment in the first earlier part plays that part at its own time; before the earliest moment clamps to the start.
set({ linkSeek: new Date(start + 12 * 1000).toISOString() });
vm.runInContext('_dvrApplyLinkSeek()', ctx);
assert.deepStrictEqual(calls.pop(), [10, 6025], 'a moment in the earlier part plays it at its own time');
set({ linkSeek: new Date(start - 60 * 1000).toISOString() });
vm.runInContext('_dvrApplyLinkSeek()', ctx);
assert.deepStrictEqual(calls.pop(), [0, 6025], 'a moment before the stream clamps to the bar start');

// A relative moment freezes its target on the first authoritative clock: the live edge moving on while the recording
// catches up cannot drag the target ahead forever.
set({ linkSeek: '-90s', recorded: 50 });   // live 200 -> target 110; recording only has through 81
vm.runInContext('_dvrApplyLinkSeek()', ctx);
assert.strictEqual(calls.length, 0, 'the frozen relative target is not yet in the recording');
assert.strictEqual(vm.runInContext('dvrState.linkSeekTarget', ctx), 110, 'the target froze on the first authoritative clock');
vm.runInContext('dvrState.recorded = 70; dvrState.serverNow = 300; _dvrApplyLinkSeek()', ctx);   // live moved to 300; recalculating would target 210
assert.strictEqual(calls.length, 0, 'the frozen 110 target is still ahead of the recording (through 101)');
vm.runInContext('dvrState.recorded = 100; _dvrApplyLinkSeek()', ctx);
assert.deepStrictEqual(calls.pop(), [79, 'rec'], 'once the recording reaches the frozen target it lands there');
probes = 0;

// A moment the recording has not reached yet waits and re-reads the playlist instead of landing earlier.
set({ linkSeek: '2026-12-17T09:03:10Z' });   // stream 190, recording only has through 131
vm.runInContext('_dvrApplyLinkSeek()', ctx);
assert.strictEqual(calls.length, 0, 'a moment past the recording end does not land earlier');
assert.strictEqual(vm.runInContext('dvrState.linkSeekDone', ctx), false);
assert.strictEqual(probes, 1, 'the playlist is re-read while waiting');
vm.runInContext('dvrState.linkSeekProbeAt -= 2000; _dvrApplyLinkSeek()', ctx);
assert.strictEqual(probes, 2, 'the waited probe retries only after its interval');
vm.runInContext('dvrState.recorded = 190; _dvrApplyLinkSeek()', ctx);
assert.strictEqual(vm.runInContext('dvrState.linkSeekDone', ctx), true);
assert.deepStrictEqual(calls.pop(), [159, 'rec'], 'once the recording reaches it, the shared moment lands there');

// Without a verified stream start, an ISO ?t= waits for the server clock (never the browser clock); once history gives
// it, the same link lands on the exact moment.
set({ linkSeek: '2026-12-17T09:01:00Z', streamStartTime: 0, clockChecked: false });
vm.runInContext('_dvrApplyLinkSeek()', ctx);
assert.strictEqual(calls.length, 0, 'an ISO moment waits for the verified clock instead of using the browser clock');
assert.strictEqual(vm.runInContext('dvrState.linkSeekDone', ctx), false, 'the waiting link is kept, not consumed as invalid');
set({ linkSeek: '2026-12-17T09:01:00Z', streamStartTime: start, clockChecked: true });
vm.runInContext('_dvrApplyLinkSeek()', ctx);
assert.deepStrictEqual(calls.pop(), [29, 'rec'], 'the verified clock resolves the waiting ISO moment');

// When the server history has no stream start, the unavailable moment is explicit (not a silent clamp or fake link).
set({ linkSeek: '2026-12-17T09:01:00Z', streamStartTime: 0, clockChecked: true, clockUnavailable: true });
vm.runInContext('_dvrApplyLinkSeek()', ctx);
assert.strictEqual(calls.length, 0);
assert.strictEqual(vm.runInContext('dvrState.linkSeekDone', ctx), true);
assert.strictEqual(vm.runInContext('dvrState.linkSeekUnavailable', ctx), true, 'the unavailable shared moment is flagged');
assert.match(vm.runInContext('dvrState.momentUnavailable', ctx), /stream start time is unknown/i);
assert.ok(/dvrState\.streamStartTime = startMs/.test(src) && !/dvrState\.streamStartTime = Date\.now\(\)/.test(src), 'the player never substitutes the browser clock for the stream start');
assert.ok(/h\.started_at[\s\S]{0,400}serverStart/.test(src), 'stream history supplies the verified stream start');

// Invalid t= is consumed without a seek; an absent t= does nothing.
set({ linkSeek: 'yesterday' });
vm.runInContext('_dvrApplyLinkSeek()', ctx);
assert.strictEqual(vm.runInContext('dvrState.linkSeekDone', ctx), true);
assert.strictEqual(calls.length, 0, 'an invalid t= never seeks');
set({});
vm.runInContext('_dvrApplyLinkSeek()', ctx);
assert.strictEqual(calls.length, 0);

// ── share at this moment ──
const btn = (() => {
    const cls = new Set();
    const icon = { className: 'fa-solid fa-link' };
    return {
        title: '', attrs: {}, disabled: false, classList: {
            toggle(c, on) { if (on) cls.add(c); else cls.delete(c); }, add(c) { cls.add(c); }, remove(c) { cls.delete(c); },
            has(c) { return cls.has(c); }, contains(c) { return cls.has(c); },
        },
        setAttribute(k, v) { this.attrs[k] = v; }, querySelector: () => icon, icon,
    };
})();
let pendingSharePromise = null;
els['dvr-share-btn'] = btn;
set({ streamStartTime: 0 });
vm.runInContext('_dvrSyncShareButton()', ctx);
assert.strictEqual(btn.title, 'Moment link unavailable: the stream start time is unknown.');
// A known stream start without the server's now_sec is not authoritative time yet: Share stays disabled and copies
// no browser-clock timestamp.
set({ streamStartTime: start, serverNow: null });
vm.runInContext('_dvrSyncShareButton()', ctx);
assert.strictEqual(btn.disabled, true, 'Share waits for the server clock');
assert.match(btn.title, /stream clock is not verified/i);
assert.strictEqual(vm.runInContext('_dvrMomentMs()', ctx), null, 'no browser-clock moment is computed before server time');
pendingSharePromise = vm.runInContext('_dvrShareMoment(btn)', Object.assign(ctx, { btn }));
set({ streamStartTime: start, serverNow: 200 });
vm.runInContext('_dvrSyncShareButton()', ctx);
assert.strictEqual(btn.disabled, false, 'Share re-enables once the verified server clock arrives');
assert.strictEqual(btn.title, 'Copy link to this moment', 'and restores its normal accessible name');
assert.strictEqual(btn.attrs['aria-label'], 'Copy link to this moment');
set({});
assert.strictEqual(vm.runInContext('_dvrMomentMs()', ctx), start + 200000, 'while live the shared moment is the live edge');
(async () => {
    assert.strictEqual(await pendingSharePromise, null, 'sharing waits for authoritative time before server now_sec');
    const link = await vm.runInContext(`_dvrShareMoment(__btn)`, Object.assign(ctx, { __btn: btn }));
    assert.strictEqual(link, 'https://openvibe.live/@alex/irl?foo=1&t=2026-12-17T09:03:20Z#chat', 'the share link is the page URL with this moment\'s ISO t');
    assert.strictEqual(copied[copied.length - 1], link);
    assert.strictEqual(btn.title, 'Link copied');
    assert.strictEqual(btn.attrs['aria-label'], 'Link copied');
    assert.strictEqual(btn.icon.className, 'fa-solid fa-check');
    assert.strictEqual(btn.classList.has('is-copied'), true);
    const timer = timers.find(([, ms]) => ms === 1800);
    assert.ok(timer, 'the copied state resets after a moment');
    timer[0]();
    assert.strictEqual(btn.title, 'Copy link to this moment');
    assert.strictEqual(btn.icon.className, 'fa-solid fa-link');

    // Rewound in the earlier part: the shared moment is that part's stream time (2 + 10 = 12 s).
    set({ isLive: false, playingPart: part1 });
    video.currentTime = 10;
    assert.strictEqual(vm.runInContext('_dvrMomentMs()', ctx), start + 12000, 'while rewound the shared moment is where the picture is');
    const rewound = await vm.runInContext(`_dvrShareMoment(__btn)`, Object.assign(ctx, { __btn: btn }));
    assert.ok(rewound.includes('t=2026-12-17T09:00:12Z'), 'the rewound share link names 09:00:12Z: ' + rewound);

    // No verified stream clock: sharing is explicitly unavailable (never a browser-clock link).
    set({ streamStartTime: 0, clockChecked: false });
    const copiedBefore = copied.length;
    const unavailable = await vm.runInContext(`_dvrShareMoment(__btn)`, Object.assign(ctx, { __btn: btn }));
    assert.strictEqual(unavailable, null, 'no fake link is copied without a verified stream start');
    assert.strictEqual(copied.length, copiedBefore);
    assert.strictEqual(btn.disabled, true, 'the share control is disabled while the moment is unavailable');
    assert.match(btn.title, /unavailable/i, 'the unavailable state is named on the control');
    assert.match(btn.attrs['aria-label'], /unavailable/i);

    // The fragment/CSS carry the share control; the bar tracks ignore presses on it.
    const frag = fs.readFileSync(path.join(root, 'public', 'fragments', 'channel.html'), 'utf8');
    assert.ok(frag.includes('id="dvr-share-btn"') && frag.includes('aria-label="Copy link to this moment"'), 'the share button is in the player markup');
    const css = fs.readFileSync(path.join(root, 'public', 'css', 'style.css'), 'utf8');
    assert.match(css, /\.dvr-progress-wrap \{[^}]*display: flex;[^}]*\}/, 'the bar row is a flex row with the share button');
    assert.match(css, /\.dvr-share-btn \{[^}]*width: 28px;[^}]*\}/);
    assert.ok(/const onShareControl = \(e\) =>[\s\S]*closest\('#dvr-share-btn'\)/.test(src), 'pointer handlers ignore presses on the share button');
    assert.ok(/if \(onShareControl\(e\)\) return;\n\s*if \(!dvrState\.active \|\| !\(dvrState\.seekable/.test(src), 'the bar click does not seek from the share button');
    assert.ok(/const t = typeof location !== 'undefined' && new URLSearchParams\(location\.search\)\.get\('t'\)/.test(src), 'the player reads ?t= on init');
    assert.ok(/if \(dvrState\.linkSeek != null\) _dvrApplyLinkSeek\(\);[\s\S]*ov-live:dvr-ready/.test(src), 'pollDVR applies the link once the bar is ready');
    console.log('player-dvr-moment: ?t= ISO/relative deep links, waiting for the recording, share-at-this-moment link and control ok');
})().catch((e) => { console.error(e); process.exit(1); });

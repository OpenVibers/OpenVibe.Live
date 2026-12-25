'use strict';
// "While you were away" return recap (plan-dvr §5): actual departures are recorded against the verified server clock
// under the canonical channel key, uninterrupted viewing never pops the recap, hidden-tab unload keeps the checkpoint,
// each replay marker is revalidated against the current session/recording part before seeking, and Skip dismisses in
// place while live. Unit tests cover selection, departure/return lifecycle, revalidation, playback and feature wiring.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const src = read('public/js/dvr-recap.js');

const start = 1_000_000;
let nowMs = start + 300 * 1000;
const storage = new Map();
let goCalls = [];
let liveJumps = 0;
let timers = [];
let intervals = [];
const listeners = new Map();

function makeEl(tag) {
    const el = {
        tagName: String(tag).toUpperCase(), id: '', className: '', hidden: false, textContent: '', disabled: false,
        type: '', children: [], parentNode: null, style: {}, _listeners: {},
        setAttribute() {},
        addEventListener(type, fn) { this._listeners[type] = fn; },
        appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
        removeChild(child) {
            const i = this.children.indexOf(child);
            if (i >= 0) this.children.splice(i, 1);
            if (child.parentNode === this) child.parentNode = null;
            return child;
        },
        querySelector(sel) {
            if (String(sel).startsWith('.')) {
                const cls = String(sel).slice(1);
                return this.children.find((c) => (' ' + c.className + ' ').includes(' ' + cls + ' ')) || null;
            }
            return null;
        },
    };
    return el;
}
const box = makeEl('div'); box.id = 'video-container';
const document = {
    hidden: false,
    getElementById(id) {
        if (id === 'video-container') return box;
        return box.children.find((c) => c.id === id) || null;
    },
    createElement: makeEl,
    addEventListener(type, fn) { (listeners.get('doc:' + type) || listeners.set('doc:' + type, []).get('doc:' + type)).push(fn); },
};
const window = {
    addEventListener(type, fn) { (listeners.get('win:' + type) || listeners.set('win:' + type, []).get('win:' + type)).push(fn); },
};
function fire(target, type, event = {}) {
    for (const fn of listeners.get(target + ':' + type) || []) fn(event);
}

const mkRow = (streamSec) => ({
    id: 'm' + streamSec, streamSec, localSec: streamSec - 10, recordingId: 'rec1', revision: 1, partVodId: 11,
    partStartSec: 10, streamOffsetSec: 0, kind: 'highlight', label: 'marker ' + streamSec, atMs: start + streamSec * 1000,
});
let activeRows = [40, 120, 150, 200, 250, 280, 290, 320, 360, 400].map(mkRow);
const unplayableStreamSecs = new Set();
let recordingReady = true;
const dvrState = {
    active: true, markers: activeRows, streamStartTime: start, streamId: 's1', epoch: 1, serverNow: 0, serverNowAt: 0,
    markerObjectId: 'rec1', markerRevision: 1, activeAt: start, vodId: 11, hlsUrl: 'https://media.local/hls/1.m3u8', isLive: true,
};
const ctx = {
    Number, Math, String, Array, Object, JSON, decodeURIComponent, console,
    currentChannelUsername: 'Alex',
    location: { pathname: '/@Alex', search: '', href: 'https://openvibe.live/@Alex' },
    dvrState,
    document, window,
    localStorage: { getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => { storage.set(k, String(v)); } },
    _dvrLiveEdge: () => (nowMs - start) / 1000,
    _dvrModel: () => ({
        resolve: (sec) => {
            const row = activeRows.find((r) => Math.abs(r.streamSec - sec) <= 0.25);
            const unplayable = unplayableStreamSecs.has(sec);
            return { streamSec: sec, localSec: row ? row.localSec : sec - 10, toLive: false, pending: false,
                partRef: unplayable ? null : { vodId: row ? row.partVodId : 11 } };
        },
    }),
    _dvrRecordingReady: () => recordingReady,
    _dvrMarkerRows: () => activeRows.slice(),
    _dvrGo: (m, r) => { goCalls.push(r.streamSec); dvrState.isLive = false; },
    jumpToLive: () => { liveJumps++; dvrState.isLive = true; },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {},
    setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; },
    clearInterval: () => {},
};
vm.createContext(ctx);
vm.runInContext(src, ctx);
vm.runInContext('this.api = { _dvrRecapCollect, _dvrRecapSeconds, _dvrRecapPlay, _dvrRecapSkip, _dvrRecapHide, _dvrRecapLoadLast, _dvrRecapSaveLast, _dvrRecapStorageKey, _dvrRecapClockMs, _dvrRecapWatchedMs, _dvrRecapCheck, _dvrRecapRecordDeparture, _dvrRecapSessionKey, _dvrRecapPlayerKey, dvrRecapState, DVR_RECAP_LIMIT, DVR_RECAP_STEP_MS, DVR_RECAP_MIN_AWAY_MS };', ctx);
const api = ctx.api;
const panel = box.children.find((c) => c.id === 'dvr-recap');
assert.ok(panel, 'init creates the recap panel');
const tick = () => { for (const iv of intervals) iv.fn(); };

assert.strictEqual(api.DVR_RECAP_LIMIT, 5);
assert.strictEqual(api.DVR_RECAP_STEP_MS, 6000);
assert.strictEqual(api.DVR_RECAP_MIN_AWAY_MS, 30000);

// Missed markers are those after the saved stream wall-clock moment, up to now; max five, oldest first.
const lastSeen = start + 130 * 1000;
const missed = api._dvrRecapCollect(lastSeen, nowMs);
assert.deepStrictEqual(Array.from(missed, (r) => r.streamSec), [150, 200, 250, 280, 290], 'only highlights since the last visit, newest five for the reel');
assert.strictEqual(api._dvrRecapCollect(start + 380 * 1000, nowMs).length, 0, 'a short away gap does not trigger a recap');
assert.strictEqual(api._dvrRecapCollect(nowMs, nowMs).length, 0, 'nothing missed, no recap');
assert.strictEqual(api._dvrRecapSeconds(missed), 30, 'five highlights cap the recap at 30 seconds');
assert.strictEqual(api._dvrRecapSeconds(missed.slice(0, 2)), 12, 'two highlights are a 12 second recap');

// The checkpoint is canonical per channel (case and URL variant share one key) and uses the verified server clock.
assert.strictEqual(api._dvrRecapStorageKey(), 'ov.dvr.lastSeen:alex', 'canonical lowercase channel key');
ctx.currentChannelUsername = '';
ctx.location.pathname = '/@ALEX/managed-slot';
assert.strictEqual(api._dvrRecapStorageKey(), 'ov.dvr.lastSeen:alex', 'same channel URL variant shares the checkpoint');
ctx.location.pathname = '/@alex/';
assert.strictEqual(api._dvrRecapStorageKey(), 'ov.dvr.lastSeen:alex', 'trailing slash shares the checkpoint');
ctx.currentChannelUsername = 'Alex';
ctx.location.pathname = '/@Alex';
assert.strictEqual(api._dvrRecapSaveLast(), true);
assert.strictEqual(api._dvrRecapLoadLast(), Math.round(nowMs));
const savedClock = Math.round(nowMs);
dvrState.serverNow = null;
assert.strictEqual(api._dvrRecapClockMs(), null, 'no verified server clock means no checkpoint clock');
assert.strictEqual(api._dvrRecapSaveLast(), false, 'an unverified clock never overwrites the checkpoint');
assert.strictEqual(api._dvrRecapLoadLast(), savedClock);
dvrState.serverNow = 0;
assert.strictEqual(Math.round(api._dvrRecapClockMs()), Math.round(nowMs));

// Uninterrupted viewing never offers a recap (even after 30+ s with a stored checkpoint already handled).
storage.clear();
dvrState.isLive = true;
api.dvrRecapState.arrivalPending = true;
fire('win', 'ov-live:dvr-ready');
assert.strictEqual(api.dvrRecapState.arrivalPending, false, 'first arrival with no checkpoint is handled');
assert.strictEqual(panel.hidden, true);
nowMs += 120 * 1000;
fire('win', 'ov-live:dvr-ready');
tick();
assert.strictEqual(panel.hidden, true, 'uninterrupted viewing with no departure never pops the recap');
assert.strictEqual(api.dvrRecapState.rows.length, 0);
storage.set('ov.dvr.lastSeen:alex', String(start + 100 * 1000));
api.dvrRecapState.arrivalPending = false;
nowMs += 60 * 1000;
fire('win', 'ov-live:dvr-ready');
tick();
assert.strictEqual(panel.hidden, true, 'an already-arrived viewer is not popped again without a new departure');

// Refreshing the bound marker feed on return defers the check until the fetch finishes instead of deciding on stale rows.
storage.set('ov.dvr.lastSeen:alex', String(nowMs));
dvrState.markerFlight = { abort() {} };
api.dvrRecapState.arrivalPending = true;
tick();
assert.strictEqual(panel.hidden, true, 'a marker-feed refresh in flight defers the arrival check');
dvrState.markerFlight = null;
tick();
assert.strictEqual(panel.hidden, true, 'an unchanged checkpoint with no missed rows still offers nothing');

// Actual departure saves the verified clock once; closing a hidden tab does not overwrite it; return offers the recap.
storage.clear();
nowMs = start + 300 * 1000;
dvrState.isLive = true;
document.hidden = true;
fire('doc', 'visibilitychange');
assert.strictEqual(api.dvrRecapState.away, true, 'hiding the tab records a departure');
assert.strictEqual(api._dvrRecapLoadLast(), Math.round(nowMs), 'departure checkpoint uses the verified clock');
const departure = api._dvrRecapLoadLast();
nowMs += 120 * 1000;
fire('win', 'pagehide');
assert.strictEqual(api._dvrRecapLoadLast(), departure, 'closing the hidden tab keeps the departure checkpoint');
assert.strictEqual(api._dvrRecapRecordDeparture(), false, 'a second departure while away does not overwrite');
assert.strictEqual(api._dvrRecapLoadLast(), departure);
document.hidden = false;
fire('doc', 'visibilitychange');
assert.strictEqual(api.dvrRecapState.away, false);
assert.strictEqual(panel.hidden, false, 'returning after 30 s+ offers the missed-highlight recap');
assert.deepStrictEqual(Array.from(api.dvrRecapState.rows, (r) => r.streamSec), [320, 360, 400], 'only markers missed while away');

// Skip dismisses in place while already live: no HLS/FLV restart (jumpToLive is not called).
liveJumps = 0;
assert.strictEqual(dvrState.isLive, true);
const beforeSkip = api._dvrRecapLoadLast();
api._dvrRecapSkip();
assert.strictEqual(liveJumps, 0, 'Skip while live does not restart the live player');
assert.strictEqual(panel.hidden, true, 'Skip closes the recap panel');
assert.ok(api._dvrRecapLoadLast() > beforeSkip, 'Skip records the new last-seen moment');

// Playback walks the markers with a 6 s step, revalidates each marker, and ends at live only when rewound.
activeRows = [40, 120, 150, 200, 250, 280, 290, 320, 360, 400].map(mkRow);
dvrState.markers = activeRows;
nowMs = start + 420 * 1000;
dvrState.isLive = true;
goCalls = [];
liveJumps = 0;
timers = [];
api._dvrRecapHide(false);
api.dvrRecapState.rows = missed.slice(0, 2);
assert.strictEqual(api._dvrRecapPlay(), true);
assert.deepStrictEqual(goCalls, [150]);
assert.strictEqual(timers[0].ms, 6000);
timers[0].fn();
assert.deepStrictEqual(goCalls, [150, 200]);
assert.strictEqual(timers[1].ms, 6000);
timers[1].fn();
assert.deepStrictEqual(goCalls, [150, 200]);
assert.strictEqual(liveJumps, 1, 'the recap returns to the live edge after the last marker');
assert.strictEqual(api.dvrRecapState.playing, false);

// A queued seek is cancelled when the stream/session switches before the timer fires.
goCalls = [];
liveJumps = 0;
timers = [];
dvrState.isLive = true;
api._dvrRecapHide(false);
api.dvrRecapState.rows = missed.slice(0, 2);
api._dvrRecapPlay();
assert.deepStrictEqual(goCalls, [150]);
dvrState.streamId = 's2';
dvrState.epoch = 2;
timers[0].fn();
assert.deepStrictEqual(goCalls, [150], 'no queued seek survives a stream switch');
assert.strictEqual(api.dvrRecapState.playing, false, 'playback is cancelled on session change');
assert.strictEqual(liveJumps, 0, 'a stale session cancel does not jump the new stream live');

// A changed recording part invalidates the next marker even within the same stream session.
dvrState.streamId = 's1';
dvrState.epoch = 1;
dvrState.isLive = true;
goCalls = [];
liveJumps = 0;
timers = [];
api._dvrRecapHide(false);
api.dvrRecapState.rows = missed.slice(0, 2);
api._dvrRecapPlay();
assert.deepStrictEqual(goCalls, [150]);
activeRows = activeRows.map((r) => ({ ...r, partVodId: 12, localSec: r.localSec + 5 }));
dvrState.markers = activeRows;
timers[0].fn();
assert.deepStrictEqual(goCalls, [150], 'no queued seek targets a changed recording part');
assert.strictEqual(api.dvrRecapState.playing, false, 'playback cancels when a marker no longer binds to its part');

// Skip while rewound returns live immediately and cancels the queued timer.
activeRows = [40, 120, 150, 200, 250, 280, 290, 320, 360, 400].map(mkRow);
dvrState.markers = activeRows;
dvrState.isLive = true;
goCalls = [];
liveJumps = 0;
timers = [];
api._dvrRecapHide(false);
api.dvrRecapState.rows = missed.slice(0, 2);
api._dvrRecapPlay();
assert.strictEqual(dvrState.isLive, false, 'the first seek rewinded the player');
const queued = timers[0];
api._dvrRecapSkip();
assert.strictEqual(liveJumps, 1, 'Skip jumps live when the recap seek was rewound');
assert.strictEqual(api.dvrRecapState.playing, false, 'Skip cancels the replay timer');
queued.fn();
assert.deepStrictEqual(goCalls, [150], 'the cancelled queued seek does not run');

// In-app Home and Back: destroyDVR signals before the session resets, the departure is recorded, and the channel
// page arrival rearms the recap so Back offers the missed highlights under the same canonical channel.
{
    storage.clear();
    activeRows = [40, 120, 150, 200, 250, 280, 290, 320, 360, 400].map(mkRow);
    Object.assign(dvrState, { active: true, markers: activeRows, streamStartTime: start, streamId: 's1', epoch: 1, serverNow: 0,
        markerObjectId: 'rec1', markerRevision: 1, activeAt: start, vodId: 11, hlsUrl: 'https://media.local/hls/1.m3u8', isLive: true });
    ctx.currentChannelUsername = 'Alex';
    api._dvrRecapHide(false);
    api.dvrRecapState.away = false;
    api.dvrRecapState.arrivalPending = false;
    nowMs = start + 300 * 1000;
    fire('win', 'ov-live:dvr-before-reset');
    assert.strictEqual(api.dvrRecapState.away, true, 'leaving the channel in-app records a departure');
    assert.strictEqual(api._dvrRecapLoadLast(), Math.round(nowMs), 'the in-app departure uses the verified clock');
    const homeDeparture = api._dvrRecapLoadLast();
    dvrState.active = false; dvrState.streamStartTime = 0; dvrState.isLive = true; dvrState.serverNow = null; dvrState.markers = null;
    fire('doc', 'ov:page', { detail: { page: 'home', changed: true } });
    assert.strictEqual(api._dvrRecapLoadLast(), homeDeparture, 'Home does not overwrite the departure checkpoint');
    nowMs += 120 * 1000;
    fire('doc', 'ov:page', { detail: { page: 'channel', changed: true } });
    assert.strictEqual(api.dvrRecapState.arrivalPending, true, 'Back to the channel rearms the arrival check');
    activeRows = [40, 120, 150, 200, 250, 280, 290, 320, 360, 400].map(mkRow);
    Object.assign(dvrState, { active: true, markers: activeRows, streamStartTime: start, streamId: 's1', epoch: 2, serverNow: 0,
        markerObjectId: 'rec1', markerRevision: 1, activeAt: start, vodId: 11, hlsUrl: 'https://media.local/hls/1.m3u8', isLive: true });
    fire('win', 'ov-live:dvr-ready');
    assert.strictEqual(panel.hidden, false, 'Back after 30 s+ offers the recap again');
    assert.deepStrictEqual(Array.from(api.dvrRecapState.rows, (r) => r.streamSec), [320, 360, 400], 'missed highlights since the in-app departure');
    api._dvrRecapHide(false);
}

// Home -> off-route DVR-ready poll from the mini player -> mini-player teardown -> Back: the departure is preserved
// through the off-route poll and teardown, and Back offers the highlights missed since the real departure.
{
    storage.clear();
    activeRows = [40, 120, 150, 200, 250, 280, 290, 320, 360, 400].map(mkRow);
    Object.assign(dvrState, { active: true, markers: activeRows, streamStartTime: start, streamId: 's1', epoch: 1, serverNow: 0,
        markerObjectId: 'rec1', markerRevision: 1, activeAt: start, vodId: 11, hlsUrl: 'https://media.local/hls/1.m3u8', isLive: true });
    ctx.currentChannelUsername = 'Alex';
    ctx.location.pathname = '/@Alex';
    api.dvrRecapState.page = 'channel';
    api._dvrRecapHide(false);
    api.dvrRecapState.away = false;
    api.dvrRecapState.arrivalPending = false;
    nowMs = start + 300 * 1000;
    fire('doc', 'ov:page', { detail: { page: 'home', changed: true } });
    assert.strictEqual(api.dvrRecapState.away, true, 'leaving for Home records the departure');
    assert.strictEqual(api._dvrRecapLoadLast(), Math.round(nowMs), 'the departure checkpoint is the verified clock');
    const homeDeparture = api._dvrRecapLoadLast();
    // Mini player still running on Home: its DVR-ready poll must not clear away or rearm on the off-channel route.
    nowMs += 60 * 1000;
    fire('win', 'ov-live:dvr-ready');
    assert.strictEqual(api.dvrRecapState.away, true, 'an off-route DVR-ready poll keeps the departure away state');
    assert.strictEqual(api.dvrRecapState.arrivalPending, false, 'the off-route poll does not rearm the recap');
    assert.strictEqual(api._dvrRecapLoadLast(), homeDeparture, 'the off-route poll keeps the departure checkpoint');
    // Back to the channel while the mini player is still active: the old departed player may not rearm yet.
    nowMs += 30 * 1000;
    fire('doc', 'ov:page', { detail: { page: 'channel', changed: true } });
    assert.strictEqual(api.dvrRecapState.away, true, 'Back keeps the departure while the old mini player is still active');
    assert.strictEqual(api.dvrRecapState.arrivalPending, false, 'the old mini-player session does not rearm');
    assert.strictEqual(api._dvrRecapLoadLast(), homeDeparture, 'Back does not overwrite the departure checkpoint');
    // The old mini player is torn down after Back: its reset must preserve the departure checkpoint too.
    fire('win', 'ov-live:dvr-before-reset');
    assert.strictEqual(api.dvrRecapState.away, true);
    assert.strictEqual(api._dvrRecapLoadLast(), homeDeparture, 'mini-player teardown preserves the departure checkpoint');
    dvrState.active = false; dvrState.streamStartTime = 0; dvrState.isLive = true; dvrState.serverNow = null; dvrState.markers = null;
    nowMs += 30 * 1000;
    activeRows = [40, 120, 150, 200, 250, 280, 290, 320, 360, 400].map(mkRow);
    Object.assign(dvrState, { active: true, markers: activeRows, streamStartTime: start, streamId: 's1', epoch: 2, serverNow: 0,
        markerObjectId: 'rec1', markerRevision: 1, activeAt: start, vodId: 11, hlsUrl: 'https://media.local/hls/1.m3u8', isLive: true });
    fire('win', 'ov-live:dvr-ready');
    assert.strictEqual(api.dvrRecapState.away, false, 'the new channel player session rearms the recap');
    assert.strictEqual(api.dvrRecapState.arrivalPending, false, 'the new session evaluated the arrival');
    assert.strictEqual(panel.hidden, false, 'Back offers the recap after the off-route poll and mini teardown');
    assert.deepStrictEqual(Array.from(api.dvrRecapState.rows, (r) => r.streamSec), [320, 360, 400], 'highlights missed since the original departure');
    api._dvrRecapHide(false);
}

// A marker refresh on the original player returns it live instead of leaving it rewound.
{
    storage.clear();
    activeRows = [40, 120, 150, 200, 250, 280, 290, 320, 360, 400].map(mkRow);
    Object.assign(dvrState, { active: true, markers: activeRows, streamStartTime: start, streamId: 's1', epoch: 1, serverNow: 0,
        markerObjectId: 'rec1', markerRevision: 1, activeAt: start, vodId: 11, hlsUrl: 'https://media.local/hls/1.m3u8', isLive: true });
    nowMs = start + 420 * 1000;
    goCalls = []; liveJumps = 0; timers = [];
    api._dvrRecapHide(false);
    api.dvrRecapState.rows = missed.slice(0, 2);
    api._dvrRecapPlay();
    assert.strictEqual(dvrState.isLive, false, 'the first marker rewound the original player');
    dvrState.markerRevision = 2;
    activeRows = activeRows.map((r) => ({ ...r, revision: 2 }));
    dvrState.markers = activeRows;
    tick();
    assert.strictEqual(liveJumps, 1, 'the marker refresh returns the original player live');
    assert.strictEqual(dvrState.isLive, true);
    assert.strictEqual(api.dvrRecapState.playing, false, 'the stale queued step is cancelled');
    timers[0].fn();
    assert.deepStrictEqual(goCalls, [150], 'no stale seek runs after the marker refresh');

    // The timer callback path does the same when the interval did not notice first.
    dvrState.markerRevision = 1;
    activeRows = [40, 120, 150, 200, 250, 280, 290, 320, 360, 400].map(mkRow);
    dvrState.markers = activeRows;
    dvrState.isLive = true; goCalls = []; liveJumps = 0; timers = [];
    api._dvrRecapHide(false);
    api.dvrRecapState.rows = missed.slice(0, 2);
    api._dvrRecapPlay();
    dvrState.markerRevision = 3;
    activeRows = activeRows.map((r) => ({ ...r, revision: 3 }));
    dvrState.markers = activeRows;
    timers[0].fn();
    assert.strictEqual(liveJumps, 1, 'the queued replay step also restores the original player live');
    assert.strictEqual(dvrState.isLive, true);
    assert.strictEqual(api.dvrRecapState.playing, false);
    assert.deepStrictEqual(goCalls, [150], 'the stale step did not seek');
}

// A stale Skip from the original stream never jumps a different stream live or overwrites its checkpoint.
{
    activeRows = [40, 120, 150, 200, 250, 280, 290, 320, 360, 400].map(mkRow);
    Object.assign(dvrState, { active: true, markers: activeRows, streamStartTime: start, streamId: 's1', epoch: 1, serverNow: 0,
        markerObjectId: 'rec1', markerRevision: 1, activeAt: start, vodId: 11, hlsUrl: 'https://media.local/hls/1.m3u8', isLive: true });
    nowMs = start + 420 * 1000;
    storage.set('ov.dvr.lastSeen:alex', '123456');
    goCalls = []; liveJumps = 0; timers = [];
    api._dvrRecapHide(false);
    api.dvrRecapState.rows = missed.slice(0, 2);
    api._dvrRecapPlay();
    dvrState.streamId = 's2'; dvrState.epoch = 2; dvrState.isLive = false; // another stream, rewound
    const before = api._dvrRecapLoadLast();
    api._dvrRecapSkip();
    assert.strictEqual(liveJumps, 0, 'a stale Skip does not jump the different stream live');
    assert.strictEqual(dvrState.isLive, false, 'the different stream stays as it was');
    assert.strictEqual(api._dvrRecapLoadLast(), before, 'a stale Skip does not save the new channel checkpoint');
    assert.strictEqual(panel.hidden, true, 'the stale panel closes');
}

// A marker in the current recording part that is not playable yet is skipped, not sent through the general seek
// (which would fall back to the previous part).
{
    activeRows = [40, 120, 150, 200, 250, 280, 290, 320, 360, 400].map(mkRow);
    Object.assign(dvrState, { active: true, markers: activeRows, streamStartTime: start, streamId: 's1', epoch: 1, serverNow: 0,
        markerObjectId: 'rec1', markerRevision: 1, activeAt: start, vodId: 11, hlsUrl: 'https://media.local/hls/1.m3u8', isLive: true });
    nowMs = start + 420 * 1000;
    goCalls = []; liveJumps = 0; timers = [];
    unplayableStreamSecs.clear();
    unplayableStreamSecs.add(200);
    recordingReady = false;
    api._dvrRecapHide(false);
    api.dvrRecapState.rows = missed.slice(0, 3);
    assert.strictEqual(api._dvrRecapPlay(), true);
    assert.deepStrictEqual(goCalls, [150]);
    timers[0].fn();
    assert.deepStrictEqual(goCalls, [150, 250], 'the unplayable current-part marker 200 is skipped and the next playable marker plays');
    assert.strictEqual(api.dvrRecapState.playing, true);
    timers[1].fn();
    assert.strictEqual(liveJumps, 1, 'the recap ends at live after the playable marker');
    unplayableStreamSecs.clear();
    recordingReady = true;
}

// Wiring: channel feature loads the module and its overlay CSS exists.
const features = JSON.parse(read('public/features.json')).features;
assert.ok(features.channel.js.includes('/js/dvr-recap.js'), 'channel loads the return recap module');
assert.ok(features.channel.deps.includes('player'), 'it runs after the player/dvr-marker modules');
const css = read('public/css/features/channel.css');
assert.ok(css.includes('.dvr-recap {') && css.includes('.dvr-recap[hidden] { display: none; }'), 'the recap overlay is styled and hidden when closed');
assert.ok(src.includes('ov-live:dvr-ready') && src.includes("addEventListener('visibilitychange'") && src.includes("addEventListener('pagehide'"),
    'recap checks on DVR readiness and real departures/return');
assert.ok(src.includes('_dvrRecapRecordDeparture') && src.includes('_dvrRecapSessionKey') && src.includes('_dvrRecapMatchRow'),
    'departures, canonical channel, verified clock and per-marker session revalidation are wired');
assert.ok(src.includes("addEventListener('ov:page'") && src.includes("'ov-live:dvr-before-reset'") && src.includes('_dvrRecapPlayerKey'),
    'in-app channel departure/return and original-player binding are wired');
assert.ok(src.includes('_dvrRecapOnChannelRoute') && src.includes('_dvrRecapCanRearm') && src.includes('_dvrRecapRearm'),
    'arrival rearm is restricted to the channel route and a new player session so mini-player polls/teardown preserve the departure');
assert.ok(src.includes('_dvrRecapReturnLive') && src.includes('_dvrRecordingReady'),
    'cleanup returns only the original player live and skips unplayable current-part markers');
assert.ok(read('public/js/stream-player.js').includes("new CustomEvent('ov-live:dvr-before-reset')"),
    'destroyDVR announces the reset before clearing the verified clock');


// The viewer's own position (async: the player's playlist loader is a promise the test resolves; no timers).
// Leaving while rewound checkpoints the verified playhead, mapped through the history's own row for the recording the
// player actually gave the video; a playhead that cannot be verified is waited for, never guessed; how long the viewer
// was away is wall-clock time, and which highlights they missed runs from playhead to playhead.
(async () => {
    const player = read('public/js/stream-player.js');
    const extract = (name) => {
        const m = new RegExp('(?:async )?function ' + name + '\\(').exec(player);
        assert.ok(m, name + '() must exist');
        let i = player.indexOf('{', player.indexOf(')', m.index));
        for (let depth = 0; i < player.length; i++) {
            if (player[i] === '{') depth++;
            else if (player[i] === '}' && --depth === 0) return player.slice(m.index, i + 1);
        }
        throw new Error('unbalanced ' + name);
    };
    // The player's own attach path and history read run in the recap's context, on the same dvrState.
    for (const name of ['switchToDVR', '_dvrArmLanding', '_dvrGave', '_playDvrFile', '_playDvrHls', '_destroyDvrHls', '_dvrPartEnded', '_pollDvrParts', '_dvrPartEnd']) {
        vm.runInContext(extract(name), ctx);
    }
    // A video element: a new src drops what it had (no frame yet) until the test says the source has loaded.
    const video = makeEl('video'); video.id = 'video-element';
    let elSrc = '';
    Object.defineProperty(video, 'src', {
        get: () => elSrc,
        set: (v) => { elSrc = v ? (/^[a-z]+:/.test(v) ? v : 'https://openvibe.live' + v) : ''; video.readyState = 0; video.currentTime = 0; },
    });
    Object.defineProperty(video, 'currentSrc', { get: () => elSrc });
    video.readyState = 0; video.seeking = false; video.currentTime = 0; video.srcObject = null;
    video.removeEventListener = () => {};
    video.play = () => Promise.resolve();
    video.canPlayType = () => '';
    const loaded = (local) => { video.readyState = 4; video.seeking = false; video.currentTime = local; };
    box.appendChild(video);
    // hls.js stand-in: attachMedia puts its MediaSource on the element; destroy takes it off.
    class FakeHls {
        static isSupported() { return true; }
        static get Events() { return { MANIFEST_PARSED: 'manifestParsed', ERROR: 'hlsError' }; }
        constructor(opts) { this.opts = opts; this.media = null; this.url = null; }
        on() {}
        loadSource(u) { this.url = u; }
        attachMedia(v) { this.media = v; v.src = 'blob:https://openvibe.live/mse'; }
        destroy() { if (this.media) this.media.src = ''; this.media = null; }
    }
    let gate = null;
    const scriptLoads = () => new Promise((resolve) => { gate = resolve; });
    let apiAnswers = {};
    // The clip recorder's source watch (stream-player.js): leaving live pauses the rolling clip buffer.
    let clipSuspends = 0;
    Object.assign(ctx, {
        _clipSourceWatch: { suspend: () => { clipSuspends++; }, resume() {}, stop() {} },
        playerType: 'webrtc', player: null, Hls: FakeHls, Date, Promise,
        loadExternalScriptOnce: () => scriptLoads(),
        api: (p) => (p in apiAnswers ? apiAnswers[p]() : Promise.reject(new Error('no answer for ' + p))),
        console: { log() {}, warn() {}, error: console.error },
    });
    ctx.window.Hls = FakeHls;
    // The bar's model maps the recording part from its own start (dvr-time.js), as the real one does.
    const plainModel = ctx._dvrModel;
    ctx._dvrModel = () => Object.assign(plainModel(), { at: (part, local) => (part ? part.at : (dvrState.activeAt == null ? 0 : dvrState.activeAt)) + local });
    const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
    const openGate = async () => { const g = gate; gate = null; assert.ok(g, 'the playlist player is loading'); g(); await flush(); };

    const H1 = 'https://media.local/hls/1.m3u8';
    const H2 = 'https://media.local/hls/2.m3u8';
    const P9 = 'https://media.local/o/9.m3u8';
    const reset = (extra = {}) => {
        storage.clear();
        document.hidden = false;
        api._dvrRecapHide(false);
        Object.assign(api.dvrRecapState, { away: false, lastPlayhead: null, arrivalPending: false });
        if (ctx.dvrState.dvrHls) ctx.dvrState.dvrHls.destroy();
        video.src = '';
        Object.assign(dvrState, {
            active: true, markers: activeRows, streamStartTime: start, streamId: 's1', epoch: 1, serverNow: 0,
            markerObjectId: 'rec1', markerRevision: 1, isLive: true, markerFlight: null,
            vodId: 11, vodFile: '/api/vods/11/file', fileVod: 11, hlsUrl: H1, hlsVod: 11, activeAt: 10, activeVod: 11,
            earlier: [], partEnds: {}, playingPart: null, playingFrom: null, dvrSrc: null, dvrHls: null, dvrNative: false,
        }, extra);
        gate = null;
    };
    // The recording part through the player's own attach: playlist loaded, the video loaded at `local`.
    const seek = async (local, part = null) => { ctx.switchToDVR(local, part); if (gate) await openGate(); loaded(local); };
    const leave = () => { api.dvrRecapState.away = false; document.hidden = true; fire('doc', 'visibilitychange'); };
    const back = () => { document.hidden = false; fire('doc', 'visibilitychange'); };
    const offered = () => (panel.hidden ? [] : Array.from(api.dvrRecapState.rows, (r) => r.streamSec));
    const toLive = () => { dvrState.isLive = true; dvrState.playingFrom = null; };
    const S = (sec) => start + sec * 1000;

    ctx.currentChannelUsername = 'Alex';
    ctx.location.pathname = '/@Alex';
    api.dvrRecapState.page = 'channel';
    activeRows = [40, 120, 150, 200, 250, 280, 290, 320, 360, 400].map(mkRow);
    reset();

    nowMs = S(420);
    assert.strictEqual(Math.round(api._dvrRecapWatchedMs()), Math.round(nowMs), 'at live, the watched moment is the live edge');
    await seek(100);
    assert.deepStrictEqual({ ...dvrState.playingFrom }, { src: H1, t: 100, vodId: 11 }, 'the player records the source it gave the video');
    assert.strictEqual(clipSuspends, 1, 'leaving live pauses the live clip buffer');
    assert.strictEqual(api._dvrRecapWatchedMs(), S(110), 'rewound, the watched moment is the playhead: its recording\'s start (10 s) + 100 s');
    video.currentTime = 9999;
    assert.strictEqual(Math.round(api._dvrRecapWatchedMs()), Math.round(nowMs), 'never later than the verified live moment');
    // A playhead that cannot be verified is not a position, and never the live edge.
    for (const [what, set] of [
        ['an unreadable currentTime', () => { video.currentTime = NaN; }],
        ['a source still loading (no frame at the playhead)', () => { video.readyState = 1; }],
        ['a seek under way', () => { video.seeking = true; }],
        ['no DVR source attached', () => { dvrState.dvrSrc = null; }],
        ['nothing recorded as given', () => { dvrState.playingFrom = null; }],
        ['the playlist player not on the element', () => { dvrState.dvrHls.media = null; }],
        ['the history not placing that recording', () => { dvrState.activeVod = 12; }],
    ]) {
        reset(); await seek(100);
        set();
        assert.strictEqual(api._dvrRecapWatchedMs(), null, what + ' waits instead of guessing');
    }
    reset(); await seek(100);

    // Rewound, hide the tab, close it, come back later to a new player at live.
    leave();
    assert.strictEqual(api._dvrRecapLoadLast(), S(110), 'the departure checkpoint is where the viewer was watching');
    assert.strictEqual(storage.get('ov.dvr.lastWatched:alex'), `${S(420)},${S(110)}`, 'and when they left, on the verified clock');
    // previous-release: a tab still on it shares this storage and reads the checkpoint as one number
    // (`Number(localStorage.getItem(key)) || 0`): it is the live moment the viewer left at, as that release wrote it.
    assert.strictEqual(Number(storage.get('ov.dvr.lastSeen:alex')) || 0, S(420), 'previous-release: the checkpoint stays one number it can read');
    {
        const kept = new Map(storage);
        storage.set('ov.dvr.lastSeen:alex', String(S(430)));   // that older tab leaves later and writes its own
        assert.strictEqual(api._dvrRecapLoadLast(), S(430), 'previous-release: a watched moment saved with another checkpoint is not used');
        storage.clear(); for (const [k, v] of kept) storage.set(k, v);
    }
    fire('win', 'pagehide');
    assert.strictEqual(api._dvrRecapLoadLast(), S(110));
    nowMs = S(480);
    toLive();
    back();
    assert.deepStrictEqual(offered(), [280, 290, 320, 360, 400],
        'a viewer who left while rewound is offered the newest five highlights since their playhead, not only those after live');

    // Still rewound and paused on return: nothing was missed.
    reset(); nowMs = S(420); await seek(100);
    leave();
    nowMs += 300 * 1000;
    back();
    assert.deepStrictEqual(offered(), [], 'a paused rewound player missed nothing while hidden');

    // Still rewound but kept playing while hidden: only the highlights it played past.
    reset(); nowMs = S(420); await seek(100);
    leave();
    nowMs += 100 * 1000; video.currentTime = 200;
    back();
    assert.deepStrictEqual(offered(), [120, 150, 200], 'only the highlights between the departure playhead and the current playhead');

    // away-clock: how long the viewer was away is the wall clock, which highlights they missed is the playhead.
    // Away 5 s, rewound far behind live, back at live (a seek jump): not away long enough, nothing is offered.
    reset(); nowMs = S(420); await seek(100);
    leave();
    nowMs += 5 * 1000;
    toLive();
    back();
    assert.deepStrictEqual(offered(), [], 'away-clock: a 5 s absence offers nothing, however far the playhead jumped');
    // Away 5 s, back rewound at a later point (a seek while away): still only 5 s away.
    reset(); nowMs = S(420); await seek(100);
    leave();
    nowMs += 5 * 1000;
    await seek(300);
    back();
    assert.deepStrictEqual(offered(), [], 'away-clock: a 5 s absence with a forward seek offers nothing');
    // Away 45 s while the rewound playhead moved 20 s (buffering): away long enough, and what it passed is offered.
    reset(); nowMs = S(420); await seek(100);
    leave();
    nowMs += 45 * 1000; video.currentTime = 120;
    back();
    assert.deepStrictEqual(offered(), [120], 'away-clock: 45 s away with 20 s of rewound progress offers the +120 s it passed');
    // An older single-number checkpoint is both moments.
    reset(); nowMs = S(420);
    storage.set('ov.dvr.lastSeen:alex', String(S(100)));
    api.dvrRecapState.arrivalPending = true;
    api._dvrRecapCheck();
    assert.deepStrictEqual(offered(), [280, 290, 320, 360, 400], 'an older checkpoint still works');

    // A playhead still loading on return does not consume the arrival: it waits, and decides on the verified one.
    reset(); nowMs = S(420); await seek(100);
    leave();                                          // checkpoint: stream 110 s
    nowMs += 300 * 1000;
    video.readyState = 0; video.currentTime = 0;      // the source is being (re)attached on return
    back();
    assert.strictEqual(panel.hidden, true, 'nothing is decided on a loading playhead');
    assert.strictEqual(api.dvrRecapState.arrivalPending, true, 'the arrival is still pending while the playhead loads');
    loaded(290);                                      // loaded: stream 300 s
    tick();
    assert.deepStrictEqual(offered(), [150, 200, 250, 280, 290], 'the 3 s poll offers what the verified playhead passed once it can be read');

    // An unreadable playhead on return never offers highlights still ahead of the viewer (+200 while at +176).
    reset(); nowMs = S(420); await seek(100);
    leave();
    nowMs += 100 * 1000; video.currentTime = NaN;
    back();
    assert.deepStrictEqual(offered(), [], 'no offer from an unreadable playhead');
    assert.strictEqual(api.dvrRecapState.arrivalPending, true);
    video.currentTime = 166;                          // stream 176 s
    tick();
    assert.deepStrictEqual(offered(), [120, 150], 'only up to where the viewer verifiably is: +200 is still ahead of them');

    // A departure that finds the playhead loading checkpoints the seek it asked for, or a later verified reading of the
    // same source; never the live edge and never a reading of what the video was given before.
    reset(); nowMs = S(420); await seek(100);
    video.readyState = 1;
    leave();
    assert.strictEqual(api._dvrRecapLoadLast(), S(110), 'loading: the stream second the seek asked for');
    reset(); nowMs = S(420); await seek(100);
    video.currentTime = 150;
    tick();                                           // the poll's verified reading: stream 160 s
    video.seeking = true;
    leave();
    assert.strictEqual(api._dvrRecapLoadLast(), S(160), 'a later verified reading of the same source wins');
    back();
    reset(); nowMs = S(420); await seek(150);
    tick();                                           // a reading at stream 160 s
    ctx.switchToDVR(50);                              // a new seek within the same playlist: a new record
    video.seeking = true;
    leave();
    assert.strictEqual(api._dvrRecapLoadLast(), S(60), 'a reading from before a new seek is not reused');
    video.seeking = false;
    back();

    // mixed-rollover: the stream rolls from VOD 11 (from stream 0 s) to VOD 12 (from +200 s) while the viewer seeks.
    // The player's poll sets the new VOD and its file before its playlist is known, then the playlist, then the history
    // (the recording part first, the earlier parts after their own reads). Every reading maps through the recording the
    // video actually plays, by the history's own row for it, or waits.
    activeRows = [100, 150, 180, 360, 400].map(mkRow);
    reset({ markers: activeRows, activeAt: 0, activeVod: 11 });
    nowMs = S(420);
    Object.assign(dvrState, { vodId: 12, vodFile: '/api/vods/12/file', fileVod: 12 });   // the new VOD, its playlist unknown yet
    ctx.switchToDVR(145);                             // the seek attaches the playlist known now: VOD 11's
    assert.strictEqual(dvrState.playingFrom.vodId, 11, 'mixed-rollover: the record names the VOD of the playlist given, not the new one');
    assert.strictEqual(api._dvrRecapWatchedMs(), null, 'mixed-rollover: no reading before the playlist player is on the element');
    await openGate();
    loaded(145);
    assert.strictEqual(api._dvrRecapWatchedMs(), S(145), 'mixed-rollover: +145 s in VOD 11');
    Object.assign(dvrState, { hlsUrl: H2, hlsVod: 12 });                                   // live-info for VOD 12 lands
    assert.strictEqual(api._dvrRecapWatchedMs(), S(145), 'mixed-rollover: the new playlist does not move the old one\'s reading');
    // The history: the recording part is placed first; VOD 11's own end is still being read.
    let endRead = null;
    apiAnswers = {
        '/streams/s1/history': () => Promise.resolve({ started_at: new Date(start).toISOString(), now_sec: 420, parts: [
            { vod_id: 11, at: 0, end: null, src: 'https://media.local/o/11.m3u8', hls: true, recording: false },
            { vod_id: 12, at: 200, end: null, src: null, hls: false, recording: true },
        ] }),
        '/vods/11/live-info': () => new Promise((resolve) => { endRead = resolve; }),
    };
    const historyRead = ctx._pollDvrParts('s1');
    await flush();
    assert.ok(endRead && dvrState.activeAt === 200 && dvrState.activeVod === 12 && dvrState.earlier.length === 0, 'the history is half applied');
    assert.strictEqual(api._dvrRecapWatchedMs(), null, 'mixed-rollover: VOD 11 is not mapped through VOD 12\'s +200 s start');
    leave();                                          // a departure now: the last verified reading of what it plays
    assert.strictEqual(api._dvrRecapLoadLast(), S(145), 'mixed-rollover: the departure checkpoint is +145 s, not +345 s');
    nowMs = S(480);
    back();
    assert.strictEqual(panel.hidden, true, 'mixed-rollover: nothing is decided while the old recording is unplaced');
    assert.strictEqual(api.dvrRecapState.arrivalPending, true, 'mixed-rollover: the arrival is preserved');
    endRead({ isRecording: false, duration: 198 });
    await historyRead;
    assert.strictEqual(dvrState.earlier.length, 1, 'the history is applied');
    video.currentTime = 205;                          // it kept playing VOD 11 while away: stream 205 s
    tick();
    assert.deepStrictEqual(offered(), [150, 180], 'mixed-rollover: what VOD 11 played past (+150, +180), not +360/+400 (+405 s is wrong)');

    // mixed-rollover, delayed readiness: from VOD 11's file (no playlist) to an earlier part's playlist. Until its player
    // is on the element, the element still plays the file: that is not the part's playhead.
    reset({ hlsUrl: null, activeAt: 100, activeVod: 11, earlier: [{ vodId: 9, at: 30, end: 90, src: P9, hls: true, playable: true }] });
    nowMs = S(420);
    await seek(145);
    assert.strictEqual(dvrState.playingFrom.src, '/api/vods/11/file');
    assert.strictEqual(api._dvrRecapWatchedMs(), S(245), 'the file of VOD 11, from +100 s');
    ctx.switchToDVR(20, dvrState.earlier[0]);
    video.currentTime = 146;                          // the file plays on while the part's player loads
    assert.strictEqual(api._dvrRecapWatchedMs(), null, 'mixed-rollover: the file\'s playhead is never read as the part\'s');
    leave();
    assert.strictEqual(api._dvrRecapLoadLast(), S(50), 'mixed-rollover: a departure then saves the part\'s seek, not +176 s');
    back();
    await openGate();
    loaded(25);
    assert.strictEqual(api._dvrRecapWatchedMs(), S(55), 'the part, once its player is on the element: +30 s + 25 s');

    // The player pairs each source with its VOD where it learns it, and going live or a reset forgets the record.
    assert.match(player, /dvrState\.hlsUrl = hlsUrl;\n\s*dvrState\.hlsVod = vod\.id;/, 'the playlist with its VOD');
    assert.match(player, /dvrState\.vodFile = `[^`]+`;\n\s*dvrState\.fileVod = vod\.id;/, 'the file with its VOD');
    assert.match(player, /dvrState\.activeAt = rec \? rec\.at : null;\n\s*dvrState\.activeVod = rec \? rec\.vod_id : null;/, 'the recording part\'s start with its VOD');
    assert.match(extract('jumpToLive'), /dvrState\.playingFrom = null;/, 'going live forgets the source given');
    assert.match(extract('destroyDVR'), /dvrState\.playingFrom = dvrState\.activeVod = dvrState\.hlsVod = dvrState\.fileVod = null;/, 'a reset forgets it all');

    // on-screen: a decision that has to wait (a playhead still loading, a slow marker feed) is about the moment the
    // viewer came back. What plays on screen while it waits was watched, not missed, and is not time away.
    activeRows = [40, 120, 150, 200, 250, 280, 290, 320, 360, 400].map(mkRow);
    // Rewound: back at stream 190 s with the playhead still loading; it is readable 60 s later at stream 250 s.
    reset({ markers: activeRows }); nowMs = S(420); await seek(100);
    leave();                                          // checkpoint: stream 110 s
    nowMs += 120 * 1000; video.currentTime = 180; video.readyState = 1;
    back();
    assert.strictEqual(api.dvrRecapState.arrivalPending, true, 'on-screen: the arrival waits for the playhead');
    nowMs += 60 * 1000; loaded(240);
    tick();
    assert.deepStrictEqual(offered(), [120, 150], 'on-screen: +200 and +250 played on screen after the return, they were not missed');
    // At live, the marker feed is slow: away 20 s, then 20 s on screen while it loads. 20 s is not long enough away.
    reset({ markers: activeRows }); nowMs = S(300);
    leave();
    nowMs = S(320);
    dvrState.markerFlight = {};
    back();
    nowMs = S(340);
    dvrState.markerFlight = null;
    tick();
    assert.deepStrictEqual(offered(), [], 'on-screen: a 20 s absence is not made 40 s by a slow marker feed');
    // At live, away 60 s, then 20 s on screen while the feed loads, and a highlight is made live in that time.
    reset({ markers: activeRows }); nowMs = S(300);
    leave();
    nowMs = S(360);
    dvrState.markerFlight = {};
    back();
    nowMs = S(380);
    activeRows = activeRows.concat(mkRow(370));
    dvrState.markerFlight = null;
    tick();
    assert.deepStrictEqual(offered(), [320, 360], 'on-screen: the +370 highlight the viewer watched live is not offered');
    // A new departure starts a new absence: its arrival is measured afresh.
    api._dvrRecapHide(false);
    leave();
    nowMs = S(420);
    back();
    assert.deepStrictEqual(offered(), [400], 'on-screen: the next return is measured from its own arrival');

    ctx._dvrModel = plainModel;
    box.removeChild(video);
    console.log('dvr-recap: departures, canonical channel, revalidation, playback, position and feature wiring pass');
})().catch((err) => { console.error(err); process.exit(1); });

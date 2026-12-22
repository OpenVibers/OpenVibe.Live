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

// The viewer's own position: leaving while rewound checkpoints the verified playhead (through the recording actually
// attached), not the live edge, so the highlights between where they were watching and live are offered; a player still
// rewound on return only owes what it played past while hidden; a playhead still loading is waited for, never guessed.
{
    const OVDvrTime = require('../public/js/dvr-time.js');
    storage.clear();
    activeRows = [40, 120, 150, 200, 250, 280, 290, 320, 360, 400].map(mkRow);
    Object.assign(dvrState, { active: true, markers: activeRows, streamStartTime: start, streamId: 's1', epoch: 1, serverNow: 0,
        markerObjectId: 'rec1', markerRevision: 1, activeAt: start, vodId: 11, hlsUrl: 'https://media.local/hls/1.m3u8', isLive: true,
        playingPart: null, markerFlight: null, earlier: [], dvrSrc: null, playingFrom: null });
    ctx.currentChannelUsername = 'Alex';
    ctx.location.pathname = '/@Alex';
    api.dvrRecapState.page = 'channel';
    api._dvrRecapHide(false);
    api.dvrRecapState.away = false;
    api.dvrRecapState.lastPlayhead = null;
    const video = makeEl('video'); video.id = 'video-element'; video.currentTime = 100; video.readyState = 4; video.seeking = false;
    box.appendChild(video);
    const plainModel = ctx._dvrModel;
    const atCalls = [];
    ctx._dvrModel = () => Object.assign(plainModel(), { at: (part, local) => { atCalls.push(part); return local + 10; } });
    // What switchToDVR records when it attaches the recording part (VOD 11, starting at stream 10 s here) at 100 s.
    const attach = (local, vodId = 11, at = 10) => {
        dvrState.isLive = false;
        dvrState.dvrSrc = dvrState.hlsUrl;
        dvrState.playingFrom = { vodId, at, targetSec: at + local };
        video.currentTime = local;
    };
    const leave = () => { api.dvrRecapState.away = false; document.hidden = true; fire('doc', 'visibilitychange'); };
    const back = () => { document.hidden = false; fire('doc', 'visibilitychange'); };
    const offered = () => (panel.hidden ? [] : Array.from(api.dvrRecapState.rows, (r) => r.streamSec));

    nowMs = start + 420 * 1000;
    assert.strictEqual(Math.round(api._dvrRecapWatchedMs()), Math.round(nowMs), 'at live, the watched moment is the live edge');
    attach(100);
    assert.strictEqual(api._dvrRecapWatchedMs(), start + 110 * 1000, 'rewound, the watched moment is the playhead in stream time');
    assert.strictEqual(atCalls[atCalls.length - 1], null, 'the bar\'s own recording part maps through the bar model');
    video.currentTime = 9999;
    assert.strictEqual(Math.round(api._dvrRecapWatchedMs()), Math.round(nowMs), 'never later than the verified live moment');
    // A playhead that cannot be verified is not a position, and never the live edge.
    for (const [what, set] of [
        ['an unreadable currentTime', () => { video.currentTime = NaN; }],
        ['a source still loading (no frame at the playhead)', () => { video.readyState = 1; }],
        ['a seek under way', () => { video.seeking = true; }],
        ['no DVR source attached', () => { dvrState.dvrSrc = null; }],
        ['nothing recorded as attached', () => { dvrState.playingFrom = null; }],
    ]) {
        attach(100); video.readyState = 4; video.seeking = false;
        set();
        assert.strictEqual(api._dvrRecapWatchedMs(), null, what + ' waits instead of guessing');
    }
    attach(100); video.readyState = 4; video.seeking = false;

    // Rewound, hide the tab, close it, come back later to a new player at live.
    leave();
    assert.strictEqual(api._dvrRecapLoadLast(), start + 110 * 1000, 'the departure checkpoint is where the viewer was watching');
    fire('win', 'pagehide');
    assert.strictEqual(api._dvrRecapLoadLast(), start + 110 * 1000);
    nowMs = start + 430 * 1000;
    dvrState.isLive = true; dvrState.playingFrom = null;
    back();
    assert.deepStrictEqual(offered(), [280, 290, 320, 360, 400],
        'a viewer who left while rewound is offered the newest five highlights since their playhead, not only those after live');
    api._dvrRecapHide(false);

    // Still rewound and paused on return: nothing was missed.
    storage.clear();
    attach(100);
    leave();
    nowMs += 300 * 1000;
    back();
    assert.deepStrictEqual(offered(), [], 'a paused rewound player missed nothing while hidden');

    // Still rewound but kept playing while hidden: only the highlights it played past.
    storage.clear();
    attach(100);
    leave();
    video.currentTime = 200;
    back();
    assert.deepStrictEqual(offered(), [120, 150, 200], 'only the highlights between the departure playhead and the current playhead');
    api._dvrRecapHide(false);

    // (2) A playhead still loading on return does not consume the arrival: it waits, and decides on the verified one.
    storage.clear();
    nowMs = start + 420 * 1000;
    attach(100);
    leave();                                          // checkpoint: stream 110 s
    video.readyState = 0; video.currentTime = 0;      // the source is being (re)attached on return
    back();
    assert.strictEqual(panel.hidden, true, 'nothing is decided on a loading playhead');
    assert.strictEqual(api.dvrRecapState.arrivalPending, true, 'the arrival is still pending while the playhead loads');
    video.readyState = 4; video.currentTime = 290;   // loaded: stream 300 s
    tick();
    assert.deepStrictEqual(offered(), [120, 150, 200, 250, 280, 290].slice(-5),
        'the 3 s poll offers what the verified playhead passed once it can be read');
    api._dvrRecapHide(false);

    // (2) An unreadable playhead on return never offers highlights still ahead of the viewer (+200 while at +176).
    storage.clear();
    attach(100);
    leave();
    video.currentTime = NaN;
    back();
    assert.deepStrictEqual(offered(), [], 'no offer from an unreadable playhead');
    assert.strictEqual(api.dvrRecapState.arrivalPending, true);
    video.currentTime = 166;                          // stream 176 s
    tick();
    assert.deepStrictEqual(offered(), [120, 150], 'only up to where the viewer verifiably is: +200 is still ahead of them');
    api._dvrRecapHide(false);

    // A departure that finds the playhead loading checkpoints the seek it asked for, or a later verified reading of the
    // same source; never the live edge (that would drop the highlights between) and never an older source's reading.
    storage.clear();
    attach(100);
    video.readyState = 1;
    leave();
    assert.strictEqual(api._dvrRecapLoadLast(), start + 110 * 1000, 'loading: the stream second the seek asked for');
    back();
    storage.clear();
    attach(100);
    video.readyState = 4; video.currentTime = 150;
    tick();                                           // the poll's verified reading: stream 160 s
    video.seeking = true;
    leave();
    assert.strictEqual(api._dvrRecapLoadLast(), start + 160 * 1000, 'a later verified reading of the same source wins');
    video.seeking = false;
    back();
    storage.clear();
    attach(50);                                       // a new seek: the old reading is for another attachment
    video.readyState = 1;
    leave();
    assert.strictEqual(api._dvrRecapLoadLast(), start + 60 * 1000, 'a reading from before a new seek is not reused');
    video.readyState = 4;
    back();
    api._dvrRecapHide(false);

    // (1) Rollover: the viewer watches the recording (VOD 11, from stream 0 s) at +145 s when the stream rolls to a new
    // part (VOD 12, from +200 s). The video keeps playing VOD 11, so +145 s stays +145 s, not 200 + 145 = +345 s, and
    // the +150/+180 highlights are still offered.
    storage.clear();
    activeRows = [100, 150, 180, 360, 400].map(mkRow);
    dvrState.markers = activeRows;
    const recStart = () => (dvrState.activeAt == null ? 0 : dvrState.activeAt);
    ctx._dvrModel = () => {
        const real = OVDvrTime.model({ parts: dvrState.earlier, recordingStart: recStart(), recorded: 1000, liveEdge: (nowMs - start) / 1000 });
        return Object.assign(plainModel(), { at: real.at });
    };
    Object.assign(dvrState, { activeAt: 0, vodId: 11, earlier: [] });
    nowMs = start + 300 * 1000;
    attach(145, 11, 0);
    assert.strictEqual(api._dvrRecapWatchedMs(), start + 145 * 1000, 'before the rollover: +145 s');
    Object.assign(dvrState, { activeAt: 200, vodId: 12, hlsUrl: 'https://media.local/hls/2.m3u8',
        earlier: [{ vodId: 11, at: 0, end: 198, src: 'https://media.local/o/11.m3u8', hls: true, playable: true }] });
    assert.strictEqual(Math.round(vm.runInContext('_dvrModel()', ctx).at(null, 145)), 345, 'the bar\'s recording part now maps 145 s to +345 s');
    assert.strictEqual(api._dvrRecapWatchedMs(), start + 145 * 1000, 'the attached old recording still maps to +145 s');
    leave();
    assert.strictEqual(api._dvrRecapLoadLast(), start + 145 * 1000, 'the departure checkpoint is +145 s, not +345 s');
    nowMs = start + 420 * 1000;
    dvrState.isLive = true; dvrState.playingFrom = null; dvrState.dvrSrc = null;
    back();
    assert.deepStrictEqual(offered(), [150, 180, 360, 400], 'the +150/+180 highlights are offered after a rollover');
    api._dvrRecapHide(false);
    // Rolled with no history row for the old VOD: its own recorded start. An earlier part maps by its own start.
    Object.assign(dvrState, { earlier: [] });
    attach(145, 11, 0);
    assert.strictEqual(api._dvrRecapWatchedMs(), start + 145 * 1000, 'the old recording\'s recorded start when the history lost it');
    dvrState.playingPart = { vodId: 9, at: 30, end: 90 };
    dvrState.playingFrom = { vodId: 9, at: 30, targetSec: 50 };
    video.currentTime = 20;
    assert.strictEqual(api._dvrRecapWatchedMs(), start + 50 * 1000, 'an earlier part maps by its own start');

    ctx._dvrModel = plainModel;
    box.removeChild(video);
    Object.assign(dvrState, { isLive: true, playingPart: null, playingFrom: null, dvrSrc: null, activeAt: start, vodId: 11,
        hlsUrl: 'https://media.local/hls/1.m3u8', earlier: [] });
    api.dvrRecapState.away = false;
}

// The player records what it actually attached: switchToDVR stores the recording's VOD, its start and the seek's
// stream second (an earlier part's own), and going live or resetting clears it.
{
    const player = read('public/js/stream-player.js');
    const extract = (name) => {
        const m = new RegExp('function ' + name + '\\(').exec(player);
        assert.ok(m, name + '() must exist');
        let i = player.indexOf('{', player.indexOf(')', m.index));
        for (let depth = 0; i < player.length; i++) {
            if (player[i] === '{') depth++;
            else if (player[i] === '}' && --depth === 0) return player.slice(m.index, i + 1);
        }
        throw new Error('unbalanced ' + name);
    };
    const v = { style: {}, srcObject: null };
    const pctx = {
        Math, Number, console: { log() {} },
        document: { getElementById: (id) => (id === 'video-element' ? v : null) },
        dvrState: { isLive: true, activeAt: 200, vodId: 12, hlsUrl: 'https://media.local/hls/2.m3u8', playingPart: null },
        playerType: 'webrtc', player: null,
        _dvrRecordingReady: () => true, _playDvrHls: () => {}, _playDvrFile: () => {},
    };
    vm.createContext(pctx);
    vm.runInContext(extract('switchToDVR'), pctx);
    vm.runInContext('switchToDVR(45)', pctx);
    assert.deepStrictEqual({ ...pctx.dvrState.playingFrom }, { vodId: 12, at: 200, targetSec: 245 }, 'the recording part as attached');
    vm.runInContext('switchToDVR(5, { vodId: 9, at: 30, end: 90, src: "https://media.local/o/9.m3u8", hls: true })', pctx);
    assert.deepStrictEqual({ ...pctx.dvrState.playingFrom }, { vodId: 9, at: 30, targetSec: 35 }, 'an earlier part as attached');
    assert.match(extract('jumpToLive'), /dvrState\.playingFrom = null;/, 'going live forgets the attached source');
    assert.match(extract('destroyDVR'), /dvrState\.playingFrom = null;/, 'a reset forgets the attached source');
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

console.log('dvr-recap: departures, canonical channel, revalidation, playback and feature wiring pass');

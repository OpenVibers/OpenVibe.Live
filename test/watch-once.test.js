'use strict';
/**
 * One ask to watch at a time (12-10: the playback rig on a real stream, and the server's log for that viewer: "SFU
 * viewer ready" twice in a second, then "consume error: Transport not found" and ~3 s lost). A socket that opens asks
 * by itself; the return to the page asked again right behind it, and the server built a second transport and dropped
 * the first mid-setup. Checked here:
 *   - sendPlayerSignal (run as written) notes when this socket asked to watch, and _watchedJustNow says so for 3 s,
 *     only for the same socket;
 *   - the return to the page leaves a fresh ask (or a pending one) alone; the rewatch timer does too, and arms the
 *     answer timeout instead.
 *
 *   node test/watch-once.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'stream-player.js'), 'utf8');
const piece = src.slice(src.indexOf('function sendPlayerSignal(msg) {'), src.indexOf('\nfunction isValidIceServerUrl('));
assert.ok(piece.includes('function _watchedJustNow('), 'found both functions');

let t = 1000000;
const sent = [];
const ctx = { Date: { now: () => t }, JSON, WebSocket: { OPEN: 1 }, PLAYER_SIGNALING_MAX_BUFFERED_AMOUNT: 1 << 20 };
vm.createContext(ctx);
vm.runInContext(`var player = null;\n${piece}\nthis.send = sendPlayerSignal; this.just = _watchedJustNow; this.set = (p) => { player = p; };`, ctx);
const ws1 = { readyState: 1, bufferedAmount: 0, send: (m) => sent.push(m) };
ctx.set({ ws: ws1 });
assert.strictEqual(ctx.just(), false, 'nothing asked yet');
assert.strictEqual(ctx.send({ type: 'sfu-viewer-keyframe' }), true);
assert.strictEqual(ctx.just(), false, 'only a watch counts');
ctx.send({ type: 'watch' });
assert.strictEqual(ctx.just(), true, 'just asked');
t += 2500;
assert.strictEqual(ctx.just(), true, 'within 3 s');
assert.strictEqual(ctx.just(2000), false, 'the rewatch timer looks 2 s back');
t += 600;
assert.strictEqual(ctx.just(), false, 'after 3 s it may ask again');
ctx.send({ type: 'watch' });
const ws2 = { readyState: 1, bufferedAmount: 0, send: (m) => sent.push(m) };
ctx.set(Object.assign({ ws: ws2 }, { _watchSentAt: { ws: ws1, at: t } }));
assert.strictEqual(ctx.just(), false, 'an ask on an old socket says nothing about the new one');

// the two callers leave a fresh ask alone
assert.match(src, /if \(_watchedJustNow\(2000\)\) \{ startWatchOfferTimeout\(\); return; \}/, 'the rewatch timer: no second ask, the answer timeout armed');
// Every way back to a picture after a return, a wake or a network change goes through one function, and that one asks first whether an ask
// is fresh, pending or being set up (12-29: _watchAgain; before, the return to the page had the only copy of the rule).
const again = src.slice(src.indexOf('const _watchAgain = (why, state) => {'), src.indexOf('const _lookAfterWake = async'));
assert.match(again, /^const _watchAgain = [^\n]*\n(?:\s*\/\/[^\n]*\n)*\s*if \(_viewerRewatchTimer \|\| _watchedJustNow\(\) \|\| _sfuViewerSetupInProgress\) return;/, 'one place to ask again, and it leaves a fresh ask alone');
assert.strictEqual(again.split("sendPlayerSignal({ type: 'watch' })").length - 1, 1);
// (to where the session attaches to the page's life: ov-playback-life.js, or ov-wake.js alone in the embed, 12-30)
const backEnd = src.indexOf('const lifeHost = window.OVPlaybackLife || window.OVWake;');
assert.ok(backEnd > src.indexOf('const _lookAfterWake = async'), 'the wake code ends where the session attaches');
const back = src.slice(src.indexOf('const _lookAfterWake = async'), backEnd);
assert.ok(back.includes("if (state !== 'connected') { _watchAgain(why, state || 'none'); return; }"), 'the return to the page: no second ask');
assert.ok((back.match(/_watchAgain\(/g) || []).length >= 3 && !back.includes("type: 'watch'"), 'nothing there asks past it');
console.log('watch-once: one ask to watch at a time per socket: passed');

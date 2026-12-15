'use strict';
/**
 * A phone watching a live stream (12-15, after the owner's "my gf's phone got so hot"; measured with
 * agents/tools/live-phone-harness/heatview.js, a phone viewer of a WebRTC stream from the studio):
 * - the playing video kept filter: blur(0) saturate(1), transform: scale(1) and will-change from its reveal for the whole
 *   watch, and the player's viewer and uptime pills blurred the picture behind them: either keeps a phone's video off its
 *   hardware video layer, the GPU compositing every frame;
 * - a chat whose sign-in Chat refused (a token Live still accepts) rebuilt itself 69 times in 10 s, history, emotes and
 *   the feed card fetched each time, for as long as the page stayed open (now: a re-check at most once a minute).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const css = read('public/css/features/channel.css');

const revealed = css.match(/\.video-container #video-canvas\.is-revealed,\s*\.video-container #video-element\.is-revealed \{([^}]*)\}/);
assert.ok(revealed, 'the revealed video rule');
assert.ok(/filter: none;/.test(revealed[1]) && /transform: none;/.test(revealed[1]) && /will-change: auto;/.test(revealed[1]),
    'a revealed video carries no filter, transform or will-change (a phone can put it on its video layer)');
assert.ok(!/filter: blur\(0\) saturate\(1\);/.test(revealed[1]), 'not the no-op filter that held it off the video layer');

const pills = css.match(/\.video-controls \.viewer-badge, \.video-controls \.uptime-badge \{([^}]*)\}/);
assert.ok(pills, "the player's pills");
assert.ok(!/backdrop-filter/.test(pills[1]), "the player's pills never blur the picture behind them");

const chat = read('public/js/chat.js');
assert.ok(/const CHAT_REAUTH_EVERY_MS = 60000;/.test(chat), 'a refused sign-in is checked again at most once a minute');
assert.ok(/if \(typeof loadUser === 'function' && Date\.now\(\) - _chatReauthAt >= CHAT_REAUTH_EVERY_MS\) \{\s*_chatReauthAt = Date\.now\(\);/.test(chat),
    'the re-check (and its reconnect) is rate-limited');

console.log('viewer-battery: the playing video free of filters and blurs over it, a refused chat sign-in never loops');

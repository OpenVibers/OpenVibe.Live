'use strict';
// Go-live and Rundown notices in chat are event cards (public/js/chat.js _chatEventOf / renderChatEventCard;
// 2026-11-07, the owner: "improve how these go live chat notifications look and add timestamp ... styled like the
// rest of chat"). What this proves:
//   - Live's go-live row (metadata.kind live_link) and an old text-only row both become a 'live' event with the name
//     and the stream URL; a Rundown row becomes a 'rundown' event with the name, title and episode URL;
//   - only an OpenVibe address is ever a link (a row naming another site is left as plain text);
//   - other system rows (deploys, bans, plain notes) are not events;
//   - the card is built from DOM nodes (no innerHTML of the name or title), shows the time with the viewer's setting,
//     and folds the same person going live again within 15 minutes.
//   node test/chat-event-cards.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'chat.js'), 'utf8');
const start = src.indexOf('const _CHAT_EV_LIVE_RE');
const end = src.indexOf('function _chatEvCss(');
assert.ok(start > 0 && end > start, 'the event code is in chat.js');
const window = { location: { origin: 'https://openvibe.live' } };
const { _chatEventOf } = new Function('window', `${src.slice(start, end)}; return { _chatEventOf };`)(window);

const live = _chatEventOf({ id: 7, message_type: 'system', message: '\u{1F534} moosely is live. Share the stream: https://openvibe.live/@moosely',
    metadata: JSON.stringify({ kind: 'live_link', url: 'https://openvibe.live/@moosely' }), timestamp: '2026-11-07T09:03:00Z' });
assert.deepStrictEqual({ kind: live.kind, name: live.name, url: live.url, key: live.key },
    { kind: 'live', name: 'moosely', url: 'https://openvibe.live/@moosely', key: 'live-row:7' });

// The stream's picture for the card's preview (register #812): Live's own /api/thumbnails/<name> only.
const pic = (thumb) => _chatEventOf({ message_type: 'system', message: 'x', metadata: { kind: 'live_link', url: 'https://openvibe.live/@moosely', thumb } }).thumb;
assert.strictEqual(pic('https://openvibe.live/api/thumbnails/live_3059_17.jpg'), 'https://openvibe.live/api/thumbnails/live_3059_17.jpg');
assert.strictEqual(pic('/api/thumbnails/live_3059_17.jpg'), 'https://openvibe.live/api/thumbnails/live_3059_17.jpg', 'same-site path');
for (const bad of ['https://evil.example/api/thumbnails/a.jpg', 'http://openvibe.live/api/thumbnails/a.jpg', 'https://openvibe.live/avatar/x', 'https://openvibe.live/api/thumbnails/a.jpg?x=1', 'javascript:alert(1)', undefined]) {
    assert.strictEqual(pic(bad), null, `no preview from ${bad}`);
}
assert.strictEqual(live.thumb, null, 'none sent, none drawn');
const old = _chatEventOf({ message_type: 'system', message: '\u{1F534} AmberFieraGames37 is live. Share the stream: https://openvibe.live/@AmberFieraGames37' });
assert.strictEqual(old.kind, 'live'); assert.strictEqual(old.name, 'AmberFieraGames37');

const fromMeta = _chatEventOf({ message_type: 'system', message: 'something else', metadata: { kind: 'live_link', url: 'https://openvibe.live/@iZoR_One' } });
assert.strictEqual(fromMeta.name, 'Someone', 'a person is never read back out of the link (audit D)');
const SUBJ = 'usr_0123456789ABCDEFGHJKMNPQRS';
// The two real producer payloads (02:37): Live posts as OpenVibe.Live and stamps the
// STREAMER in metadata. The sender's own subject/name must never be read as the streamer's.
const SYS_SUBJ = 'usr_0123456789ABCDEFGHJKMNPQRT';
const producerPayload = (extra) => ({ message_type: 'system', username: 'OpenVibe.Live', sender_subject_id: SYS_SUBJ,
    message: '\u{1F534} Izo R is live. Share the stream: https://openvibe.live/@iZoR_One',
    metadata: { kind: 'live_link', url: 'https://openvibe.live/@iZoR_One', name: 'Izo R', username: 'iZoR_One', streamer_subject: SUBJ, ...extra } });
const fromChannel = _chatEventOf(producerPayload({}));       // live-events.js postLiveLink
const fromGlobal = _chatEventOf(producerPayload({ is_global: true })); // live-global.js post
for (const [label, ev] of [['channel producer', fromChannel], ['global producer', fromGlobal]]) {
    assert.strictEqual(ev.name, 'Izo R', `${label}: the name is the streamer's`);
    assert.strictEqual(ev.username, 'iZoR_One', `${label}: the username is the streamer's`);
    assert.strictEqual(ev.subject, SUBJ, `${label}: the subject is the STREAMER's, not the sender's`);
    assert.strictEqual(ev.key, `live-subj:${SUBJ}`, `${label}: cards fold by verified streamer identity`);
}
const sameNameOther = _chatEventOf({ ...producerPayload({}), metadata: { kind: 'live_link', url: 'https://openvibe.live/@other', name: 'Izo R', username: 'other_one', streamer_subject: SYS_SUBJ } });
assert.notStrictEqual(sameNameOther.key, fromChannel.key, 'two people with the same display name keep separate cards');
const legacyMeta = _chatEventOf({ message_type: 'system', username: 'OpenVibe.Live', message: 'x', metadata: { kind: 'live_link', url: 'https://openvibe.live/@iZoR_One', name: 'Izo R', username: 'iZoR_One' } });
assert.strictEqual(legacyMeta.key, 'live-user:izor_one', 'a pre-subject producer row folds by its stamped username');
assert.strictEqual(legacyMeta.subject, null, 'no subject is invented for a legacy row');

const rd = _chatEventOf({ message_type: 'system', message: '\u{1F4F0} goosely: “Second McDoanld\'s Run: Bug Fix Later” at https://openvibe.live/rundown/e/2891',
    metadata: { rundown_episode: 2891, url: 'https://openvibe.live/rundown/e/2891' } });
assert.deepStrictEqual({ kind: rd.kind, name: rd.name, title: rd.title, url: rd.url },
    { kind: 'rundown', name: 'goosely', title: "Second McDoanld's Run: Bug Fix Later", url: 'https://openvibe.live/rundown/e/2891' });

// Rows posted before the wording changed still read as the same card (the parser keeps the old separator as an escape).
const oldRd = _chatEventOf({ message_type: 'system', message: '\u{1F4F0} goosely: “Old episode” \u2192 https://openvibe.live/rundown/e/2890',
    metadata: { rundown_episode: 2890, url: 'https://openvibe.live/rundown/e/2890' } });
assert.deepStrictEqual({ kind: oldRd.kind, name: oldRd.name, title: oldRd.title, url: oldRd.url },
    { kind: 'rundown', name: 'goosely', title: 'Old episode', url: 'https://openvibe.live/rundown/e/2890' });

assert.strictEqual(_chatEventOf({ message_type: 'system', message: '\u{1F534} x is live. Share the stream: https://evil.example/@x' }), null, 'never a link to another site');
assert.strictEqual(_chatEventOf({ message_type: 'system', message: '\u{1F534} x is live. Share the stream: javascript:alert(1)' }), null);
assert.strictEqual(_chatEventOf({ message_type: 'system', message: '🚀 1 update shipped' }), null, 'a deploy row is not an event');
assert.strictEqual(_chatEventOf({ message_type: 'chat', message: '\u{1F534} me is live. Share the stream: https://openvibe.live/@me' }), null, 'a person typing the words is just chat');

// The card: DOM nodes only, the viewer's timestamp setting, the 15-minute fold.
const card = src.slice(src.indexOf('function renderChatEventCard('), src.indexOf('/* ── Deploy notices'));
assert.ok(!/innerHTML\s*=\s*[^;]*ev\.(name|title)/.test(card), 'the name and title never go through innerHTML');
assert.ok(/who\.textContent = ev\.name/.test(card) && /title\.textContent = [^;]*`“\$\{ev\.title\}”/.test(card), 'they are text nodes');
assert.ok(/showTime = !!opts\.isGlobal \|\| !!chatSettings\.showTimestamps/.test(card), 'time: global always, elsewhere the viewer\'s setting');
assert.ok(/_CHAT_EV_FOLD_MS/.test(card) && /\$\{when\.text\} · again/.test(card), 'the same person within 15 minutes updates the card');
// One row a card (the owner, 2026-11-10: the cards took more room than the messages around them).
assert.ok(/line\.appendChild\(meta\)/.test(card), 'the time is on the line, not under it');
assert.ok(/\/avatar\/u\/\$\{ev\.subject\}\?s=64/.test(card), "the streamer's picture by subject first (audit B)");
assert.ok(!/encodeURIComponent\(ev\.username \|\| ev\.name\)/.test(card), 'a display name never looks up an avatar (02:51)');
assert.ok(/ev\.username && \/\^\[A-Za-z0-9_\]\{2,32\}\$/.test(card), 'the username fallback needs the stamped username; legacy rows keep the live dot');
assert.ok(/whoEl\.textContent = ev\.name/.test(src) && /ctaEl\.href = ev\.url/.test(src) && /pic\.src = ev\.thumb/.test(src), 'folding by stable subject refreshes name, Watch link and thumbnail after a rename');
assert.ok(!/chat-ev-copy/.test(src), 'no copy button: the link has its own menu');
const evCss = src.slice(src.indexOf('function _chatEvCss('), src.indexOf('function _chatEvTime('));
assert.ok(/\.chat-ev\{[^}]*flex-shrink:0;[^}]*min-height:36px;margin:6px 0;/.test(evCss), 'a row the height of a message, 6 px from its neighbours, never squeezed by the flex list');
// 12-16 (the owner's shot: "findit…" on The Rundown, its title cut to one line): a Rundown card names its streamer, gives
// the title two lines and puts the time under it; in a line, "on The Rundown" gives way before the name.
assert.ok(/\.chat-ev--rundown \.chat-ev-title,\.chat-ev--vod \.chat-ev-title\{display:-webkit-box;-webkit-line-clamp:2;/.test(evCss), 'the title has two lines');
assert.ok(/\n\.chat-ev-what\{flex:0 1000 auto;min-width:0;/.test(evCss) && /\.chat-ev-line b\{flex:0 1 auto;min-width:0;/.test(evCss), 'the words give way before the name');
assert.ok(/const timeUnder = ev\.kind === 'rundown' \|\| ev\.kind === 'vod';/.test(card) && /sub\.className = 'chat-ev-sub'; sub\.textContent = when\.text;/.test(card), 'a Rundown card\'s time is under its title');
assert.ok(/@container \(max-width:230px\)\{\.chat-ev-cta\{/.test(evCss), 'Read keeps its word in a normal chat column');
assert.ok(/\.chat-ev-cta::after\{content:'';position:absolute;inset:-4px 0\}/.test(evCss), 'the whole row opens it, so the button can be small');
assert.ok(!/prefers-reduced-motion/.test(src.slice(src.indexOf('function _chatEvCss('), src.indexOf('function _chatEvTime('))), 'Calm plays the cards (openvibe-shared 4.183.0); only motion off stops them, by the loader\'s one rule');
// A saved broadcast (server/media-proxy/vod-notify.js): from its metadata, and from the words alone (an old row or a
// relay that kept no metadata); only Live's own address is a link.
const vod = _chatEventOf({ id: 9, message_type: 'system', message: '\u{1F4FC} Maticus saved a broadcast: “Robot rally: the final” (1h 02m) at https://openvibe.live/vod/501',
    metadata: { kind: 'vod_link', url: 'https://openvibe.live/vod/501', vod_id: 501, title: 'Robot rally: the final', duration: 3725 } });
assert.deepStrictEqual({ kind: vod.kind, name: vod.name, title: vod.title, length: vod.length, url: vod.url },
    { kind: 'vod', name: 'Maticus', title: 'Robot rally: the final', length: '1h 02m', url: 'https://openvibe.live/vod/501' });
const vodWords = _chatEventOf({ message_type: 'system', message: '\u{1F4FC} ana saved a broadcast: “Cooking” (12 min) at https://openvibe.live/vod/77' });
assert.deepStrictEqual([vodWords.kind, vodWords.title, vodWords.length], ['vod', 'Cooking', '12 min']);
const vodResumed = _chatEventOf({ id: 10, message_type: 'system', message: '\u{1F4FC} Maticus saved a broadcast: “Robots” (1h 30m) at https://openvibe.live/vod/801',
    metadata: { kind: 'vod_link', url: 'https://openvibe.live/vod/801', vod_id: 801, title: 'Robots', duration: 5400, recording_id: 'med_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W', parts: 3, resumed: 2 } });
assert.deepStrictEqual([vodResumed.resumed, vodResumed.seconds, vodResumed.vodId], [2, 5400, 801]);
assert.ok(/saved a broadcast · resumed \$\{ev\.resumed\}×/.test(src), 'the saved-broadcast card names how many times the stream resumed');
assert.strictEqual(_chatEventOf({ message_type: 'system', message: '\u{1F4FC} x saved a broadcast: “y” (2 min) at https://evil.example/vod/1' }), null, 'another site is never a card link');

console.log('chat event cards: ok');

// One card per recording (12-06, the owner: the channel's "saved a broadcast" card and Global's copy of the same notice
// under it): both copies make the same key, the card code skips a second card with a key it already shows (except
// go-live, which folds by time above), and both Global ("crossfeed") paths turn a notice into a card, not a plain line.
{
    const chan = _chatEventOf({ id: 91704, message_type: 'system', message: '\u{1F4FC} Alex saved a broadcast: \u201cAdeept\u201d (37 min) at https://openvibe.live/vod/6872',
        metadata: { kind: 'vod_link', url: 'https://openvibe.live/vod/6872' } });
    const glob = _chatEventOf({ id: 91705, message_type: 'system', is_global: 1, message: '\u{1F4FC} Alex saved a broadcast: \u201cAdeept\u201d (37 min) at https://openvibe.live/vod/6872',
        metadata: { kind: 'vod_link', url: 'https://openvibe.live/vod/6872' } });
    assert.strictEqual(chan.key, glob.key, 'the channel copy and the Global copy share a key');
    const card = src.slice(src.indexOf('function renderChatEventCard('), src.indexOf('function renderChatEventCard(') + 1200);
    assert.ok(/ev\.kind !== 'live' && container\.querySelector\(`\[data-ev-key=/.test(card), 'a second card with the same key is skipped');
    const hist = src.slice(src.indexOf('for (const it of combined)'), src.indexOf('for (const it of combined)') + 400);
    assert.ok(/_chatEventOf\(it\.m\)/.test(hist) && /renderChatEventCard\(ev/.test(hist), 'history: a Global notice is a card');
    const liveCf = src.slice(src.indexOf('const el = _buildCrossfeedEl(msg);') - 400, src.indexOf('const el = _buildCrossfeedEl(msg);'));
    assert.ok(/_chatEventOf\(msg\)/.test(liveCf) && /renderChatEventCard\(ev/.test(liveCf), 'live: a Global notice is a card');
}
console.log('chat event cards: one card per recording ok');

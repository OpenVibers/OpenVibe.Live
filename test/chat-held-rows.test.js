'use strict';
// A message automod holds back (OpenVibe.Chat docs/automod.md) is a red row with its reason and two buttons for who
// moderates the room; Chat sends `held` to nobody else, and this file never decides it. Such a line is never read
// aloud or played (the streamer's Self TTS speaks into the stream), and every surface that draws it marks it.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { parseHTML } = require('linkedom');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const chat = read('public/js/chat.js');

const from = (name) => { const a = chat.indexOf(`function ${name}(`); assert.ok(a > 0, name); return chat.slice(a, chat.indexOf('\n}\n', a) + 3); };
const section = (a, b) => { const s = chat.indexOf(a), e = chat.indexOf(b, s + a.length); assert.ok(s >= 0 && e > s, `chat.js section: ${a}`); return chat.slice(s, e); };
class El {
    constructor(tag) { this.tag = tag; this.kids = []; this.dataset = {}; this.on = {}; this.className = ''; const set = new Set(); this.classList = { toggle: (c, v) => (v ? set.add(c) : set.delete(c)), contains: (c) => set.has(c) }; }
    appendChild(x) { this.kids.push(x); x.up = this; return x; }
    remove() { this.gone = true; if (this.up) this.up.kids = this.up.kids.filter((k) => k !== this); }
    addEventListener(n, fn) { this.on[n] = fn; }
    querySelector() { return this.kids.find((k) => k.className === 'chat-held-bar') || null; }
    querySelectorAll() { return this.kids.filter((k) => k.tag === 'button'); }
}
const calls = [];
let refuse = null;
const make = new Function('document', 'api', 'toast', `${chat.slice(chat.indexOf('const _HELD_WHY'), chat.indexOf('function _chatMarkHeld('))}${from('_chatMarkHeld')} return _chatMarkHeld;`);
const mark = make({ createElement: (t) => new El(t) }, async (p, o) => { calls.push([p, o.method, o.body.do]); if (refuse) throw refuse; return {}; }, (t) => calls.push(['toast', t]));
const noop = () => {};

(async () => {
    const row = new El('div'); row.dataset.msgId = '77';
    mark(row, 'word');
    assert.ok(row.classList.contains('chat-msg-held'));
    assert.match(row.kids[0].kids[0].textContent, /^Hidden from viewers: racist or hateful words$/);
    mark(row, 'sender');
    assert.strictEqual(row.kids.length, 1, 'marked again: one bar');
    mark(row, 'word');
    const buttons = () => row.kids[0].querySelectorAll('button');
    const press = (label) => buttons().find((b) => b.textContent === label).on.click({ stopPropagation() {} });
    assert.deepStrictEqual(buttons().map((b) => b.textContent), ['Show', 'Delete']);
    refuse = { status: 403, message: 'Only who moderates this room can do that' }; await press('Show');
    assert.ok(row.classList.contains('chat-msg-held') && buttons().every((b) => !b.disabled), 'refused: still held, can be pressed again');
    assert.deepStrictEqual(calls.at(-1), ['toast', 'Only who moderates this room can do that']);
    refuse = null; await press('Show');
    assert.ok(!row.classList.contains('chat-msg-held') && !row.kids.length, 'let through: an ordinary row');
    mark(row, 'word'); await press('Delete');
    assert.ok(row.gone);
    assert.deepStrictEqual(calls.filter((c) => c[1] === 'POST').map((c) => [c[0], c[2]]), [['/chat/held/77', 'show'], ['/chat/held/77', 'show'], ['/chat/held/77', 'delete']]);

    // Two moderators at once, or a retry after an answer that was lost: Chat answers 404 (not held any more, or gone).
    // That is done, not an error to show.
    const toasts = () => calls.filter((c) => c[0] === 'toast').length;
    let before = toasts();
    const late = new El('div'); late.dataset.msgId = '78'; mark(late, 'word');
    refuse = { status: 404, message: 'This line is not held' };
    await late.kids[0].querySelectorAll().find((b) => b.textContent === 'Show').on.click({ stopPropagation() {} });
    assert.ok(!late.classList.contains('chat-msg-held') && !late.kids.length && toasts() === before, 'Show, already let through: an ordinary row, no error');
    const gone = new El('div'); gone.dataset.msgId = '79'; mark(gone, 'word');
    refuse = { status: 404, message: 'No such line' };
    await gone.kids[0].querySelectorAll().find((b) => b.textContent === 'Delete').on.click({ stopPropagation() {} });
    assert.ok(gone.gone && toasts() === before, 'Delete, already deleted: gone, no error');
    refuse = { status: 500, message: 'That did not work. Try again.' }; before = toasts();
    const fail = new El('div'); fail.dataset.msgId = '80'; mark(fail, 'word');
    await fail.kids[0].querySelectorAll().find((b) => b.textContent === 'Show').on.click({ stopPropagation() {} });
    assert.ok(fail.classList.contains('chat-msg-held') && toasts() === before + 1, 'a failure is still a failure');
    refuse = null;

    assert.match(from('buildChatMessageEl'), /if \(msg\.held && msg\.held\.why\) _chatMarkHeld\(el, msg\.held\.why\);\s+return el;/, 'every surface draws it');
    assert.match(from('_friendlyHides'), /\|\| msg\.held\)/, 'the Friendly filter never folds a held row away');

    // ── Never read aloud, never played: the socket's chat, tts, audio and sound frames, and the background socket ──
    const spoken = [];
    const say = (what) => (...a) => spoken.push([what, a[0] && typeof a[0] === 'object' ? a[0].message : a[0]]);
    const tab = vm.createContext({
        currentUser: { id: 1, username: 'streamer' }, chatSettings: { ttsHearWatching: true, ttsHearOwn: true },
        chatSlurPolicy: {}, CHAT_SELF_DELETE_MINUTES: 5, _friendlyNoteNewcomer: noop, _syncOwnTtsLeadership: noop,
        _updateTranslateHint: noop, addRichSystemMessage: noop, esc: (s) => s, applyChannelEmoteScale: noop,
        syncSettingsPanelUI: noop, addSystemMessage: noop, addChatMessage: noop, _chatApplyHeld: noop,
        broadcastState: { settings: { ttsMode: 'self' } }, own: 'broadcast',
        _isTTSEnabledForSource: () => true, isChatTTSEnabled: () => true, isOwnChannelTtsSpeaker: () => true,
        _ownChannelTtsWanted: () => true, isChatSoundsEnabled: () => true, _ttsRecentlyPlayed: () => false,
        speakBroadcastTTS: say('speakBroadcastTTS'), playBroadcastTTSAudio: say('playBroadcastTTSAudio'),
        speakTTS: say('speakTTS'), playTTSAudio: say('playTTSAudio'),
    });
    vm.runInContext(`${section('let _myChatIdentity', '// ── Cross-tab settings sync')}${section('function handleChatMessage(', 'function _friendlyOn(')}${section('function _parseMsgTime(', 'function _buildCrossfeedEl(')}${from('_handleBgBroadcastMessage')}
        function _isViewingOwnBroadcastChat() { return own === 'broadcast'; }
        function _isOwnChannelChat() { return own === 'channel'; }`, tab);
    const send = (fn, body) => { tab.body = JSON.stringify(body); vm.runInContext(`${fn}(JSON.parse(body))`, tab); };
    const frames = (held) => [
        { type: 'chat', id: 5, username: 'v', message: 'chat line' },
        { type: 'tts', id: 6, username: 'v', message: 'tts line' },
        { type: 'tts-audio', id: 7, username: 'v', message: 'tts audio', audio: 'x', mimeType: 'audio/mpeg' },
        { type: 'soundboard-audio', id: 8, username: 'v', message: 'a sound', audio: 'x', mimeType: 'audio/mpeg' },
    ].map((f) => (held ? { ...f, held: { why: 'word' } } : f));
    for (const where of ['broadcast', 'channel', 'watching']) {
        tab.own = where;
        for (const f of frames(true)) send('handleChatMessage', f);
        for (const f of frames(true)) send('_handleBgBroadcastMessage', f);
        assert.deepStrictEqual(spoken, [], `${where}: a held line is never spoken or played`);
    }
    tab.own = 'broadcast';
    for (const f of frames(false)) send('handleChatMessage', f);
    send('_handleBgBroadcastMessage', frames(false)[1]);
    assert.deepStrictEqual(spoken.map((s) => s[1]), ['chat line', 'tts line', 'tts audio', 'a sound', 'tts line'], 'an ordinary line still is');

    // ── The other row builders on the page: Global's lines in a stream's chat, a tip, the fullscreen overlay ──
    const { document } = parseHTML('<html><body><div id="pane"></div></body></html>');
    const pane = document.getElementById('pane');
    const shown = [];
    const page = vm.createContext({
        document, window: { ovChatAiMark: { html: () => '' }, ovVibes: { text: (n) => String(n) } }, CSS: { escape: String },
        chatSettings: { showAllStreamsInStream: true, showGlobalInStream: true }, currentUser: { id: 1 }, currentStreamData: { username: 'here' },
        chatChannelUserId: 0, _loadingHistory: false, _chatHydrating: false, _chatUserScrolledUp: false,
        api: async () => ({}), toast: noop, esc: (s) => String(s), parseEmotes: (s) => s, getBadgeHTML: () => '', getRoleColor: () => '#fff',
        relayColorFor: () => null, ensureReadableColor: (c) => c, _chatLightTheme: () => false, chatPersonLabel: (m) => m.username,
        parseRelayUsername: () => ({}), relayBadgeHTML: () => '', isRelayPlatform: () => false, chatRawUsername: (m) => m.username,
        chatNameAttrs: () => '', chatReplySnippet: (s) => s, _applyKnownDecor: noop, _chatLinkTerms: noop, _parseMsgTime: (t) => new Date(t),
        ovDateText: () => '', _chatMarkRow: (el, m) => { el.dataset.msgId = String(m.id); }, _chatActiveScope: () => 'stream',
        getChatEl: () => ({ messages: pane }), _chatLineExpired: () => false, _chatNoteSocketRow: noop, _chatMessageGone: () => false,
        _chatEventOf: () => null, _chatKeep: () => true, _chatId: (x) => (x == null ? null : String(x)), _deployRowForSurface: (m) => m, _chatRowAlreadyRendered: () => false,
        _chatRowCount: () => 0, _chatDropOldest: noop, _onNewChatMessageWhileScrolledUp: noop, removeMessagesFromDom: noop,
        _chatHoldNotice: noop, scrollChat: noop, scrollChatToBottom: noop, speakTTS: (t) => shown.push(['spoken', t]),
        queueFullscreenChatEntry: (e) => shown.push(['fullscreen', e && e.kind]), buildFullscreenChatEntry: (m) => ({ kind: 'chat', id: m.id }),
        _fcwAddMessage: noop, acTrackUser: noop, chatMode: 'stream', _chatTrim: noop, _chatCacheNoteLive: noop, MAIN_CHAT_MAX_MESSAGES: 500,
        buildChatMessageEl: (m) => { const el = document.createElement('div'); el.className = 'chat-msg'; return el; }, _friendlyHides: () => false,
    });
    vm.runInContext(`${chat.slice(chat.indexOf('const _HELD_WHY'), chat.indexOf('function _chatMarkHeld('))}${from('_chatMarkHeld')}${from('_handleGlobalFeedMessage')}${from('_buildCrossfeedEl')}${from('addDonationMessage')}${from('addChatMessage')}${from('handleChatMessage')}`, page);
    page.body = JSON.stringify({ type: 'chat', id: 41, username: 'g', message: 'held in Global', held: { why: 'word' } });
    vm.runInContext('_handleGlobalFeedMessage(JSON.parse(body))', page);
    const cross = pane.querySelector('[data-msg-id="41"]');
    assert.ok(cross && cross.classList.contains('chat-msg-held') && /Hidden from viewers/.test(cross.textContent), 'Global\'s held line in a stream\'s chat: red, with why');
    page.body = JSON.stringify({ type: 'chat_held', ids: [41], why: null });
    vm.runInContext('_handleGlobalFeedMessage(JSON.parse(body))', page);
    assert.ok(!cross.classList.contains('chat-msg-held') && !cross.querySelector('.chat-held-bar'), 'let through: Global\'s socket says so and the red goes');
    page.body = JSON.stringify({ type: 'chat_held', ids: [41], why: 'word' });
    vm.runInContext('handleChatMessage(JSON.parse(body))', page);
    assert.ok(cross.classList.contains('chat-msg-held'), 'the room socket\'s frame reaches it as well');

    page.body = JSON.stringify({ type: 'donation', id: 42, username: 'd', amount: 50, message: 'held tip words', held: { why: 'word' } });
    vm.runInContext('addDonationMessage(JSON.parse(body))', page);
    const tip = pane.querySelector('[data-msg-id="42"]');
    assert.ok(tip.classList.contains('chat-msg-held') && /Hidden from viewers/.test(tip.textContent), 'a held tip\'s words: red, with why');
    page.body = JSON.stringify({ type: 'chat', id: 43, username: 'c', message: 'held line', held: { why: 'word' } });
    vm.runInContext('addChatMessage(JSON.parse(body))', page);
    // TTS for tips is on: a held tip is not read, and neither it nor a held line goes to the fullscreen overlay as an ordinary one.
    document.getElementById = (id) => (id === 'tts-checkbox' ? { checked: true } : null);
    page.body = JSON.stringify({ type: 'donation', id: 44, username: 'd', amount: 5, message: 'held again', held: { why: 'word' } });
    vm.runInContext('addDonationMessage(JSON.parse(body))', page);
    assert.deepStrictEqual(shown, [], 'nothing held is spoken or put in the fullscreen overlay');
    page.body = JSON.stringify({ type: 'donation', id: 45, username: 'd', amount: 5, message: 'thanks' });
    vm.runInContext('addDonationMessage(JSON.parse(body))', page);
    page.body = JSON.stringify({ type: 'chat', id: 46, username: 'c', message: 'hello' });
    vm.runInContext('addChatMessage(JSON.parse(body))', page);
    assert.deepStrictEqual(shown.map((s) => s[0]), ['fullscreen', 'spoken', 'fullscreen'], 'ordinary ones still are');
    assert.ok(!pane.querySelector('[data-msg-id="45"]').classList.contains('chat-msg-held'));

    // ── The streamer's switch: only where Chat has automod (its settings name automod_off), and sent only from there ──
    const dashSrc = read('public/js/dashboard-moderation.js');
    const dashBody = { innerHTML: '' };
    const sent = [];
    const dash = vm.createContext({
        window: {}, currentUser: { id: 1 }, esc: (s) => String(s), toast: noop, confirm: () => true,
        document: { getElementById: (id) => dash.inputs[id] || null, querySelector: () => null }, inputs: {},
        api: async (p, o) => { if (o && o.method === 'PUT') sent.push(JSON.parse(JSON.stringify(o.body))); return { channels: [] }; },
    });
    vm.runInContext(`${dashSrc}\n;ensureDashModerationCard = () => dashBodyRef;`, Object.assign(dash, { dashBodyRef: dashBody }));
    const render = (settings) => { vm.runInContext(`renderDashModerationChannels([${JSON.stringify({ id: 3, user_id: 1, moderation_settings: settings, moderators: [] })}])`, dash); return dashBody.innerHTML; };
    assert.ok(!render({ slow_mode_seconds: 0 }).includes('dash-mod-automod-3'), 'a Chat without automod: no switch that claims it is on');
    assert.match(render({ automod_off: 0 }), /id="dash-mod-automod-3" checked>/, 'on by default');
    assert.match(render({ automod_off: 1 }), /id="dash-mod-automod-3" >/, 'off where the streamer turned it off');
    await vm.runInContext('window.dashSaveChannelModerationSettings(3)', dash);
    assert.ok(!('automod_enabled' in sent[0]), 'no switch on the page: automod_enabled is not sent (it used to say false)');
    dash.inputs['dash-mod-automod-3'] = { checked: false };
    await vm.runInContext('window.dashSaveChannelModerationSettings(3)', dash);
    assert.strictEqual(sent[1].automod_enabled, false, 'the switch turned off is saved');
    dash.inputs['dash-mod-automod-3'] = { checked: true };
    await vm.runInContext('window.dashSaveChannelModerationSettings(3)', dash);
    assert.strictEqual(sent[2].automod_enabled, true, 'and on');
    console.log('chat held rows: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });

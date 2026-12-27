'use strict';
// A release notice is stored by Chat as unfiltered plain text. The floating widget, the cross feed
// (history and live) and a live system row draw that text, so each must show the visitor news only,
// exactly like the card. This runs the real functions from public/js/chat.js against a stub DOM-less
// renderer and records what each surface was given.
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const chat = fs.readFileSync(path.join(__dirname, '..', 'public/js/chat.js'), 'utf8');
const grab = (name, kind = 'function') => {
    const m = new RegExp(`(?:async )?function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`).exec(chat);
    assert.ok(m, name + ' exists');
    return m[0];
};
const names = ['_deployRowForSurface', '_deployFromRow', '_legacyDeploy', '_fcwAddMessage', '_handleGlobalFeedMessage', 'addChatMessage', '_renderChatHistoryData'];

const drawn = { widget: [], cross: [], main: [] };
const sandbox = {
    window: {}, CSS: { escape: s => s }, document: { getElementById: () => ({ querySelector: () => null }) },
    _chatSocketRows: new WeakSet(), _loadingHistory: false, _fcwHistoryBuffer: null, _fcwIds: new Set(), _fcwOpen: true, _fcwUnread: 0,
    _chatNoteSocketRow: () => {}, _chatKeep: () => true, _chatMessageGone: () => false, _chatLineExpired: () => false,
    _chatObserveRemoved: () => {}, _chatEventOf: () => null, _chatId: id => (id == null ? null : String(id)),
    _chatActiveScope: () => 'stream', _chatHydrating: false, _chatQueuePending: () => {}, _chatRowAlreadyRendered: () => false,
    _chatLiveDuringHydrate: [], _chatLiveCrossfeedDuringHydrate: [], chatSettings: { showAllStreamsInStream: true, showGlobalInStream: true, autoScroll: false },
    chatMode: 'text', acTrackUser: () => {}, getChatEl: () => ({ messages: { appendChild: el => drawn.main.push(el), children: [], querySelector: () => null }, isGlobal: false }),
    _fcwRemember: () => {}, _fcwSourceLabel: () => ({ text: 'Global', cls: 'fcw-src-global' }), esc: s => String(s),
    buildChatMessageEl: msg => { drawn.widget.push(msg.message); return { dataset: {}, classList: { add() {} } }; },
    _chatMarkRow: () => {}, _friendlyHides: () => false, _friendlyAppend: () => {}, _fcwInsertOrdered: () => {}, _chatTrimWidget: () => {},
    requestAnimationFrame: () => {}, setUnreadBadge: () => {},
    _buildCrossfeedEl: msg => { drawn.cross.push(msg.message); return { dataset: {} }; },
    renderChatEventCard: () => {}, _chatTrim: () => {}, _chatCacheNoteLive: () => {}, scrollChat: () => {}, scrollChatToBottom: () => {},
    _onNewChatMessageWhileScrolledUp: () => {}, _chatUserScrolledUp: false, queueFullscreenChatEntry: () => {}, buildFullscreenChatEntry: () => ({}),
    removeMessagesFromDom: () => {}, _applyDecorUpdated: () => {}, _chatApplyPurgeRange: () => {}, _chatApplyClear: () => {},
    MAIN_CHAT_MAX_MESSAGES: 500, chatCurrentManagedId: null, chatLiveSlots: [], currentStreamData: null, currentChannelUsername: null, chatChannel: null, chatChannelUserId: null,
    renderChatStreamHops: () => {}, renderStreamEventCard: () => {}, _chatKeepEvent: () => true, _renderHistoryMainMsg: () => {},
};
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public/js/deploy-news.js'), 'utf8'), sandbox);
vm.runInContext(names.map(n => grab(n)).join('\n') + '\nthis.fn = { surface: _deployRowForSurface, widget: _fcwAddMessage, live: _handleGlobalFeedMessage, main: addChatMessage, history: _renderChatHistoryData };', sandbox);
const fn = sandbox.fn;

const hash = i => String(i).padStart(40, '0');
const mk = list => list.map((subject, i) => ({ hash: hash(i + 1), short: String(i + 1), subject }));
const bumpOnly = mk(['openvibe-sdk v1.2.3 (was v1.2.2)', 'Test: recheck draw (#9)']);
const mixed = mk(['openvibe-sdk v1.2.3 (was v1.2.2)', 'Live: captions show their language (#2)', 'Docs: update the guide (#6)']);
const stamp = '2026-12-26T12:00:00Z';
// The text Chat stores (OpenVibe.Chat server/chat/deploy-notice.js plainText), unfiltered.
const plain = list => `🚀 ${list.length} update${list.length === 1 ? '' : 's'} shipped: ${list.slice(0, 3).map(c => c.subject).join(' · ')}`;
const row = (id, list) => ({ id, message_type: 'system', username: 'OpenVibe.Live', message: plain(list), timestamp: stamp,
    metadata: JSON.stringify({ kind: 'deploy', commits: list, deploys: 1, first_at: stamp, updated_at: stamp }) });
const person = { id: 99, message_type: 'chat', message: 'hello everyone', timestamp: stamp };
const reset = () => { drawn.widget.length = 0; drawn.cross.length = 0; drawn.main.length = 0; sandbox._fcwIds.clear(); };
const leaks = text => /openvibe-sdk|Docs: update|Test: recheck/.test(String(text));

// The shared helper itself.
assert.equal(fn.surface(row(1, bumpOnly)), null, 'a workshop-only notice has nothing to draw');
const kept = fn.surface(row(2, mixed));
assert.equal(kept.message, '🚀 1 update shipped: Captions show their language');
assert.equal(kept.id, 2, 'same row identity');
assert.equal(fn.surface(person), person, 'a person\'s line is untouched');
const legacy = { id: 5, message_type: 'system', message: '🚀 Server restarted (abc1234) — openvibe-sdk v1.2.3 (was v1.2.2) · Live: captions show their language' };
assert.equal(fn.surface(legacy).message, '🚀 1 update shipped: Captions show their language', 'old prose rows too');
vm.runInContext('delete globalThis.OpenVibeDeployNews', sandbox);
assert.equal(fn.surface(row(6, mixed)), null, 'no news helper: show nothing rather than the raw prose');
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public/js/deploy-news.js'), 'utf8'), sandbox);

// 1. Floating widget (live row and history mirror).
reset(); fn.widget(row(10, bumpOnly));
assert.deepEqual(drawn.widget, [], 'widget: workshop-only notice not drawn');
fn.widget(row(11, mixed));
assert.deepEqual(drawn.widget, ['🚀 1 update shipped: Captions show their language'], 'widget: only the visitor change');
reset(); fn.widget(person);
assert.equal(drawn.widget.length, 1, 'widget: a person\'s line still shows');
reset(); sandbox._fcwHistoryBuffer = [];
fn.widget(row(12, bumpOnly)); fn.widget(row(13, mixed));
assert.equal(sandbox._fcwHistoryBuffer.length, 1, 'widget history buffer holds no workshop-only notice');
assert.ok(!sandbox._fcwHistoryBuffer.some(m => leaks(m.message)));
sandbox._fcwHistoryBuffer = null;

// 2. Cross feed, live.
reset(); fn.live({ ...row(20, bumpOnly), type: 'chat' });
assert.deepEqual(drawn.cross, [], 'cross feed live: workshop-only notice not drawn');
fn.live({ ...row(21, mixed), type: 'chat' });
assert.deepEqual(drawn.cross, ['🚀 1 update shipped: Captions show their language']);

// 3. Cross feed, history merged into a channel timeline.
reset(); fn.history({ messages: [], events: [], channel: 'someone' }, [row(30, bumpOnly), row(31, mixed), { ...person, id: 98 }]);
assert.equal(drawn.cross.length, 2, 'cross-feed history: the person and the visitor-news notice');
assert.ok(!drawn.cross.some(leaks), 'cross-feed history: nothing from the workshop');
assert.ok(drawn.cross.includes('🚀 1 update shipped: Captions show their language'));

// 4. The main pane's own live path (a system row, not the 'update' frame).
reset(); sandbox._fcwOpen = true;
fn.main(row(40, bumpOnly));
assert.deepEqual(drawn.main, [], 'main: workshop-only notice not drawn');
assert.deepEqual(drawn.widget, [], 'main: nor mirrored to the widget');
console.log('chat-deploy-surfaces: widget, cross feed (live and history) and live system rows show visitor news only');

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
const names = ['_deployRowForSurface', '_deployFromRow', '_legacyDeploy', '_fcwAddMessage', '_handleGlobalFeedMessage', 'addChatMessage', '_renderChatHistoryData',
    '_deployVisible', '_deployAskFiles', '_deployRedraw',
    // The live feed's trim counts and drops rows past the list's Shared ov-scroll parts.
    '_chatIsScrollPart', '_chatRowCount', '_chatDropOldest'];
const filesState = /^const _deployFiles = [^\n]+\n/m.exec(chat)[0];   // the held-by-files cache (GET /api/updates/held)

const drawn = { widget: [], cross: [], main: [] };
const renderedCards = [];
const sandbox = {
    window: {}, CSS: { escape: s => s }, document: { getElementById: () => ({ querySelector: () => null }), querySelectorAll: sel => (sandbox.onScreen[sel] || []) },
    onScreen: {}, heldAnswer: [], fetch: async () => ({ ok: true, json: async () => ({ held: sandbox.heldAnswer }) }),
    _chatSocketRows: new WeakSet(), _loadingHistory: false, _fcwHistoryBuffer: null, _fcwIds: new Set(), _fcwOpen: true, _fcwUnread: 0,
    _chatNoteSocketRow: () => {}, _chatKeep: () => true, _chatMessageGone: () => false, _chatLineExpired: () => false,
    _chatObserveRemoved: () => {}, _chatEventOf: () => null, _chatId: id => (id == null ? null : String(id)),
    _chatActiveScope: () => 'stream', _chatHydrating: false, _chatQueuePending: () => {}, _chatRowAlreadyRendered: () => false,
    _chatLiveDuringHydrate: [], _chatLiveCrossfeedDuringHydrate: [], chatSettings: { showAllStreamsInStream: true, showGlobalInStream: true, autoScroll: false },
    chatMode: 'text', acTrackUser: () => {}, getChatEl: () => ({ messages: { appendChild: el => drawn.main.push(el), children: [], querySelector: () => null, querySelectorAll: () => [] }, isGlobal: false }),
    _fcwRemember: () => {}, _fcwSourceLabel: () => ({ text: 'Global', cls: 'fcw-src-global' }), esc: s => String(s),
    buildChatMessageEl: msg => { drawn.widget.push(msg.message); return { dataset: {}, classList: { add() {} } }; },
    _chatMarkRow: () => {}, _friendlyHides: () => false, _friendlyAppend: () => {}, _fcwInsertOrdered: () => {}, _chatTrimWidget: () => {},
    requestAnimationFrame: () => {}, setUnreadBadge: () => {},
    _buildCrossfeedEl: msg => { drawn.cross.push(msg.message); return { dataset: {} }; },
    renderDeployCard: (data, opts = {}) => {
        const commits = vm.runInContext('_deployVisible', sandbox)(data.commits);
        if (!commits.length) return null;
        const text = '🚀 ' + commits.length + ' update' + (commits.length === 1 ? '' : 's') + ' shipped: ' + commits.slice(0,3).map(c => c.subject).join(' · ');
        const el = { dataset:{}, classList:{add(){}}, _ovDeploy:data };
        renderedCards.push(data.id);
        (opts.container ? drawn.widget : drawn.main).push(text);
        return el;
    }, renderChatEventCard: () => {}, _chatTrim: () => {}, _chatCacheNoteLive: () => {}, scrollChat: () => {}, scrollChatToBottom: () => {},
    _onNewChatMessageWhileScrolledUp: () => {}, _chatUserScrolledUp: false, queueFullscreenChatEntry: () => {}, buildFullscreenChatEntry: () => ({}),
    removeMessagesFromDom: () => {}, _applyDecorUpdated: () => {}, _chatApplyPurgeRange: () => {}, _chatApplyClear: () => {},
    MAIN_CHAT_MAX_MESSAGES: 500, chatCurrentManagedId: null, chatLiveSlots: [], currentStreamData: null, currentChannelUsername: null, chatChannel: null, chatChannelUserId: null,
    renderChatStreamHops: () => {}, renderStreamEventCard: () => {}, _chatKeepEvent: () => true, _renderHistoryMainMsg: () => {},
};
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public/js/deploy-news.js'), 'utf8'), sandbox);
vm.runInContext(filesState + names.map(n => grab(n)).join('\n') + '\nthis.fn = { surface: _deployRowForSurface, widget: _fcwAddMessage, live: _handleGlobalFeedMessage, main: addChatMessage, history: _renderChatHistoryData, ask: _deployAskFiles };', sandbox);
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
assert.ok(renderedCards.includes(11), 'widget uses card renderer with durable row id');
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

// 5. file-only-raw-event-preserved, the plain rows' side: the event keeps a commit whose title looks like news but whose
// files were all under test/. Drawn by the title rule first; Live's held answer rewrites the line drawn on screen,
// removes a line left with nothing, and re-filters the widget's history buffer.
(async () => {
    const fileOnly = { hash: 'f'.repeat(40), short: 'fffffff', subject: 'The unrelated output looks different (#204)' };
    const withFile = [fileOnly, ...mixed];
    sandbox.heldAnswer = [fileOnly.hash];
    reset();
    fn.widget(row(50, withFile));
    assert.deepEqual(drawn.widget, ['🚀 2 updates shipped: The unrelated output looks different · Captions show their language'], 'before the answer: the title rule alone');
    sandbox._fcwHistoryBuffer = [];
    fn.widget(row(51, withFile)); fn.widget(row(52, [fileOnly]));
    const text = { textContent: drawn.widget[0] };
    const line = { querySelector: sel => (sel === '.chat-text' ? text : null) };
    let gone = false;
    const alone = { querySelector: sel => (sel === '.chat-text' ? { textContent: '🚀 1 update shipped: The unrelated output looks different' } : null), remove: () => { gone = true; } };
    const person = { querySelector: () => ({ textContent: 'a person said 52' }), remove: () => assert.fail('a person\'s line was removed') };
    sandbox.onScreen = { '.chat-msg[data-msg-id="50"]:not(.chat-deploy)': [line], '.chat-msg[data-msg-id="52"]:not(.chat-deploy)': [alone, person] };
    await fn.ask([]);
    assert.equal(text.textContent, '🚀 1 update shipped: Captions show their language', 'the drawn line now names the visitor change only');
    assert.ok(gone, 'a line with only the file-only commit is removed');
    assert.deepEqual(sandbox._fcwHistoryBuffer.map(m => m.message), ['🚀 1 update shipped: Captions show their language'], 'the widget buffer is re-filtered');
    assert.equal(fn.surface(row(53, [fileOnly])), null, 'once named, the commit is off every later row');
    assert.equal(withFile[0].subject, 'The unrelated output looks different (#204)', 'the stored commit is untouched');
    sandbox._fcwHistoryBuffer = null;
    console.log('chat-deploy-surfaces: widget, cross feed (live and history) and live system rows show visitor news only, file-only commits off on Live\'s answer');
})().catch((err) => { console.error(err); process.exit(1); });

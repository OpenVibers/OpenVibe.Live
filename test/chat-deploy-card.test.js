'use strict';
// The actual Live card is drawn from durable release metadata, not its raw prose.
// Execute that renderer in a synthetic DOM, for both a live update and history.
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { parseHTML } = require('linkedom');
const chat = fs.readFileSync(path.join(__dirname, '..', 'public/js/chat.js'), 'utf8');
const broadcasting = /function _broadcastingHere\(\) \{[\s\S]*?\n\}/.exec(chat)[0];
const replies = chat.slice(chat.indexOf('function _chatActions('),chat.indexOf('function _applyChatEdited('));
const render = /function renderDeployCard\(data, opts = \{\}\) \{[\s\S]*?\n\}/.exec(chat)[0];
const fold = /function _foldDeployRows\(msgs\) \{[\s\S]*?\n\}/.exec(chat)[0];
const historyMain = /function _renderHistoryMainMsg\(m\) \{[\s\S]*?\n\}/.exec(chat)[0];
const from = /function _deployFromRow\(m\) \{[\s\S]*?\n\}/.exec(chat)[0];
// The held-by-files cache: chat.js asks Live which commits only touched workshop files (GET /api/updates/held).
const files = /^const _deployFiles = [^\n]+\n/m.exec(chat)[0];
const helpers = ['_deployVisible', '_deployAskFiles', '_deployRedraw', '_deployRowForSurface'].map(n => new RegExp(`function ${n}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`).exec(chat)[0]).join('\n');
const { document } = parseHTML('<html><body><div id="messages"></div></body></html>');
const container = document.querySelector('#messages');
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
let summaries = [], scrolled = 0;
const sandbox = { document, esc, URL, _spoilFree: String, getChatEl: () => ({ messages: container }), _deployCss() {}, _parseMsgTime: s => new Date(s),
    _deployTime: () => '12:00', broadcastState: { streams: new Map() }, location: { pathname: '/fixture', href: '/fixture' },
    toasts: [], toast: (message) => sandbox.toasts.push(message), _deploySummary: (_, commits) => summaries.push(commits.map(c => c.subject)),
    scrollChat: () => scrolled++, _chatUserScrolledUp: false, _legacyDeploy: () => null,
    _chatMessageGone: () => false, _chatKeep: () => true, _chatActiveScope: () => 'stream', _chatId: id => id,
    _chatRowAlreadyRendered: () => false, addChatMessage: () => assert.fail('raw deploy prose went into channel history'),
    CSS: { escape: x => String(x) }, _chatSocketRows: new WeakSet(), _fcwHistoryBuffer: null, asked: [], heldAnswer: [],
    fetch: async (url) => { sandbox.asked.push(url); return { ok: true, json: async () => ({ held: sandbox.heldAnswer }) }; } };
const news = path.join(__dirname, '..', 'public/js/deploy-news.js');
vm.createContext(sandbox);
if (fs.existsSync(news)) vm.runInContext(fs.readFileSync(news, 'utf8'), sandbox);
vm.runInContext(replies + '\n' + files + broadcasting + '\n' + render + '\n' + from + '\n' + fold + '\n' + historyMain + '\n' + helpers + '\nthis.render = renderDeployCard; this.fold = _foldDeployRows; this.channelHistory = _renderHistoryMainMsg; this.ask = _deployAskFiles;', sandbox);
const subjects = [
    'Main is red: the replay fixture was stale (#10)', 'Test: recheck draw (#9)', 'CI: pin actions (#8)',
    'openvibe-shared v4.534.0 (was v4.533.0) (#7)', 'Docs: update the guide (#6)', 'Refactor: internal helper (#5)',
    'Dependency update: package lock (#4)', 'Live: the analytics summary can also give each day (#3)',
    'Live: captions show their language (#2)', 'Make restream setup usable on phones (#1)'
];
const commits = subjects.map((subject, i) => ({ hash: (i + 1).toString(16).padStart(40, '0'), short: String(i + 1), subject }));
const stamp = '2026-12-26T12:00:00Z';
const data = { id: 1, commits, first_at: stamp, updated_at: stamp, deploys: 1 };
// The live Chat producer sends a public empty list and the raw release hashes as fresh.
const allOff = { ...data, id: 99, commits: [], fresh: [commits[0].hash] };
sandbox.render(allOff, { live: true });
assert.equal(container.children.length, 1, 'the connected visitor sees a short all-off card');
assert.match(container.textContent, /Updates shipped/);
assert.ok(container.querySelector('.chat-deploy-reload'));
container.querySelector('.chat-deploy-reload').click();
assert.match(sandbox.location.href, /^\/fixture\?_=\d+$/, 'Reload emits a fresh local location in the inert DOM');
sandbox.location.href = '/fixture';
assert.equal(container.querySelector('ul'), null);
assert.equal(container.querySelector('button.chat-deploy-h'), null, 'no empty disclosure');
assert.equal(summaries.length, 0);
const scrollAllOff = scrolled;
sandbox.render(allOff, { live: true });
assert.equal(container.children.length, 1, 'same live row replay is not duplicated');
assert.equal(scrolled, scrollAllOff, 'same live row replay is not announced again');
container.replaceChildren();
sandbox.render(allOff);
assert.equal(container.children.length, 0, 'an all-off history card is still absent');
const helper = sandbox.OpenVibeDeployNews;
sandbox.OpenVibeDeployNews = undefined;
sandbox.render(allOff, { live: true });
assert.equal(container.children.length, 0, 'missing news helper retains the hide rule');
sandbox.OpenVibeDeployNews = helper;
sandbox.broadcastState.streams.set('fixture', { localStream: true });
sandbox.render(allOff, { live: true });
assert.match(container.textContent, /Updates shipped/);
assert.equal(container.querySelector('.chat-deploy-reload'), null, 'no Reload for the mock broadcasting page');
sandbox.broadcastState.streams.clear();
container.replaceChildren();
scrolled = 0;
sandbox.render({ ...data, commits: commits.slice(0, 7) }, { live: true });
assert.equal(container.children.length, 0, 'no visitor card for a wholly workshop deploy');
assert.equal(summaries.length, 0);
assert.equal(scrolled, 0);
sandbox.render(data, { live: true });
assert.match(container.textContent, /3 updates shipped/);
assert.equal(container.querySelectorAll('ul li').length, 3);
assert.deepEqual([...container.querySelectorAll('li span')].map(x => x.textContent), [
    'The analytics summary can also give each day', 'Captions show their language', 'Make restream setup usable on phones']);
assert.equal(container.querySelector('.chat-deploy-f a').getAttribute('href'), '/updates');
assert.equal(summaries.at(-1).length, 3);
assert.equal(commits[7].subject, subjects[7], 'raw commit remains untouched');
const summaryBefore = summaries.length, scrollBefore = scrolled;
sandbox.render({ ...data, fresh: commits.slice(0, 7).map(c => c.hash), deploys: 2 }, { live: true });
assert.equal(summaries.length, summaryBefore, 'a hidden-only fold does not reannounce an older visible card');
assert.equal(scrolled, scrollBefore);
// Redraw same id with no visible item must remove an old card, not leave stale workshop text.
sandbox.render({ ...data, commits: commits.slice(0, 7) }, { live: true });
assert.equal(container.children.length, 0);
const row = (id, list) => ({ id, message_type: 'system', metadata: { kind: 'deploy', commits: list, first_at: stamp, updated_at: stamp } });
const history = sandbox.fold([row(1, commits.slice(0, 7)), row(2, commits.slice(7))]);
assert.equal(history.length, 1, 'nothing-to-show history cannot become an extra card');
assert.equal(history[0].__deploy.id, 2);
sandbox.render(history[0].__deploy);
assert.match(container.textContent, /3 updates shipped/);
assert.equal(container.querySelectorAll('ul li').length, 3);
container.replaceChildren();
sandbox.channelHistory(row(3, commits.slice(0, 7)));
assert.equal(container.children.length, 0, 'channel history does not fall through to raw system prose');
sandbox.channelHistory(row(4, commits.slice(7)));
assert.match(container.textContent, /3 updates shipped/);

// file-only-raw-event-preserved, the card's side: the event keeps a commit whose title looks like news but whose files
// were all under test/. Drawn first by the title rule (4), Live's held answer takes it off in place (3), and a later
// live fold of only that commit neither moves nor re-announces the card.
(async () => {
    container.replaceChildren();
    const fileOnly = { hash: 'f'.repeat(40), short: 'fffffff', subject: 'The unrelated output looks different (#204)' };
    const raw = [fileOnly, ...commits];
    sandbox.heldAnswer = [fileOnly.hash];
    sandbox.render({ ...data, id: 7, commits: raw });
    assert.equal(container.querySelectorAll('ul li').length, 4, 'before the answer: the title rule alone');
    await sandbox.ask([]);
    assert.ok(sandbox.asked.some(u => u.startsWith('/api/updates/held?c=') && u.includes('ffffffffffff')), 'the card asked Live about its commits');
    assert.equal(container.querySelectorAll('.chat-deploy').length, 1, 'redrawn in place, not a second card');
    assert.deepEqual([...container.querySelectorAll('li span')].map(x => x.textContent), [
        'The analytics summary can also give each day', 'Captions show their language', 'Make restream setup usable on phones'], 'the test-only commit is off the card');
    assert.match(container.textContent, /3 updates shipped/);
    assert.equal(raw[0].subject, 'The unrelated output looks different (#204)', 'the raw commit is untouched');
    const askedBefore = sandbox.asked.length, scrolledBefore = scrolled;
    await sandbox.ask(raw);
    sandbox.render({ ...data, id: 7, commits: raw, fresh: [fileOnly.hash], deploys: 2 }, { live: true });
    assert.equal(sandbox.asked.length, askedBefore, 'each commit is asked about once');
    assert.equal(scrolled, scrolledBefore, 'a release of only that commit does not move the card');
    // A release of only the file-only commit, as a new card: nothing to show.
    sandbox.render({ ...data, id: 8, commits: [fileOnly] }, { live: true });
    assert.equal(container.querySelectorAll('.chat-deploy').length, 1);
    // A failed ask leaves the title rule: the card still shows its commits.
    container.replaceChildren();
    sandbox.fetch = async () => { throw new Error('offline'); };
    const other = { hash: 'e'.repeat(40), short: 'eeeeeee', subject: 'Live: chat loads faster (#300)' };
    sandbox.render({ ...data, id: 9, commits: [other] });
    await sandbox.ask([]);
    assert.equal(container.querySelectorAll('ul li').length, 1);
    // unrelated-held-redraw-keeps-live-reload: a live card A (with Reload), then an unrelated history card B whose
    // only commit Live names as workshop-only. B's answer redraws every card; A keeps Reload, its place and its quiet.
    container.replaceChildren();
    sandbox.fetch = async (url) => { sandbox.asked.push(url); return { ok: true, json: async () => ({ held: sandbox.heldAnswer }) }; };
    const liveCommit = { hash: 'a'.repeat(40), short: 'aaaaaaa', subject: 'Live: chat has a new look (#400)' };
    const heldCommit = { hash: 'b'.repeat(40), short: 'bbbbbbb', subject: 'The unrelated output looks different (#401)' };
    const newest = { hash: 'c'.repeat(40), short: 'ccccccc', subject: 'Live: the player loads faster (#402)' };
    sandbox.heldAnswer = [];
    sandbox.render({ ...data, id: 30, commits: [liveCommit] }, { live: true });
    await sandbox.ask([]);
    sandbox.render({ ...data, id: 31, commits: [heldCommit] });
    sandbox.render({ ...data, id: 32, commits: [newest] });
    const cardA = container.querySelector('.chat-deploy[data-deploy-id="30"]');
    assert.ok(cardA.querySelector('.chat-deploy-reload'), 'the live card has Reload');
    const order = [...container.querySelectorAll('.chat-deploy')].map(x => x.dataset.deployId);
    sandbox.heldAnswer = [heldCommit.hash];
    await sandbox.ask([]);
    assert.equal(container.querySelectorAll('.chat-deploy[data-deploy-id="31"]').length, 0, 'B is off');
    assert.ok(cardA.querySelector('.chat-deploy-reload'), 'the redraw of A keeps its Reload button');
    assert.equal(container.querySelector('.chat-deploy[data-deploy-id="32"] .chat-deploy-reload'), null, 'a history card never gets one');
    assert.deepEqual([...container.querySelectorAll('.chat-deploy')].map(x => x.dataset.deployId), order.filter(x => x !== '31'), 'no card moved');
    assert.equal(container.lastElementChild.dataset.deployId, '32', 'A was not moved to the end');

    // A synthetic local-stream marker is all the real broadcaster predicate needs. There is no
    // camera, connection or real navigation in this DOM. A stale Reload button from before that
    // marker changed must also refuse a click rather than leave the page.
    const previouslyOffered = cardA.querySelector('.chat-deploy-reload');
    sandbox.broadcastState.streams.set('fixture', { localStream: {} });
    previouslyOffered.click();
    assert.equal(sandbox.location.href, '/fixture', 'an old Reload button cannot navigate a broadcaster away');
    assert.match(sandbox.toasts.at(-1), /Reloading would end your stream/);
    sandbox.render({ ...data, id: 33, commits: [newest] }, { live: true });
    const broadcastingCard = container.querySelector('.chat-deploy[data-deploy-id="33"]');
    assert.ok(broadcastingCard, 'the broadcaster still sees the news card');
    assert.ok(!broadcastingCard.querySelector('.chat-deploy-reload'), 'a broadcaster receives no Reload button');
    const anotherHeld = { hash: 'd'.repeat(40), short: 'ddddddd', subject: 'The fixture output changes again (#403)' };
    sandbox.heldAnswer = [anotherHeld.hash];
    sandbox.render({ ...data, id: 34, commits: [anotherHeld] });
    await sandbox.ask([]);
    assert.ok(!container.querySelector('.chat-deploy[data-deploy-id="34"]'), 'the unrelated held-only card disappears');
    assert.equal(container.querySelectorAll('.chat-deploy-reload').length, 0, 'classification redraw cannot reintroduce Reload on any broadcaster card');
    assert.ok(broadcastingCard.isConnected, 'the live news remains visible after the redraw');
    console.log('chat-deploy-card: actual card filters 3 of 10, hides all-workshop live/history, takes file-only commits off on Live\'s answer, keeps full-notes link');
})().catch((err) => { console.error(err); process.exit(1); });

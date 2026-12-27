'use strict';
// The actual Live card is drawn from durable release metadata, not its raw prose.
// Execute that renderer in a synthetic DOM, for both a live update and history.
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { parseHTML } = require('linkedom');
const chat = fs.readFileSync(path.join(__dirname, '..', 'public/js/chat.js'), 'utf8');
const render = /function renderDeployCard\(data, opts = \{\}\) \{[\s\S]*?\n\}/.exec(chat)[0];
const fold = /function _foldDeployRows\(msgs\) \{[\s\S]*?\n\}/.exec(chat)[0];
const historyMain = /function _renderHistoryMainMsg\(m\) \{[\s\S]*?\n\}/.exec(chat)[0];
const from = /function _deployFromRow\(m\) \{[\s\S]*?\n\}/.exec(chat)[0];
const { document } = parseHTML('<html><body><div id="messages"></div></body></html>');
const container = document.querySelector('#messages');
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
let summaries = [], scrolled = 0;
const sandbox = { document, esc, getChatEl: () => ({ messages: container }), _deployCss() {}, _parseMsgTime: s => new Date(s),
    _deployTime: () => '12:00', _broadcastingHere: () => false, _deploySummary: (_, commits) => summaries.push(commits.map(c => c.subject)),
    scrollChat: () => scrolled++, _chatUserScrolledUp: false, _legacyDeploy: () => null,
    _chatMessageGone: () => false, _chatKeep: () => true, _chatActiveScope: () => 'stream', _chatId: id => id,
    _chatRowAlreadyRendered: () => false, addChatMessage: () => assert.fail('raw deploy prose went into channel history') };
const news = path.join(__dirname, '..', 'public/js/deploy-news.js');
vm.createContext(sandbox);
if (fs.existsSync(news)) vm.runInContext(fs.readFileSync(news, 'utf8'), sandbox);
vm.runInContext(render + '\n' + from + '\n' + fold + '\n' + historyMain + '\nthis.render = renderDeployCard; this.fold = _foldDeployRows; this.channelHistory = _renderHistoryMainMsg;', sandbox);
const subjects = [
    'Main is red: the replay fixture was stale (#10)', 'Test: recheck draw (#9)', 'CI: pin actions (#8)',
    'openvibe-shared v4.534.0 (was v4.533.0) (#7)', 'Docs: update the guide (#6)', 'Refactor: internal helper (#5)',
    'Dependency update: package lock (#4)', 'Live: the analytics summary can also give each day (#3)',
    'Live: captions show their language (#2)', 'Make restream setup usable on phones (#1)'
];
const commits = subjects.map((subject, i) => ({ hash: (i + 1).toString(16).padStart(40, '0'), short: String(i + 1), subject }));
const stamp = '2026-12-26T12:00:00Z';
const data = { id: 1, commits, first_at: stamp, updated_at: stamp, deploys: 1 };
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
console.log('chat-deploy-card: actual card filters 3 of 10, hides all-workshop live/history, keeps full-notes link');

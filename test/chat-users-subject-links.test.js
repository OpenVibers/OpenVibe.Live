'use strict';
// Plan 06 ID-02: the chat's "who's here" list links and pictures people by their stable subject, not by the
// username they joined with. A member renamed while in the room still opens their own channel (/u/<subject>, which
// the server's channelGuard sends on to the current /@name), and a picture addressed by the old name follows the
// subject. A person with no subject keeps the old /@name row; anonymous viewers stay a count with no link.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseHTML } = require('linkedom');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'chat.js'), 'utf8');
const pick = (name, optional) => {
    const start = src.indexOf('function ' + name + '(');
    if (optional && start === -1) return '';
    assert.notEqual(start, -1, name);
    return src.slice(start, src.indexOf('\n}', start) + 2);
};
const consts = ['OV_NAME_SUBJECT', 'OV_NAME_USER'].map((n) => {
    const m = new RegExp(`^const ${n} = .*;$`, 'm').exec(src);
    assert.ok(m, n);
    return m[0];
}).join('\n');

const { document } = parseHTML('<html><body><div class="chat-users-panel open" id="p"></div></body></html>');
const events = [];
const window = { dispatchEvent: (e) => events.push(e) };
const esc = (s) => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const make = new Function('document', 'window', 'CustomEvent', 'esc', 'ovImgW', 'OV_IMG_RETRY', 'getBadgeHTML',
    `${consts}\nlet _chatUsersData = null;\n${pick('chatNameAttrs')}\n${pick('chatUserRowRefs', true)}\n${pick('renderChatUsersList')}
    return { renderChatUsersList, chatUserRowRefs: typeof chatUserRowRefs === 'function' ? chatUserRowRefs : null };`);
const { renderChatUsersList, chatUserRowRefs } = make(document, window, class { constructor(t, o) { this.type = t; this.detail = o && o.detail; } },
    esc, (u) => u, '', () => '');

const SUBJ = 'usr_01JTESTRENAMED00000000000A';
const panel = document.getElementById('p');
const rows = () => [...panel.querySelectorAll('.chat-users-row')];
const link = (name) => rows().map((r) => r.querySelector('a')).find((a) => a && a.textContent.includes(name));

// Initial render: Ada renamed from "ada" to "ada_new" after she joined; Chat still has the old username.
const first = {
    logged: [
        { username: 'ada', display_name: 'Ada', role: 'user', subject: SUBJ, avatar_url: 'https://openvibe.network/avatar/ada?s=64' },
        { username: 'legacy_bob', display_name: 'Bob', role: 'user', avatar_url: 'https://openvibe.network/avatar/legacy_bob' },
        { username: 'deco', display_name: '<b>✨Deco✨</b>', role: 'user', subject: 'not-a-subject', avatar_url: 'https://openvibe.media/o/med_abc' },
    ],
    anonCount: 2,
};
renderChatUsersList(first);
const ada = link('Ada');
assert.equal(ada.getAttribute('href'), `/u/${SUBJ}`, 'a renamed member links by subject, not the joined-with /@ada');
assert.equal(ada.getAttribute('onclick'), null, '/u/ is a server route: a plain link, not an in-page move');
assert.equal(ada.querySelector('img').getAttribute('src'), `https://openvibe.network/avatar/u/${SUBJ}?s=64`, 'the old-name picture follows the subject');
assert.equal(ada.querySelector('.chat-users-name').getAttribute('data-ov-subject'), SUBJ, 'the name is still dressed by subject');
assert.equal(ada.textContent.trim(), 'Ada', 'no extra words or @handle beside the name');

const bob = link('Bob');
assert.equal(bob.getAttribute('href'), '/@legacy_bob', 'no subject: the row stays a /@name link');
assert.match(bob.getAttribute('onclick'), /handleLinkClick/, 'and keeps its in-page move');
assert.equal(bob.querySelector('img').getAttribute('src'), 'https://openvibe.network/avatar/legacy_bob', 'and its picture');
assert.equal(bob.querySelector('.chat-users-name').getAttribute('data-ov-user'), 'legacy_bob');

const deco = link('Deco');
assert.equal(deco.getAttribute('href'), '/@deco', 'a malformed subject is ignored, never put in a link');
assert.equal(deco.querySelector('b'), null, 'a decorated display name is text, not markup');
assert.equal(deco.querySelector('img').getAttribute('src'), 'https://openvibe.media/o/med_abc', 'an uploaded picture is kept as it is');

const anon = rows().find((r) => r.classList.contains('chat-users-anon'));
assert.ok(anon && !anon.querySelector('a'), 'anonymous viewers are a count with no link');
assert.equal(panel.querySelectorAll(`a[href^="/u/"]`).length, 1, 'only the person with a subject gets a subject link');

// Update: the list arrives again after Ada's socket rejoined under her new name; her link does not move.
renderChatUsersList({ logged: [{ username: 'ada_new', display_name: 'Ada', role: 'user', subject: SUBJ, avatar_url: 'https://openvibe.media/o/med_new' }], anonCount: 0 });
const again = link('Ada');
assert.equal(again.getAttribute('href'), `/u/${SUBJ}`, 'the same link before and after the rename');
assert.equal(again.querySelector('img').getAttribute('src'), 'https://openvibe.media/o/med_new', 'an uploaded picture is not swapped');
assert.equal(events.length, 2, 'the popout still gets each list');

// The helper on its own: odd input never throws and never makes a /u/ link.
assert.equal(typeof chatUserRowRefs, 'function');
assert.deepEqual(chatUserRowRefs({ username: 'x', subject: SUBJ.toLowerCase() }), { href: '/@x', avatar: null, spa: true });
assert.deepEqual(chatUserRowRefs({ username: 'x', subject: SUBJ, avatar_url: `https://openvibe.network/avatar/u/${SUBJ}` }),
    { href: `/u/${SUBJ}`, avatar: `https://openvibe.network/avatar/u/${SUBJ}`, spa: false });
assert.deepEqual(chatUserRowRefs(null), { href: '/@', avatar: null, spa: true });
console.log("chat who's-here: renamed member by subject, no-subject fallback, decorated name, anonymous count, update");

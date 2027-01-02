'use strict';
// The actual opener hide/close poll and popup lifecycle block, with invented windows and inert chat surfaces.
// A reload or navigation unloads the popup document but does not close its window.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
const slice = (s, from, to) => {
    const start = s.indexOf(from), end = s.indexOf(to, start);
    assert.ok(start >= 0 && end > start, `source block ${from}`);
    return s.slice(start, end);
};
const openerSource = slice(read('public/js/chat.js'), 'let _popoutChatWindows = new Map();', '/** Convenience: popout global chat */');
const popupSource = slice(read('public/popout-chat.html'), '    window.requestUserList = function()', '    function initPopoutChat()');
const selectors = ['.global-chat-main', 'chat-sidebar', 'bc-chat-sidebar', 'offline-global-chat'];
for (const mode of ['global', 'stream']) {
    const rows = Object.fromEntries(selectors.map(name => [name, { classList: new Set(), closest: () => null }]));
    for (const row of Object.values(rows)) {
        row.classList.remove = row.classList.delete.bind(row.classList);
        row.classList.toggle = (name, on) => { if (on) row.classList.add(name); else row.classList.delete(name); return on; };
    }
    const document = {
        getElementById: id => rows[id] || null,
        querySelector: sel => rows[sel] || null,
        querySelectorAll: sel => sel === '.chat-popped-out' ? Object.values(rows).filter(row => row.classList.has('chat-popped-out')) : [],
    };
    const hidden = () => selectors.filter(name => rows[name].classList.has('chat-popped-out'));
    const want = mode === 'global' ? selectors.slice(0, 1) : selectors.slice(1);
    const popup = { closed: false, focus() { focused++; } };
    let focused = 0, opened = 0, next = 0;
    const timers = new Map();
    const opener = { screenX: 0, screenY: 0, outerWidth: 1280, document, open() { opened++; return popup; } };
    const scope = vm.createContext({ window: opener, document, setInterval(fn, ms) { assert.equal(ms, 1000); timers.set(++next, fn); return next; }, clearInterval(id) { timers.delete(id); } });
    vm.runInContext(openerSource, scope);
    const open = () => vm.runInContext(`popoutChat(${JSON.stringify(mode)}, 1, 'example')`, scope);
    const tick = () => [...timers.values()].forEach(fn => fn());
    const unloadDocument = () => {
        const window = new EventTarget(); window.opener = opener;
        vm.runInNewContext(popupSource, { window });
        window.dispatchEvent(new Event('beforeunload'));
    };
    open();
    assert.deepEqual(hidden(), want, `${mode}: opening hides only its on-page chat`);
    unloadDocument(); tick();
    assert.deepEqual(hidden(), want, `${mode}: unloading a still-open popup keeps the on-page chat hidden`);
    open();
    assert.equal(opened, 1, `${mode}: reopening focuses the existing window`);
    assert.equal(focused, 1);
    unloadDocument(); tick();
    assert.deepEqual(hidden(), want, `${mode}: a second reload keeps the chat hidden`);
    popup.closed = true; tick();
    assert.deepEqual(hidden(), [], `${mode}: actual close restores the chat`);
    assert.equal(timers.size, 0, `${mode}: close stops the interval`);
}
console.log('popout-chat-reload-keeps-page-hidden: both lifecycle fixtures passed');

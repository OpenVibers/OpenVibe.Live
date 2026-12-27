'use strict';
// Closing the shared menu (a sheet, a picture) goes one step back at the same address, and the page under it stays as it is
// (2026-12-26: it was drawn anew each time, so the home lost its place and its row of apps stood still).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
const from = app.indexOf('const _addressNow = '), to = app.indexOf('\n});', app.indexOf("window.addEventListener('popstate'", from)) + 4;
assert.ok(from > 0 && to > from, 'the history part of app.js');

let drawn = 0, back;
const stack = ['/'];
const at = () => new URL(stack.at(-1), 'https://x');
const location = { get pathname() { return at().pathname; }, get search() { return at().search; }, get hash() { return at().hash; } };
const history = { pushState(_s, _t, url) { stack.push(url || stack.at(-1)); }, replaceState(_s, _t, url) { if (url) stack[stack.length - 1] = url; } };
vm.runInNewContext(app.slice(from, to), { location, history, window: { addEventListener: (_n, fn) => { back = fn; } }, _userLoaded: true, routeFromURL: () => { drawn++; } });
const goBack = () => { stack.pop(); back(); };

history.pushState({ menu: 1 }, ''); goBack();
assert.equal(drawn, 0, 'the menu closed: nothing is drawn anew');
history.pushState(null, '', '/@ada'); goBack();
assert.equal(drawn, 1, 'back to another page draws it');
history.pushState(null, '', '/@ada'); history.pushState({ menu: 1 }, ''); goBack();
assert.equal(drawn, 1, 'the menu over a page one went to');
history.replaceState(null, '', '/@ada?tab=clips'); history.pushState({ sheet: 1 }, ''); goBack();
assert.equal(drawn, 1, 'and after the page changed its own address');
history.pushState(null, '', '/@ada?tab=clips#about'); goBack();
assert.equal(drawn, 2, 'a step between two places of one page is still taken');
console.log('history: a step back at the same address draws nothing anew');

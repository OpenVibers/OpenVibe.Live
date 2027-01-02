'use strict';
// The board (server and browser), its compact pills and the rolling counter have one formatter.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { board } = require('../public/js/home-hero-copy');
const { parseHTML } = require(require.resolve('linkedom', { paths: [path.dirname(require.resolve('openvibe-shared/package.json'))] }));
const source = (name) => fs.readFileSync(path.join(__dirname, '../public/js', name), 'utf8');
const { window, document } = parseHTML('<html><head></head><body><div id="board"></div><b id="counter"></b></body></html>');
const context = vm.createContext({ window, document, setTimeout: () => 0, requestAnimationFrame: () => {} });
vm.runInContext(source('home-hero-copy.js'), context);
vm.runInContext(source('ov-odometer.js'), context);
const browser = window.OVHomeHeroCopy.board, num = window.OVNum;
const counter = document.getElementById('counter'), host = document.getElementById('board');
const cases = [
    [undefined, '0', '0'], [NaN, '0', '0'], [0, '0', '0'],
    [12.4, '12', '12.4'], [12.6, '13', '12.6'],
    [999, '999', '999'], [1000, '1,000', '1k'], [1001, '1,001', '1k'],
    [9999, '9,999', '10k'], [10000, '10,000', '10k'], [10001, '10,001', '10k'],
    [99999, '99,999', '100k'], [100000, '100k', '100k'], [100001, '100k', '100k'],
    [999999, '1000k', '1000k'], [1000000, '1M', '1M'], [1000001, '1M', '1M'],
    [1234567, '1.2M', '1.2M'], [9999999, '10M', '10M'], [10000000, '10M', '10M'], [10000001, '10M', '10M'],
];
for (const [value, normal, compact] of cases) {
    const chip = { key: 'hoursWatched', icon: 'fa-clock', num: value, label: 'Watch hrs', recent: { w: value, pw: 0 }, unit: 'h' };
    host.innerHTML = board.chip(chip, false);
    assert.equal(host.querySelector('.hero-stat-num').textContent, normal, `server: ${value}`);
    host.innerHTML = browser.chip(chip, true);
    assert.equal(host.querySelector('.hero-stat-num').textContent, normal, `browser: ${value}`);
    num.mount(counter, value);
    assert.equal(counter.textContent, normal, `counter: ${value}`);
    assert.equal(board.count(value), compact, `pill: ${value}`);
    assert.equal(browser.count(value), compact, `browser pill: ${value}`);
    if (Number.isFinite(value)) assert.match(host.querySelector('.hero-stat-delta b').textContent, new RegExp(`^${value === 0 ? '' : '\\+'}${compact.replace('.', '\\.')}${value === 0 ? '' : 'h'}$`));
}
assert.equal(num.format, browser.fmt, 'the odometer uses the same formatter, not a second copy');
num.mount(counter, 12.4);
num.set(counter, 12.6);
assert.equal(counter.querySelector('.ovnum-sr').textContent, '13', 'rolling updates announce the same rounded number');
assert.equal(board.fmt(-2), '0', 'normal counters are nonnegative');
num.mount(counter, -2);
assert.equal(counter.textContent, '0', 'odometer uses the same nonnegative rule');
assert.equal(board.count(-1.5), '-1.5', 'compact signed quantities remain signed');
// An unavailable board value is still a dash rather than a zero.
host.innerHTML = browser.chip({ key: 'chatMessages', icon: 'fa-comment', num: undefined, label: 'Messages' }, false);
assert.equal(host.querySelector('.hero-stat-num').textContent, '—');
// The optional rolling enhancement can load before the board helper; it must not erase printed text while waiting.
const late = parseHTML('<html><head></head><body><b id="n">1,234</b></body></html>');
const lateWindow = {};
const later = vm.createContext({ window: lateWindow, document: late.document, setTimeout: () => 0, requestAnimationFrame: () => {} });
vm.runInContext(source('ov-odometer.js'), later);
const el = late.document.getElementById('n');
lateWindow.OVNum.mount(el, 4321);
assert.equal(el.textContent, '1,234', 'without the formatter, leave the printed counter alone');
vm.runInContext(source('home-hero-copy.js'), later);
lateWindow.OVNum.mount(el, 4321);
assert.equal(el.textContent, '4,321', 'late helper arrival restores the enhancement');
console.log(`home number formatting shared: ${cases.length} server/browser/counter/pill inputs, missing helper and late recovery`);

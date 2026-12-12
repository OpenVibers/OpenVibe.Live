'use strict';
/**
 * Channel social pills name the Network destination; other platforms keep their own handle.
 *
 *   node test/channel-socials-pills.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'channel-socials.js'), 'utf8');
const sandbox = { window: {}, document: {}, console };
vm.runInNewContext(src, sandbox);
const { pills } = sandbox.window.ChannelSocials;

const host = { innerHTML: '', hidden: true, scrollLeft: 37 };   // left at its end by an earlier drawing (UI note #505)
pills(host, [
    { kind: 'openvibe', url: 'https://openvibe.network/@JapaneseOldGuy', handle: 'JapaneseOldGuy', name: 'OpenVibe', icon: 'fa-solid fa-id-card', color: '#3b82f6', auto: true },
    { kind: 'x', url: 'https://x.com/jog', handle: 'jog', name: 'X', icon: 'fa-brands fa-x-twitter', color: '#000' },
    { kind: 'openvibe', url: 'https://openvibe.network/@other', handle: 'other', label: 'My other channel', name: 'OpenVibe', icon: 'fa-solid fa-id-card', color: '#3b82f6' },
]);
const spans = [...host.innerHTML.matchAll(/<span>([^<]*)<\/span>/g)].map((m) => m[1]);
assert.deepStrictEqual(spans, ['Network profile', 'Network profile', '@jog']);
assert.match(host.innerHTML, /href="https:\/\/openvibe\.network\/@JapaneseOldGuy"/, 'the link is unchanged');
assert.match(host.innerHTML, /title="OpenVibe \(connected\) @JapaneseOldGuy"/, 'the handle stays in its title');
assert.strictEqual(host.scrollLeft, 0, 'a rail drawn again starts at its first link');
// One line on a phone's offline header folds what does not fit behind +N, never a sideways scroll (12-12, UI note 562).
assert.match(src, /const oneLine = getComputedStyle\(host\)\.flexWrap === 'nowrap';/);
assert.match(src, /const beyond = \(el\) => \(oneLine \? el\.getBoundingClientRect\(\)\.right > limit \+ 1 : el\.offsetTop > secondTop \+ 2\);/);
const ccss = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'features', 'channel.css'), 'utf8');
assert.match(ccss, /#page-channel \.ch-offline-header \.ch-social-pills \{ flex-wrap: nowrap; overflow: hidden;/, 'the line does not scroll');
assert.doesNotMatch(ccss, /ch-social-pills \{[^}]*scroll-snap-type/, 'no snapping that started it part-way');
console.log('channel social pills: Network links name their destination; other handles stay');

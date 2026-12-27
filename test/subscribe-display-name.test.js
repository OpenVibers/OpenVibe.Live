'use strict';
// The Subscribe box names the channel by its display spelling (/@goosely shows "Subscribe to Goosely"), only for the
// channel that is open, whatever case the address was typed in, and escaped. In the pop-out chat app-channel.js is not
// loaded: the box falls back to the handle there. vibes.js escapes with its own escHb: it also loads without app.js's esc.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const vibesSrc = read('public/js/vibes.js');
const vibes = ['escHb', 'openvibeSubscribeModal', 'showSubscribeModal', 'openSubscribeForCurrentStream'].map((name) => {
    const m = new RegExp(`function ${name}\\([^)]*\\) \\{(?:[^\\n]*\\}$|[\\s\\S]*?\\n\\})`, 'm').exec(vibesSrc);
    assert.ok(m, `vibes.js has ${name}`);
    return m[0];
}).join('\n');
const helper = /function channelDisplayNameFor\(username\) \{[\s\S]*?\n\}/.exec(read('public/js/app-channel.js'));
assert.ok(helper, 'app-channel.js has channelDisplayNameFor');

const run = ({ stream = null, address = null, displayName = null, withChannel = true } = {}) => {
    const content = { innerHTML: '' };
    const ctx = {
        currentStreamData: stream,
        currentChannelUsername: address,
        currentChannelDisplayName: displayName,
        chatChannel: null,
        toast() {},
        _initSubscribe() {},
        document: {
            getElementById: (id) => (id === 'modal-content' ? content : { classList: { add() {} } }),
        },
    };
    vm.createContext(ctx);
    vm.runInContext(`${vibes}\n${withChannel ? helper[0] : ''}\nopenSubscribeForCurrentStream();`, ctx);
    return (/<h3>[\s\S]*?<\/h3>/.exec(content.innerHTML) || [''])[0];
};
// The heading and the channel the box pays (data-streamer, what doSubscribe charges for) from one run.
const runBox = (opts) => {
    let html = '';
    const ctx = {
        currentStreamData: opts.stream || null, currentChannelUsername: opts.address || null, currentChannelDisplayName: opts.displayName || null,
        chatChannel: null, toast() {}, _initSubscribe() {},
        document: { getElementById: (id) => (id === 'modal-content' ? { set innerHTML(v) { html = v; } } : { classList: { add() {} } }) },
    };
    vm.createContext(ctx);
    vm.runInContext(`${vibes}\n${helper[0]}\nopenSubscribeForCurrentStream();`, ctx);
    return { heading: (/Subscribe to ([^<]*)</.exec(html) || [])[1], streamer: (/data-streamer="([^"]*)"/.exec(html) || [])[1] };
};

assert.match(run({ address: 'goosely', displayName: 'Goosely' }), /Subscribe to Goosely</, 'the open channel shows its display spelling');
assert.match(run({ address: 'GOOSELY', displayName: 'Goosely' }), /Subscribe to Goosely</, 'an address typed in another case is the same channel');
assert.match(run({ stream: { username: 'goosely', display_name: 'GooseLy' }, address: 'other', displayName: 'Other' }), /Subscribe to GooseLy</, 'a live stream names its own owner');
assert.match(run({ stream: { username: 'goosely' }, address: 'other', displayName: 'Other' }), /Subscribe to goosely</, 'another channel never borrows the open one\'s name');
assert.match(run({ address: 'goosely', displayName: 'Goosely', withChannel: false }), /Subscribe to goosely</, 'the pop-out chat (no app-channel.js) falls back to the handle');
assert.match(run({ address: 'goosely', displayName: '<b>x</b>' }), /Subscribe to &lt;b&gt;x&lt;\/b&gt;</, 'the name is escaped');
// A stream object that names a display but no owner handle pays the open channel: the heading names that channel too.
assert.deepStrictEqual(runBox({ stream: { display_name: 'Ann' }, address: 'ben', displayName: 'Ben' }), { heading: 'Ben', streamer: 'ben' },
    'stream-without-owner: heading and paid channel are the same identity');
assert.deepStrictEqual(runBox({ stream: { display_name: 'Ann' }, address: 'ben' }), { heading: 'ben', streamer: 'ben' },
    'stream-without-owner, open channel not loaded yet: the handle, never the stream\'s stray name');
assert.deepStrictEqual(runBox({ stream: { username: 'ann', display_name: 'Ann' }, address: 'ben', displayName: 'Ben' }), { heading: 'Ann', streamer: 'ann' },
    'a stream with its owner pays and names that owner');
// Blank and whitespace names are missing: the label falls back to the handle it pays, a blank handle is no handle.
assert.deepStrictEqual(runBox({ stream: { username: 'ann', display_name: '   ' }, address: 'ben', displayName: 'Ben' }), { heading: 'ann', streamer: 'ann' },
    'a whitespace stream display name shows the owner\'s handle');
assert.deepStrictEqual(runBox({ stream: { username: ' ', display_name: 'Ann' }, address: 'ben', displayName: 'Ben' }), { heading: 'Ben', streamer: 'ben' },
    'a blank owner handle is no owner: the open channel, named and paid as one');
assert.deepStrictEqual(runBox({ address: 'ben', displayName: ' ' }), { heading: 'ben', streamer: 'ben' }, 'a whitespace channel display name shows the handle');
assert.deepStrictEqual(runBox({ stream: { display_name: 'Ann' }, address: '  ' }), { heading: undefined, streamer: undefined }, 'no handle at all opens no box');
assert.deepStrictEqual(runBox({ address: 'a"b', displayName: 'X' }).streamer, 'a&quot;b', 'the paid handle is escaped in its attribute');
console.log('subscribe box: display spelling for the open channel only, any case, escaped');

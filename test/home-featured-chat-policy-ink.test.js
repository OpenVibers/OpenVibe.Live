'use strict';
// The mounted preview route and the real browser module (with a synthetic DOM and inert transport):
// absence/label changes revoke displayed messages, an outage preserves them, and actual name/initial
// ink reaches WCAG AA for small text. No sockets, credentials or production services are used.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { parseHTML } = require('linkedom');

const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'public/js/home-featured.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public/css/features/featured.css'), 'utf8');
const response = (data) => ({ stream_id: 9, live: true, available: true, messages: [], ...data });
const lines = [{ id: 1, name: 'Alice', color: 'hsla(0, 100%, 50%, 0.22)', text: 'a normal chat line' }];

function browser() {
    const { window, document } = parseHTML('<div id="home-featured"><div class="hf"><a class="hf-livechat"><ul class="hf-livechat-list"></ul></a></div></div>');
    const list = document.querySelector('.hf-livechat-list');
    let data, failure, bg = '#fff';
    assert.ok(source.includes('    window.homeFeatured = '));
    const code = source.replace('    window.homeFeatured = ', '    window.fixture = { st, pollChat, startChat, stopChat, readableColor };\n    window.homeFeatured = ');
    vm.runInNewContext(code, {
        window, document, AbortController, localStorage: { getItem: () => null },
        setTimeout: () => 1, clearTimeout: () => {},
        getComputedStyle: () => ({ backgroundColor: bg, colorScheme: bg === '#fff' ? 'light' : 'dark' }),
        api: async (url) => {
            if (url.startsWith('/emotes/')) return {};
            if (failure) throw failure;
            assert.match(url, /^\/home\/featured\/chat\?stream_id=9&/);
            return data;
        },
    });
    const fixture = window.fixture;
    Object.assign(fixture.st, { el: document.querySelector('#home-featured'), current: { id: 9 } });
    fixture.startChat(fixture.st.current);
    return {
        fixture, list, window,
        theme: (next) => { bg = next; window.dispatchEvent(new window.Event('ov:theme')); },
        poll: (next, error = null) => { data = next; failure = error; return fixture.pollChat(); },
    };
}

async function routeCases() {
    // Prevent a private/workstation or production fetch from being attempted by a dependency.
    process.env.OV_CHAT_INTERNAL_URL = '';
    const db = require('../server/db/database');
    const chat = require('../server/home/featured-chat');
    let stream = { id: 9, user_id: 8, is_live: 1, is_nsfw: 0 };
    let channel = { id: 7, force_nsfw: 0 };
    let upstream = { available: true, messages: lines };
    let reads = 0;
    db.getStreamById = async () => { if (stream instanceof Error) throw stream; return stream; };
    let unlistedNow = false;
    db.getChannelByUserId = async () => channel;
    db.isStreamUnlisted = async () => unlistedNow;
    let onRead = null;
    chat.recent = async () => { reads++; if (onRead) onRead(); return upstream; };
    const router = require('../server/home/routes');
    const mounted = router.stack.find((layer) => layer.route?.path === '/featured/chat' && layer.route.methods.get);
    const handler = mounted.route.stack.at(-1).handle;
    const request = async () => {
        const result = {};
        const res = { set: (key, val) => { result[key] = val; }, json: (body) => { result.body = body; } };
        await handler({ query: { stream_id: '9' }, headers: {} }, res);
        assert.strictEqual(result['Cache-Control'], 'private, no-store');
        return result.body;
    };
    assert.deepStrictEqual(await request(), response({ messages: lines }));
    channel.force_nsfw = 1;
    assert.deepStrictEqual(await request(), response({ available: false, withheld: true }));
    assert.equal(reads, 1, 'policy denial stops before reading chat');
    channel.force_nsfw = 0;
    upstream = { available: false, messages: [] };
    assert.deepStrictEqual(await request(), response({ available: false }), 'upstream outage is not a denial');
    stream = new Error('fixture DB not ready');
    assert.deepStrictEqual(await request(), response({ available: false }), 'missing policy input is not represented as a public success');
    stream = null;
    assert.deepStrictEqual(await request(), { stream_id: 9, live: false, messages: [] });
    assert.equal(reads, 2);
    // An unlisted live stream, asked for by its number with no sign-in: offline, and Chat's history is never read.
    upstream = { available: true, messages: lines };
    stream = { id: 9, user_id: 8, is_live: 1, is_nsfw: 0, unlisted: true };
    assert.deepStrictEqual(await request(), { stream_id: 9, live: false, messages: [] }, 'an unlisted stream reads as offline');
    assert.equal(reads, 2, 'an unlisted stream never reaches Chat');
    // Made unlisted while Chat was answering: the lines Chat sent are not passed on.
    stream = { id: 9, user_id: 8, is_live: 1, is_nsfw: 0, unlisted: false };
    onRead = () => { unlistedNow = true; };
    assert.deepStrictEqual(await request(), { stream_id: 9, live: false, messages: [] }, 'made unlisted during the read');
    // A listed live stream still gets its preview lines.
    onRead = null; unlistedNow = false;
    assert.deepStrictEqual(await request(), response({ messages: lines }), 'a listed stream keeps its preview');
    assert.equal(reads, 4);
}

function contrast(a, b) {
    const l = (rgb) => rgb.map((x) => x / 255).map((x) => x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4)
        .reduce((sum, x, i) => sum + x * [.2126, .7152, .0722][i], 0);
    const x = l(a), y = l(b);
    return (Math.max(x, y) + .05) / (Math.min(x, y) + .05);
}
const rgb = (v) => v.match(/\d+/g).map(Number);

(async () => {
    await routeCases();
    const b = browser();
    assert.match(b.list.textContent, /Loading chat preview/);
    await b.poll(response({ available: false }));
    assert.match(b.list.textContent, /temporarily unavailable/);
    await b.poll(response({ messages: lines }));
    const first = b.list.querySelector('.hf-chat-line');
    assert.match(first.textContent, /a normal chat line/);
    const name = first.querySelector('.hf-chat-name');
    const initialLight = name.style.color;
    b.theme('#0d1320');
    assert.notStrictEqual(name.style.color, initialLight, 'theme change recolors a retained node without a fresh poll');
    assert.strictEqual(b.list.querySelector('.hf-chat-line'), first);
    await b.poll(response({ available: false }));
    assert.strictEqual(b.list.querySelector('.hf-chat-line'), first, 'upstream transient retains the last good rows');
    await b.poll(null, new Error('synthetic disconnect'));
    assert.strictEqual(b.list.querySelector('.hf-chat-line'), first, 'transport failure also retains rows');
    await b.poll(response({ available: false, withheld: true }));
    assert.equal(b.list.querySelector('.hf-chat-line'), null);
    assert.equal(b.fixture.st.chat.messages.length, 0);
    assert.match(b.list.textContent, /Live chat preview unavailable/);
    await b.poll(response({ available: false }));
    assert.match(b.list.textContent, /Live chat preview unavailable/, 'do not recover a withheld preview on an outage');
    await b.poll(response({ stream_id: 99, messages: lines }));
    assert.equal(b.list.querySelector('.hf-chat-line'), null, 'an unrelated stream cannot refill the preview');
    await b.poll(response({ messages: lines }));
    assert.ok(b.list.querySelector('.hf-chat-line'), 'fresh authorized state can repopulate');
    await b.poll({ stream_id: 9, live: false, messages: [] });
    assert.equal(b.list.querySelector('.hf-chat-line'), null, 'ending removes previously rendered text');
    await b.poll(response());
    assert.match(b.list.textContent, /No messages yet/, 'available but empty is distinct');
    b.fixture.stopChat();

    const chooser = b.fixture.readableColor;
    for (const bg of [[255, 255, 255], [13, 19, 32], [119, 119, 119], [255, 0, 127], [6, 240, 190]]) {
        for (const color of ['#fff', '#000', '#1230', '#00000015', '#9a9a9a', '#00ff00', '#8b5cf6', 'hsl(65, 100%, 60%)', 'hsla(0, 100%, 50%, 0.22)', 'rgba(0, 3, 5, 0.1)', 'rgb(999, 0, 0)', '#abcde', '']) {
            const got = chooser(color, bg);
            assert.ok(contrast(rgb(got.ink), bg) >= 4.5, `${color} on ${bg} as ${got.ink}`);
            assert.ok(contrast(rgb(got.ink), got.initials === '#000' ? [0, 0, 0] : [255, 255, 255]) >= 4.5, `${color} initials on ${got.ink}`);
        }
    }
    assert.equal(chooser('#008800', [255, 255, 255]).ink, 'rgb(0, 136, 0)', 'already accessible color stays unchanged');
    assert.match(css, /\.hf-now-head \{[^}]*color: var\(--text-primary\)/);
    assert.doesNotMatch(source, /No account needed|Anyone can chat/);
    assert.match(source, /Open chat with/);
    console.log('featured chat: policy revocation vs temporary failures, trusted room, neutral copy, and AA contrast in light/dark/mid-tone palettes');
})().catch((error) => { console.error(error); process.exitCode = 1; });

'use strict';
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');
const zlib = require('zlib');
const embed = require('../server/streaming/channel-embed');

assert.ok(embed.html().includes('/js/stream-player.js'));
assert.ok(embed.html().includes('/js/channel-embed.js'));
// The DVR bar's time model (public/js/dvr-time.js) is loaded before the player, which needs it as soon as a live
// embed's recording can be rewound (the dot's review of #1462: live embeds and popouts threw when DVR started).
for (const page of [embed.html(), embed.popoutHtml({ username: 'alice' })]) {
    const loaded = [...page.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(loaded.indexOf('/js/dvr-time.js') >= 0 && loaded.indexOf('/js/dvr-time.js') < loaded.indexOf('/js/stream-player.js'), 'the bar\'s time model is loaded before the player: ' + loaded.join(', '));
}
assert.ok(embed.html(['https://openvibe.live']).includes('https://openvibe.live'));
// 12-13 (the owner's phone on openvibe.video: a carried live card showed "WebRTC SFU · Step 5 of 6 · LIVE · Almost there"
// as raw stacked text): the embed draws the player's loading card compact, as the popout does: its title, never its steps.
assert.ok(embed.html().includes(embed.LOADER_CSS), 'the embed carries the compact loading card');
assert.ok(embed.popoutHtml({ username: 'alice' }).includes(embed.LOADER_CSS), 'and so does the popout');
assert.match(embed.LOADER_CSS, /\.player-loader-steps[^{]*\.player-loader-kicker[^{]*\{display:none!important\}/, 'the steps and the protocol name are hidden');
{
    const small = embed.LOADER_CSS.slice(embed.LOADER_CSS.indexOf('@media (max-width:360px),(max-height:200px)'));
    assert.ok(small.startsWith('@media') && /\.player-loader-brief,\.player-loader-hint\{display:none\}/.test(small.split('@media (prefers')[0]), 'a card-sized frame keeps only the title');
}
const clientSource = fs.readFileSync(require('path').join(__dirname, '../public/js/channel-embed.js'), 'utf8');
assert.match(clientSource, /if \(!stream\)/, 'offline channels render an offline state');
assert.match(clientSource, /stream\.is_nsfw/, '18+ streams stop at the age gate');
// The shared player's row (LIVE_SHARED_PLAYER, off by default and never on in an embed) is its own file, fetched only with
// the switch on: inside stream-player.js it put the embed 260 bytes over the cap below (PR #2120).
{
    const player = fs.readFileSync(require('path').join(__dirname, '../public/js/stream-player.js'), 'utf8');
    assert.ok(!/OVPlayer\.create|function _spSharedPresses/.test(player), 'the shared row is not in the embed\'s player script');
    assert.match(player, /loadExternalScriptOnce\(src\)/, 'the player fetches the shared row only when it is asked for');
}
// Budget what the route ACTUALLY serves eagerly (04:08): every script tag in the embed page, resolved to its file (a future
// eager tag cannot slip past a hand-kept list) and measured as a visitor gets it: server/web/assets.js sends scripts small
// since 2026-12-23. The files themselves were 67,677 bytes that night; what is sent was 37,510 (cap 38 KiB: it stays tight).
async function budget() {
    const assets = require('../server/web/assets');
    const html = embed.html();
    const srcs = [...html.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(srcs.length >= 3, `the embed page serves its player scripts (${srcs.join(', ')})`);
    let bytes = 0, paintBytes = 0;
    for (const address of srcs) {
        const src = address.split('?')[0];
        const file = src.startsWith('/shared/')
            ? require('path').join(__dirname, '..', 'node_modules', 'openvibe-shared', src.slice('/shared/'.length))
            : require('path').join(__dirname, '..', 'public', src);
        const sent = assets.servedSmall(src) ? assets.servedBytes(file, src) : null;
        const body = sent ? await sent.made : fs.readFileSync(file);
        assert.ok(!sent || !sent.asIs, `${src} was made small for this measurement`);
        const compressed = zlib.brotliCompressSync(body).length;
        if (src === '/shared/theme-first.js') paintBytes += compressed;
        else bytes += compressed;
    }
    // The pre-paint theme script is new and guarded by its own small budget; do not widen the existing player budget.
    assert.ok(paintBytes < 2 * 1024, `first-paint theme script is ${paintBytes} bytes brotli (cap 2048)`);
    // 39 KB since 12-29 (measured 39,137): the live picture is back at once after a phone slept (stream-player.js onWake, OVPlaybackLife.wakeAction).
    // 39,917 on 12-30 with the embed's own wake (public/js/ov-wake.js, 869): the life module whole would have been 1,352 more.
    // 39.5 KiB since 12-31 (39 before): an unlisted slot's picture is asked for with its name (stream-player.js), measured 40,006.
    assert.ok(bytes < 39.5 * 1024, `embed scripts are ${bytes} bytes brotli (cap 40448)`);
}

let onMessage;
const video = { muted: true, paused: true, play() { this.paused = false; return Promise.resolve(); }, pause() { this.paused = true; }, addEventListener() {} };
const context = {
    window: {}, parent: { postMessage() {} }, location: { pathname: '/embed/alice' },
    document: { getElementById(id) { return id === 'video-element' ? video : { getAttribute() { return '["https://openvibe.live"]'; }, addEventListener() {}, click() {}, style: {}, set textContent(v) {}, set innerHTML(v) {} }; } },
    addEventListener(type, fn) { if (type === 'message') onMessage = fn; }, setInterval() {}, fetch: async () => ({ ok: false }),
};
vm.runInNewContext(clientSource, context);
onMessage({ origin: 'https://evil.example', source: context.parent, data: { type: 'ov-embed', cmd: 'unmute' } });
assert.strictEqual(video.muted, true, 'untrusted origin cannot control playback');
onMessage({ origin: 'https://openvibe.live', source: context.parent, data: { type: 'ov-embed', cmd: 'unmute' } });
assert.strictEqual(video.muted, false, 'allowlisted parent can control playback');
(async () => {
    await budget();
    const dbPath = require.resolve('../server/db/database');
    const egressPath = require.resolve('../server/net/egress');
    const oldDbModule = require.cache[dbPath];
    const oldEgressModule = require.cache[egressPath];
    require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: {
        getChannelByUsername: async (name) => name.toLowerCase() === 'embedcheck' ? { username: name } : null,
        getUserByUsername: async (name) => name.toLowerCase() === 'embedcheck' ? { username: name } : null,
    } };
    require.cache[egressPath] = { id: egressPath, filename: egressPath, loaded: true, exports: { fetchText: async () => ({ status: 200, text: JSON.stringify({ nav: [{ url: 'https://openvibe.live/' }, { url: 'https://openvibe.network/' }] }) }) } };
    const previousFetch = global.fetch;
    const response = () => ({ headers: {}, statusCode: 200, set(k, v) { this.headers[k] = v; return this; }, status(n) { this.statusCode = n; return this; }, sendStatus(n) { this.statusCode = n; return this; }, getHeader(k) { return this.headers[k]; }, setHeader(k, v) { this.headers[k] = v; }, type() { return this; }, send(body) { this.body = body; return this; } });
    const known = response();
    await embed.page({ params: { username: '@embedcheck' } }, known);
    assert.strictEqual(known.statusCode, 200, 'known channel route is served');
    assert.match(known.headers['Content-Security-Policy'], /frame-ancestors 'self' https:\/\/openvibe\.live https:\/\/openvibe\.network https:\/\/\*\.openvibe\.website/);
    assert.match(known.headers['Content-Security-Policy'], /script-src [^;]*https:\/\/cdn\.jsdelivr\.net/, 'embedded HLS and FLV scripts can load under CSP');
    const missing = response();
    await embed.page({ params: { username: 'missing' } }, missing);
    assert.strictEqual(missing.statusCode, 404, 'unknown channel route is 404');
    global.fetch = previousFetch;

    delete require.cache[require.resolve('../server/web/page-status')];
    const status = require('../server/web/page-status').statusFor;
    assert.strictEqual(await status({ path: '/embed/embedcheck' }), 200, 'known channels reach the embed route');
    assert.strictEqual(await status({ path: '/embed/no-such-channel' }), 404, 'unknown channels remain 404');
    delete require.cache[require.resolve('../server/web/page-status')];
    if (oldDbModule) require.cache[dbPath] = oldDbModule; else delete require.cache[dbPath];
    if (oldEgressModule) require.cache[egressPath] = oldEgressModule; else delete require.cache[egressPath];

    const simulate = async (payload, preSound = false, acceptsFormat = true) => {
        const elements = Object.fromEntries(['video-element', 'live', 'offline', 'gate', 'continue', 'video-container', 'btn-volume', 'btn-play-pause'].map((id) => [id, { hidden: false, style: {}, addEventListener() {}, click() {} }]));
        const listeners = {};
        const timers = [];
        elements['video-container'].getAttribute = () => '["https://openvibe.live"]';
        Object.assign(elements['video-element'], {
            paused: true, readyState: 0,
            play() { this.paused = false; return Promise.resolve(); },
            addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
        });
        const playerCalls = [];
        const sent = [];
        let message;
        const browser = {
            window: {},
            parent: { postMessage(data, target) { sent.push({ data, target }); } }, location: { pathname: '/embed/alice' },
            document: { getElementById(id) { return elements[id]; } }, addEventListener(type, fn) { if (type === 'message') message = fn; }, setInterval() {},
            fetch: async () => ({ ok: true, json: async () => payload }), initPlayer(stream) { playerCalls.push({ stream, muted: elements['video-element'].muted, forceMuted: browser.window.OVChannelEmbedMuted }); return acceptsFormat; },
            setTimeout(fn) { timers.push(fn); },
        };
        browser.window.parent = browser.parent;
        vm.runInNewContext(clientSource, browser);
        if (preSound) message({ origin: 'https://openvibe.live', source: browser.parent, data: { type: 'ov-embed', cmd: 'unmute' } });
        await new Promise((resolve) => setImmediate(resolve));
        return { elements, playerCalls, sent, listeners, timers, message, browser };
    };
    const liveResult = await simulate({ channel: { username: 'alice', display_name: 'Alice' }, streams: [{ id: 2, is_live: true, title: 'Public show', viewer_count: 10, external_viewer_count: 2, ai_viewer_count: 5, total_viewer_count: 17 }] });
    assert.strictEqual(liveResult.playerCalls.length, 1, 'live channel starts the shared player');
    assert.strictEqual(liveResult.sent.at(-1).data.live, true, 'live state is announced to the parent');
    assert.strictEqual(liveResult.sent.at(-1).data.playing, true, 'an accepted format starts playing');
    const unsupported = await simulate({ streams: [{ id: 7, is_live: true, protocol: 'future-format' }] }, false, false);
    assert.strictEqual(unsupported.playerCalls[0].stream.protocol, 'future-format', 'do not infer a format in the embed');
    assert.strictEqual(unsupported.sent.at(-1).data.live, true, 'an unsupported live stream is not an offline channel');
    assert.strictEqual(unsupported.sent.at(-1).data.playing, false, 'do not tell the parent rejected playback started');
    unsupported.message({ origin: 'https://openvibe.live', source: unsupported.browser.parent, data: { type: 'ov-embed', cmd: 'play' } });
    assert.strictEqual(unsupported.sent.at(-1).data.playing, false, 'a parent play request cannot start rejected playback');
    assert.strictEqual(liveResult.sent.at(-1).data.viewers, 17, 'the embed state gives the parent the total including AI');
    assert.strictEqual(liveResult.sent.at(-1).data.aiViewers, 5, 'and the AI viewers beside it');
    const carried = await simulate({ channel: { username: 'alice' }, streams: [{ id: 4, is_live: true }] }, true);
    assert.strictEqual(carried.playerCalls[0].forceMuted, false, 'sound intent received before the new stream starts is preserved');
    assert.strictEqual(carried.playerCalls[0].muted, false, 'the carried stream starts with sound when allowed');
    const blocked = await simulate({ channel: { username: 'alice' }, streams: [{ id: 5, is_live: true }] }, true);
    const blockedVideo = blocked.elements['video-element'];
    blockedVideo.readyState = 4; blockedVideo.muted = false;
    blocked.listeners.canplay[0](); blocked.timers.forEach((fn) => fn());
    assert.strictEqual(blockedVideo.muted, true, 'blocked unmuted autoplay falls back to muted video');
    assert.strictEqual(blockedVideo.paused, false, 'muted fallback starts playback');
    assert.strictEqual(blocked.browser.window.OVChannelEmbedMuted, true, 'the fallback survives reconnects');
    const paused = await simulate({ channel: { username: 'alice' }, streams: [{ id: 6, is_live: true }] }, true);
    paused.message({ origin: 'https://openvibe.live', source: paused.browser.parent, data: { type: 'ov-embed', cmd: 'pause' } });
    paused.elements['video-element'].readyState = 4; paused.elements['video-element'].muted = false;
    paused.listeners.canplay[0](); paused.timers.forEach((fn) => fn());
    assert.strictEqual(paused.elements['video-element'].paused, true, 'explicit parent pause is respected');
    const offlineResult = await simulate({ channel: { username: 'alice', display_name: 'Alice' }, streams: [] });
    assert.strictEqual(offlineResult.elements.offline.style.display, 'block', 'offline channel shows the offline card');
    const gatedResult = await simulate({ channel: { username: 'alice' }, streams: [{ id: 3, is_live: true, is_nsfw: true }] });
    assert.strictEqual(gatedResult.elements.gate.style.display, 'grid', '18+ channel shows the age gate');
    assert.strictEqual(gatedResult.playerCalls.length, 0, '18+ player waits for confirmation');
    gatedResult.elements.continue.onclick();
    assert.strictEqual(gatedResult.playerCalls.length, 1, '18+ confirmation starts the player');
    console.log('channel embed route, origin, and size checks passed');
})().catch((err) => { console.error(err); process.exitCode = 1; });

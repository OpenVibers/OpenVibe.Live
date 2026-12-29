/**
 * A channel page asks for its own data while it is still being read (server/seo/pages.js CHANNEL_EARLY; 2026-11-19: on a
 * phone the channel's data was asked only after every script ran, and its content painted at 3.1 s at 4x CPU):
 *   - for a visitor with no stored sign-in on /@name, the page's head asks exactly the two paths loadChannelPage asks
 *     (the channel with its first videos and clips, and its most watched), with the page sizes app-channel.js uses;
 *   - with any stored sign-in (token, ov_token, the ov_token cookie), on any other path, or with a name the router would
 *     not take, it asks nothing;
 *   - app-channel.js takes an early answer once, for the same path, while fresh (20 s), and asks itself otherwise.
 *
 *   node test/channel-early.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

process.env.NODE_ENV = 'test';
const { CHANNEL_EARLY } = require('../server/seo/pages');
const appChannel = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-channel.js'), 'utf8');

let failures = 0;
const check = async (name, fn) => { try { await fn(); console.log(`  ✓ ${name}`); } catch (err) { failures++; console.log(`  ✗ ${name}\n    ${err.stack}`); } };

/** Run the head's script in a stand-in window: { asked: [paths], early: window.__ovEarly }. */
function runEarly({ pathname = '/@maticus', storage = {}, cookie = '', channel = { channel: { username: 'maticus' } }, search = '', hidden = false, webrtc = true, subject = null } = {}) {
    const asked = [];
    const sockets = [];
    const timers = [];
    class FakeSocket {
        constructor(url) { this.url = url; this.readyState = 0; this.sent = []; this.closed = false; sockets.push(this); }
        send(m) { this.sent.push(m); }
        close() { this.closed = true; this.readyState = 3; }
        open() { this.readyState = 1; if (this.onopen) this.onopen(); }
        say(msg) { if (this.onmessage) this.onmessage({ data: JSON.stringify(msg) }); }
    }
    const win = {
        location: { pathname, search, protocol: 'https:', hostname: 'openvibe.live', port: '' },
        localStorage: { getItem: (k) => (Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : null) },
        document: { cookie, visibilityState: hidden ? 'hidden' : 'visible',
            querySelector: (s) => s === 'meta[name="ov-channel-subject"]' && subject ? { content: subject } : null },
        fetch: (url, opts) => { asked.push({ url, opts }); return Promise.resolve({ ok: true, json: () => Promise.resolve(/\/popular$/.test(url) ? { channel: { username: 'maticus' }, url } : channel) }); },
        WebSocket: FakeSocket,
        RTCPeerConnection: webrtc ? function RTCPeerConnection() {} : undefined,
        performance: { now: () => 1234.5 },
        setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
        Date, Math, JSON, encodeURIComponent,
    };
    win.window = win;
    const body = CHANNEL_EARLY.replace(/^<script>/, '').replace(/<\/script>$/, '');
    vm.runInNewContext(body, win);
    return { asked: asked.map((a) => a.url), opts: asked.map((a) => a.opts), early: win.__ovEarly, sockets, timers };
}

(async () => {
    await check('the page sizes and paths are the ones loadChannelPage asks', async () => {
        const vods = Number((/const CHANNEL_VODS_PAGE_SIZE = (\d+);/.exec(appChannel) || [])[1]);
        const clips = Number((/const CHANNEL_CLIPS_PAGE_SIZE = (\d+);/.exec(appChannel) || [])[1]);
        assert.ok(vods > 0 && clips > 0, 'app-channel.js page sizes');
        assert.ok(CHANNEL_EARLY.includes(`'?vodLimit=${vods}&vodOffset=0&clipLimit=${clips}&clipOffset=0'`), 'the channel path with the same sizes');
        assert.match(appChannel, /const channelKey = _channelRecordKey\(username\);/);
        assert.match(appChannel, /const channelApi = `\/streams\/channel\/\$\{channelKey\}\?vodLimit=\$\{CHANNEL_VODS_PAGE_SIZE\}&vodOffset=\$\{channelVodOffset\}&clipLimit=\$\{CHANNEL_CLIPS_PAGE_SIZE\}&clipOffset=\$\{channelClipOffset\}\$\{initialVodExtra\}\$\{slotAsk\}`;/);
        // The slot is added only when this is not a fresh visit's ask (the head asked that one without it).
        assert.match(appChannel, /const slotAsk = initialVodExtra \? '' : /);
        assert.match(appChannel, /const popularPath = `\/streams\/channel\/\$\{encodeURIComponent\(username\)\}\/popular`;/);
        assert.match(appChannel, /const earlyChannel = isNewChannel \? _takeEarly\(channelApi\) : null;/);
    });

    await check('a visitor with no stored sign-in on /@name: the two answers are asked at once', async () => {
        const r = runEarly();
        assert.deepStrictEqual(r.asked, ['/api/streams/channel/maticus?vodLimit=12&vodOffset=0&clipLimit=12&clipOffset=0', '/api/streams/channel/maticus/popular']);
        assert.ok(!r.opts.some((o) => o.headers && o.headers.Authorization), 'never with a credential');
        assert.deepStrictEqual(Object.keys(r.early).sort(), ['/streams/channel/maticus/popular', '/streams/channel/maticus?vodLimit=12&vodOffset=0&clipLimit=12&clipOffset=0']);
        assert.strictEqual((await r.early['/streams/channel/maticus/popular'].p).channel.username, 'maticus');
        assert.deepStrictEqual(runEarly({ pathname: '/@maticus/' }).asked.length, 2, 'a trailing slash is the same page');
    });

    await check('a verified wallet landing stays on its subject across early fetch, hydration, slot changes and sharing', async () => {
        const subject = 'usr_01JZ00000000000000000000D1';
        const other = 'usr_01JZ00000000000000000000D2';
        const early = runEarly({ subject });
        assert.strictEqual(early.asked[0], '/api/streams/channel/by-subject/' + subject + '?vodLimit=12&vodOffset=0&clipLimit=12&clipOffset=0');
        const helpers = ['_profileSubject', '_channelRecordKey', '_channelSlotAddress', '_channelAddress']
            .map((name) => new RegExp('function ' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\}').exec(appChannel)[0]);
        const location = { origin: 'https://openvibe.live', pathname: '/@maticus', search: '?sub=success&ov_subject=' + subject };
        const meta = { content: subject, dataset: { channel: 'maticus' } };
        const ctx = { location, URLSearchParams, document: { querySelector: () => meta }, channelPath: (u, slot) => '/@' + u + '/' + slot };
        vm.runInNewContext(helpers.join('\n'), ctx);
        assert.strictEqual(ctx._channelRecordKey('maticus'), 'by-subject/' + subject);
        assert.strictEqual(ctx._channelSlotAddress('maticus', 'demo'), '/@maticus/demo?ov_subject=' + subject);
        assert.strictEqual(ctx._channelAddress(), 'https://openvibe.live/@maticus?ov_subject=' + subject, 'never share checkout parameters');
        for (const pin of [other, '', subject + '&ov_subject=' + other]) {
            location.search = '?ov_subject=' + pin;
            assert.throws(() => ctx._channelRecordKey('maticus'), { status: 404 });
        }
        location.search = '';
        assert.strictEqual(ctx._channelRecordKey('maticus'), 'by-subject/' + subject, 'server binding remains authoritative');
        assert.strictEqual(ctx._channelRecordKey('newuser'), 'newuser', 'ordinary SPA navigation is not pinned to the previous channel');
    });

    await check('a stored sign-in, another path or a name the router refuses: nothing is asked', async () => {
        assert.deepStrictEqual(runEarly({ storage: { token: 'a.b.c' } }).asked, []);
        assert.deepStrictEqual(runEarly({ storage: { ov_token: 'a.b.c' } }).asked, []);
        assert.deepStrictEqual(runEarly({ cookie: 'x=1; ov_token=a.b.c' }).asked, []);
        for (const p of ['/', '/@maticus/videos', '/@maticus/studio', '/@ab', '/@this_name_is_far_too_long_x', '/@bad%20name', '/vod/12']) {
            assert.deepStrictEqual(runEarly({ pathname: p }).asked, [], p);
        }
    });

    await check('app-channel.js takes an early answer once, for the same path, while fresh', async () => {
        const src = /function _takeEarly\(path\) \{[\s\S]*?\n\}/.exec(appChannel);
        assert.ok(src, '_takeEarly is in app-channel.js');
        const now = { t: 1_000_000 };
        const ctx = { window: {}, Date: { now: () => now.t } };
        vm.runInNewContext(`${src[0]}; this.take = _takeEarly;`, ctx);
        const p = Promise.resolve({ channel: {} });
        ctx.window.__ovEarly = { '/a': { at: now.t, p }, '/b': { at: now.t - 25000, p } };
        assert.strictEqual(ctx.take('/a'), p, 'the same path, fresh');
        assert.strictEqual(ctx.take('/a'), null, 'once');
        assert.strictEqual(ctx.take('/b'), null, 'a stale one is not used');
        assert.strictEqual(ctx.take('/c'), null, 'another path');
        ctx.window.__ovEarly = undefined;
        assert.strictEqual(ctx.take('/a'), null, 'no early answers at all');
    });

    // The viewer's socket (12-15): the player opened it only after every script ran (2.9 s in at 4x CPU; the data was in
    // at 1.4 s). The head opens it when the channel's answer says one WebRTC stream is live, and asks to watch once.
    const live = (over = {}) => ({ channel: { username: 'maticus' }, streams: [{ id: 3301, is_live: 1, protocol: 'webrtc', endpoint: {}, ...over }] });
    const settle = () => new Promise((r) => setImmediate(r));
    const player = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'stream-player.js'), 'utf8');

    await check('one live WebRTC stream: the socket the player would open, opened now; one ask, on the welcome', async () => {
        const r = runEarly({ channel: live() });
        await settle();
        assert.strictEqual(r.sockets.length, 1);
        const w = r.sockets[0];
        assert.strictEqual(w.url, 'wss://openvibe.live/ws/broadcast?streamId=3301&role=viewer&token=', 'signed out: the player\'s own address');
        assert.match(player, /const wsUrl = (?:offeredUrl \|\| )?openreSignal \|\| `\$\{protocol\}:\/\/\$\{host\}\$\{portSuffix\}\/ws\/broadcast\?streamId=\$\{streamRef\.id\}&role=viewer\$\{slotAsk\}&token=\$\{token\}`;/, 'the address the player builds');
        // Its slot's name joins it only for a named unlisted slot's stream, which a bare /@name read (the one this socket
        // starts from) never carries: the two addresses stay the same.
        assert.match(player, /const slotAsk = stream\.unlisted && stream\.managed_stream_slug \? /);
        assert.strictEqual(r.early.ws.ws, w);
        // The media library starts loading with it: the very file the player imports, so the player finds it evaluated.
        const lib = /import\('(\/js\/vendor\/mediasoup-client-[0-9.]+\.min\.js)'\)/.exec(player);
        assert.ok(lib && CHANNEL_EARLY.includes(`import('${lib[1]}')`), 'the head imports the player\'s mediasoup-client file');
        w.open();
        assert.strictEqual(r.early.ws.openAt, 1234.5, 'when it opened, for rtc_ws');
        w.say({ type: 'video-paused', paused: false });
        assert.deepStrictEqual(w.sent, [], 'nothing before the server listens');
        w.say({ type: 'welcome', peerId: 'peer-9' });
        w.say({ type: 'sfu-viewer-ready', producers: [] });
        assert.deepStrictEqual(w.sent, ['{"type":"watch"}'], 'one ask, the player\'s message');
        assert.ok(r.early.ws.watchAt > 0);
        assert.deepStrictEqual(Array.from(r.early.ws.buf, (m) => [JSON.parse(m.ev.data).type, m.answered]), [['video-paused', false], ['welcome', false], ['sfu-viewer-ready', false]], 'all kept for the player');
        // Not taken within 20 s: closed.
        assert.strictEqual(r.timers.length, 1);
        assert.strictEqual(r.timers[0].ms, 20000);
        r.timers[0].fn();
        assert.ok(w.closed && !r.early.ws, 'closed and gone');
    });

    await check('a connected studio says broadcaster-ready first: the ask answers it, the welcome adds none', async () => {
        const r = runEarly({ channel: live() });
        await settle();
        const w = r.sockets[0];
        w.open();
        w.say({ type: 'broadcaster-ready', peerId: 'peer-9' });
        w.say({ type: 'welcome', peerId: 'peer-9' });
        w.say({ type: 'broadcaster-ready', peerId: 'peer-9' });
        assert.deepStrictEqual(w.sent, ['{"type":"watch"}']);
        assert.deepStrictEqual(Array.from(r.early.ws.buf, (m) => m.answered), [true, false, false], 'the first is answered; a later one (the studio came back) is the player\'s');
    });

    await check('no socket where the player might watch something else, or not at all', async () => {
        const none = async (opts, why) => { const r = runEarly(opts); await settle(); assert.strictEqual(r.sockets.length, 0, why); };
        await none({ channel: { channel: { username: 'maticus' }, streams: [] } }, 'offline');
        await none({ channel: null }, 'no answer');
        await none({ channel: { channel: {}, streams: [live().streams[0], { ...live().streams[0], id: 3302 }] } }, 'two live: the player may pick either');
        await none({ channel: live({ protocol: 'rtmp' }) }, 'HLS');
        await none({ channel: live({ endpoint: { signalingUrl: 'wss://openrestream.example/w/ses_01ARZ3NDEKTSV4RRFFQ69G5FAV' } }) }, 'OpenRestream signaling');
        await none({ channel: live(), search: '?stream=3301' }, 'a chosen stream');
        await none({ channel: live(), hidden: true }, 'a page behind another');
        await none({ channel: live(), webrtc: false }, 'no WebRTC');
        await none({ channel: live(), storage: { token: 'a.b.c' } }, 'signed in: the player asks with its token');
        const one = runEarly({ channel: { channel: {}, streams: [live().streams[0], { id: 3302, is_live: 0, protocol: 'webrtc' }] } });
        await settle();
        assert.strictEqual(one.sockets.length, 1, 'one live among ended ones');
    });

    await check('the player takes it once, for the same address, while it is opening or open and fresh, and closes any other', async () => {
        const src = /function _takeEarlySocket\(url\) \{[\s\S]*?\n\}/.exec(player);
        assert.ok(src, '_takeEarlySocket is in stream-player.js');
        const now = { t: 5_000_000 };
        const ctx = { window: {}, WebSocket: { OPEN: 1 }, Date: { now: () => now.t } };
        vm.runInNewContext(`${src[0]}; this.take = _takeEarlySocket;`, ctx);
        const sock = (state = 1) => ({ readyState: state, closed: false, close() { this.closed = true; } });
        const A = 'wss://openvibe.live/ws/broadcast?streamId=1&role=viewer&token=';
        let s = sock(); ctx.window.__ovEarly = { ws: { url: A, ws: s, at: now.t - 1000 } };
        assert.strictEqual(ctx.take(A).ws, s, 'the same address, open, fresh');
        assert.strictEqual(ctx.take(A), null, 'once');
        s = sock(0); ctx.window.__ovEarly = { ws: { url: A, ws: s, at: now.t } };
        assert.strictEqual(ctx.take(A).ws, s, 'still opening: taken too');
        const refused = [[{ url: A.replace('=1', '=2'), ws: sock(), at: now.t }, 'another stream'], [{ url: A, ws: sock(), at: now.t - 21000 }, 'stale'], [{ url: A, ws: sock(3), at: now.t }, 'closed']];
        refused.forEach(([k, why]) => {
            ctx.window.__ovEarly = { ws: k };
            assert.strictEqual(ctx.take(A), null, why);
            assert.ok(k.ws.closed || k.ws.readyState === 3, `${why}: closed`);
            assert.ok(!ctx.window.__ovEarly.ws, `${why}: gone`);
        });
        // The session counts the head's ask as its own and skips the broadcaster-ready it answered.
        assert.match(player, /const early = (?:handed \|\| )?_takeEarlySocket\(wsUrl\);\s*const ws = _guardSocket\(early \? early\.ws : new WebSocket\(wsUrl\)\);/);
        assert.match(player, /if \(early\.watchAt\) \{ player\.watchSent = true; player\._watchSentAt = \{ ws, at: early\.watchAt \}; \}/);
        assert.match(player, /early\.buf\.splice\(0\)\) \{\s*if \(m\.answered\) continue;/);
    });

    process.stdout.write(failures ? `\n${failures} failed\n` : '\nall passed\n');
    process.exit(failures ? 1 : 0);
})();

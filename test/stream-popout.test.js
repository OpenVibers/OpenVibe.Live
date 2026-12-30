'use strict';
// A stream's popout (12-02, the owner: "a popout version of the stream … not include any of the chat or page javascript
// … i can use this as a browser source … just sound and video. full screen. make it so you can still adjust volume"):
// /@user/popout and /@user/<slot>/popout (a slug or a number) serve only the player and the popout script, a volume
// control, and may be framed or loaded as a browser source.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const dbPath = require.resolve('../server/db/database');
const old = require.cache[dbPath];
const SLOTS = [{ id: 265, user_id: 1, slug: 'adeept', title: 'Adeept' }, { id: 1, user_id: 1, slug: 'irl', title: 'Yo' }];
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: {
    getUserByUsername: async (name) => (String(name).toLowerCase() === 'alex' ? { id: 1, username: 'alex', display_name: 'Alex' } : null),
    get: async (sql, params) => {
        if (/AND id = \?/.test(sql)) return SLOTS.find((s) => s.user_id === params[0] && s.id === params[1]) || null;
        if (/lower\(slug\)/.test(sql)) return SLOTS.find((s) => s.user_id === params[0] && s.slug === String(params[1]).toLowerCase()) || null;
        return null;
    },
} };
const embed = require('../server/streaming/channel-embed');
const response = () => ({ headers: {}, statusCode: 200, set(k, v) { this.headers[k] = v; return this; }, sendStatus(n) { this.statusCode = n; return this; }, getHeader(k) { return this.headers[k]; }, setHeader(k, v) { this.headers[k] = v; }, type() { return this; }, send(b) { this.body = b; return this; } });

(async () => {
    const bySlug = response();
    await embed.popout({ params: { username: 'alex', slot: 'adeept' } }, bySlug);
    assert.strictEqual(bySlug.statusCode, 200);
    assert.match(bySlug.body, /data-ov-popout="\{&quot;username&quot;:&quot;alex&quot;,&quot;slotId&quot;:265,&quot;slotRef&quot;:&quot;adeept&quot;,&quot;label&quot;:&quot;@alex\/adeept&quot;\}"/, 'the slot by its slug');
    assert.match(bySlug.body, /<title>Adeept · OpenVibe Live<\/title>/);
    const scripts = [...bySlug.body.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]);
    // The person's own colours before the first paint: theme-first.js, first of all (openvibe-shared 4.576.0, server/web/theme-paint.js).
    const pair = require('../server/web/theme-paint').urls();
    assert.deepStrictEqual(scripts, [...(pair ? [pair.js] : []), '/js/dvr-time.js', '/js/ov-wake.js', '/js/stream-player.js', '/js/stream-popout.js'], 'the colours, the bar\'s time model, the page\'s wake, the player and the popout, no chat and no page script');
    assert.ok(/id="pv-vol" type="range"/.test(bySlug.body) && bySlug.body.includes('id="pv-mute"'), 'a volume and a mute');
    assert.match(bySlug.headers['Content-Security-Policy'], /frame-ancestors \*/, 'any page may frame it');
    assert.ok(!/muted autoplay/.test(bySlug.body), 'sound on by default (a browser source plays it)');

    const byNumber = response();
    await embed.popout({ params: { username: 'alex', slot: '265' } }, byNumber);
    assert.match(byNumber.body, /&quot;slotId&quot;:265/, 'the slot by its number');
    const channel = response();
    await embed.popout({ params: { username: 'alex' } }, channel);
    assert.match(channel.body, /&quot;slotId&quot;:null/, 'the channel: its live stream');
    for (const [params, why] of [[{ username: 'alex', slot: 'nope' }, 'no such slot'], [{ username: 'nobody1', slot: 'adeept' }, 'no such person'], [{ username: 'alex', slot: '../x' }, 'a bad slot']]) {
        const r = response();
        await embed.popout({ params }, r);
        assert.strictEqual(r.statusCode, 404, why);
    }

    const client = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'stream-popout.js'), 'utf8');
    // A browser source: ?fit=cover fills the frame, ?bg=transparent clears the bars (the owner, 12-02: "a fullscreen thing i can put in obs").
    assert.match(client, /fit=cover/);
    assert.match(client, /bg=transparent/);
    assert.match(bySlug.body, /\.pv-fill #video-canvas,\.pv-fill #video-element\{object-fit:cover\}/);
    assert.match(bySlug.body, /html\.pv-clear,\.pv-clear body,\.pv-clear #video-container\{background:transparent\}/);
    assert.match(client, /String\(s\.managed_stream_id\) === slotId/, 'plays the slot asked for, not the channel\'s first stream');
    assert.match(client, /setVolume\(v \/ 100, \{ muted: v === 0 \}\)/, 'the player\'s own volume (every kind of stream)');
    assert.match(client, /ArrowUp[\s\S]*ArrowDown[\s\S]*'m'[\s\S]*'f'/, 'keys: volume, mute, full screen');
    const index = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
    assert.ok(index.indexOf("'/@:username/:slot/popout'") > -1 && index.indexOf("'/@:username/:slot/popout'") < index.indexOf("app.get('*'"), 'the route comes before the page fallback');

    // A clean overlay (plan 176): ?overlay=1 is the picture alone on a clear ground, ?controls=0 drops the volume
    // control, each without the other, both off by default, and neither needs a session (these requests carry none).
    assert.match(bySlug.body, /^<!doctype html><html lang="en"><head>/, 'off by default: no mode class');
    const asOverlay = async (query) => { const r = response(); await embed.popout({ params: { username: 'alex', slot: 'adeept' }, query }, r); return r; };
    const overlay = await asOverlay({ overlay: '1' });
    assert.strictEqual(overlay.statusCode, 200);
    assert.match(overlay.body, /<html lang="en" class="pv-overlay">/, 'overlay=1 on <html>, before the first paint');
    assert.match(overlay.body, /html\.pv-overlay,\.pv-overlay body,\.pv-overlay #video-container\{background:transparent\}/, 'a clear ground');
    for (const hidden of ['.video-placeholder', '#offline', '.unmute-overlay', '.unmute-pill', '.camera-paused-note', '.dvr-reconnecting', '#reconnecting-indicator']) {
        assert.ok(new RegExp(`\\.pv-overlay ${hidden.replace(/[.#]/g, '\\$&')}[,{]`).test(overlay.body), `the overlay hides ${hidden}`);
    }
    assert.ok(!/\.pv-overlay #gate/.test(overlay.body) && overlay.body.includes('id="gate"'), 'the 18+ question is never hidden');
    assert.ok(overlay.body.includes('id="pv-vol"') && !/class="[^"]*pv-bare/.test(overlay.body), 'the overlay keeps the controls unless asked');
    const bare = await asOverlay({ controls: '0' });
    assert.match(bare.body, /<html lang="en" class="pv-bare">/, 'controls=0 alone');
    assert.match(bare.body, /\.pv-bare \.pv\{display:none!important\}/);
    assert.match((await asOverlay({ overlay: '1', controls: '0' })).body, /<html lang="en" class="pv-overlay pv-bare">/, 'both');
    for (const query of [{ overlay: 'yes' }, { overlay: '"><script>' }, { controls: '1' }, { overlay: ['0', '1'] }]) {
        assert.match((await asOverlay(query)).body, /<html lang="en"><head>/, `ignored: ${JSON.stringify(query)}`);
    }
    assert.deepStrictEqual(embed.presentation({ overlay: ['1'], controls: ['0'] }), { overlay: true, controls: false });
    const docs = fs.readFileSync(path.join(__dirname, '..', 'docs', 'dashboard.md'), 'utf8');
    assert.ok(docs.includes('`overlay=1`') && docs.includes('`controls=0`'), 'documented in the dashboard guide');

    if (old) require.cache[dbPath] = old; else delete require.cache[dbPath];
    console.log('stream popout: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });

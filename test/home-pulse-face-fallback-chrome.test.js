'use strict';
// The owner, 12-20 (phone screenshot of Happening Now, "broken default avatar"): a streamer whose picture fails to load
// showed a dark initial on the dark picture background, because the face kept its has-pic class after the image
// failed. A failed picture and no picture at all both show the initial on the person's own colour, and the review
// (12-20) measured white on a white profile colour at 1:1 and on a drawn amber at 1.8:1: the initial must keep 4.5:1
// against every stop of its face's gradient, for explicit and drawn colours, while a picture that loads shows whole.
// The owner, 12-22 ("avatars dont load properly and lots of wasted/blank space and overly padded"): a picture on its way
// left an empty ring for as long as it took, and a card stood 204 px tall for three short lines.
//   node test/home-pulse-face-fallback-chrome.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
const shared = require('openvibe-shared/files');
const twitchAvatar = 'https://static-cdn.jtvnw.net/example-profile.png';

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('home-pulse-face-fallback-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'public/js/app-home.js'), 'utf8');
const start = source.indexOf('function _renderHomePulse(');
const end = source.indexOf('/* ── "While you were away"', start);
assert.ok(start >= 0 && end > start, '_renderHomePulse is in app-home.js');
// With the two functions it asks for a picture at its shown size (app.js) and, when that does not come, the whole one once.
const whole = (/function _wholeOnce\(img, url\) \{[\s\S]*?\n\}/.exec(source) || [])[0];
const sized = (/function ovImgW\(url, w\) \{[\s\S]*?\n\}/.exec(fs.readFileSync(path.join(root, 'public/js/app.js'), 'utf8')) || [])[0];
assert.ok(whole && sized, 'the picture functions are there');
const slice = `${sized}\n${whole}\n${source.slice(start, end)}`;
// a 2x2 opaque PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP4z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==', 'base64');
// a 96x96 opaque PNG of noise (stored, not squeezed), big enough that half of it carries its size and a few rows
const BIG_PNG = (() => {
    const zlib = require('zlib');
    const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const body = Buffer.concat([Buffer.from(type), data]);
        const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(body)); return Buffer.concat([len, body, crc]); };
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(96, 0); ihdr.writeUInt32BE(96, 4); ihdr[8] = 8; ihdr[9] = 2;
    const rows = Buffer.alloc(96 * (1 + 96 * 3)); for (let i = 0; i < rows.length; i++) rows[i] = i % (1 + 96 * 3) ? (i * 7919) & 255 : 0;
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(rows, { level: 0 })), chunk('IEND', Buffer.alloc(0))]);
})();
const page = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<script src="/theme-loader.js"></script><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/home.css">
<style>
:root{--bg-primary:#0a0f1c;--bg-secondary:#131c2e;--bg-card:#131c2e;--bg-tertiary:#243352;--text-primary:#e6edf7;--text-secondary:#96a7c2;--border:#26344d;--accent:#2dd4bf}
body{margin:0;background:var(--bg-primary);color:var(--text-primary);font-family:Inter,system-ui,sans-serif;padding:16px}
</style></head><body><section id="home-pulse-section"><div id="pulse-grid" class="pulse-grid"></div></section>
<script>${slice}\nwindow._renderHomePulse=_renderHomePulse;</script>
<script>
</script></body></html>`;
// every picture request, in order ("/stuck-avatar.png?case=lazy"), and the ones left hanging, closed after their case
const asked = [];
const askedEvents = new (require('events'))();
const hanging = [];
const askedFor = (needle, ms = 8000) => new Promise((resolve) => {
    const done = () => { const hit = asked.filter((x) => x.includes(needle)); if (!hit.length) return false; clearTimeout(t); askedEvents.off('asked', done); resolve(hit); return true; };
    const t = setTimeout(() => { askedEvents.off('asked', done); resolve(asked.filter((x) => x.includes(needle))); }, ms);
    if (!done()) askedEvents.on('asked', done);
});
const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;
    if (p.endsWith('.png')) { asked.push(p + url.search); askedEvents.emit('asked'); }
    res.setHeader('Content-Security-Policy', "img-src 'self' data:");
    if (p === '/theme-loader.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(fs.readFileSync(shared.path('theme-loader.js'))); }
    if (p === '/style.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(root, 'public/css/style.css'))); }
    if (p === '/home.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(root, 'public/css/features/home.css'))); }
    if (p === '/missing-avatar.png') { res.writeHead(404); return res.end(); }
    // the first request for these never gets its whole body; only a second request is answered. stuck: the headers and
    // no byte of the picture (empty). half: the first half of a 96x96 PNG (its size and some rows) and then nothing,
    // so the browser knows the picture's size while the picture never arrives (partial; the review, 12-22).
    if ((p === '/stuck-avatar.png' || p === '/half-avatar.png') && !url.searchParams.has('again')) {
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': (p === '/half-avatar.png' ? BIG_PNG : PNG).length }); hanging.push(res); res.flushHeaders();
        return void (p === '/half-avatar.png' && res.write(BIG_PNG.subarray(0, BIG_PNG.length >> 1)));
    }
    if (p === '/stuck-avatar.png' || p === '/half-avatar.png') { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(p === '/half-avatar.png' ? BIG_PNG : PNG); }
    if (p === '/ok-avatar.png' || (p === '/api/img-proxy' && url.searchParams.get('url') === twitchAvatar)) {
        res.writeHead(200, { 'content-type': 'image/png' });
        return res.end(PNG);
    }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(page);
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-pulse-face-')), args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
    try {
        const p = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        await p.goto(base, { maxMs: 5000 });
        // Render one LIVE NOW card for a person and measure its face: the text colour against every colour stop of the
        // computed background (var() and color-mix resolved by the browser).
        const measure = `(async (person) => {
            _renderHomePulse({ liveNow: Object.assign({ viewer_count: 5 }, person) });
            const face = () => document.querySelector('#pulse-grid .pulse-fact-face');
            for (let i = 0; i < 60 && face() && face().querySelector('img') && !face().querySelector('img').complete; i++) await new Promise((r) => setTimeout(r, 25));
            await new Promise((r) => setTimeout(r, 60));
            const f = face(); const cs = getComputedStyle(f); const img = f.querySelector('img');
            const toRgb = (t) => { let m = t.match(/^rgba?\\(([\\d.]+)[ ,]+([\\d.]+)[ ,]+([\\d.]+)/); if (m) return [+m[1], +m[2], +m[3]];
                m = t.match(/^color\\(srgb ([\\d.e-]+) ([\\d.e-]+) ([\\d.e-]+)/); if (m) return [m[1] * 255, m[2] * 255, m[3] * 255]; return null; };
            const stops = (cs.backgroundImage.match(/(rgba?\\([^)]*\\)|color\\(srgb [^)]*\\))/g) || []).map(toRgb).filter(Boolean);
            const lum = (c) => c.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
            const ink = lum(toRgb(cs.color));
            const ratios = stops.map((c) => { const L = lum(c); return (Math.max(L, ink) + 0.05) / (Math.min(L, ink) + 0.05); });
            return { text: f.textContent.trim(), hasPic: f.classList.contains('has-pic'), imgShown: !!(img && img.naturalWidth > 0 && img.getBoundingClientRect().width >= 30),
                bg: cs.backgroundImage.slice(0, 160), stops: stops.length, min: ratios.length ? Math.min(...ratios) : 0 };
        })`;
        const run = async (person) => p.evaluate(`${measure}(${JSON.stringify(person)})`);

        // A picture that loads: the picture, whole, no letter over it.
        const ok = await run({ username: 'okpic', display_name: 'Okpic', avatar_url: '/ok-avatar.png', profile_color: '#ffffff' });
        assert.ok(ok.hasPic && ok.imgShown && ok.text === '', 'a picture that loads shows whole, no initial: ' + JSON.stringify(ok));
        assert.equal(await p.evaluate(`document.querySelector('.pulse-fact-face img').getAttribute('src')`), '/ok-avatar.png',
            'other avatar sources keep their existing URL');

        for (const width of [390, 1280]) {
            const context = await browser.newContext();
            const themed = await h.openPage(browser, context, { width, height: 900 });
            try {
                for (const [theme, mode] of [['paper', 'light'], ['vibe', 'dark']]) {
                    await themed.goto(base + '/?ov-try=' + theme);
                    const label = width + 'px ' + theme;
                    const picture = await themed.evaluate(`${measure}(${JSON.stringify({ username: 'twitch', avatar_url: twitchAvatar })})`);
                    assert.ok(picture.hasPic && picture.imgShown && !picture.text, label + ' loads the Twitch avatar within the image policy');
                    assert.equal(await themed.evaluate('document.documentElement.dataset.themeMode'), mode, label + ' applies the selected theme');
                    assert.ok(await themed.evaluate(`(() => {
                        const oldPicture = document.querySelector('.pulse-fact-face img');
                        _renderHomePulse({ liveNow: {username: 'new', avatar_url: '/ok-avatar.png', viewer_count: 5} });
                        oldPicture.dispatchEvent(new Event('error'));
                        return document.querySelector('.pulse-fact-face img').getAttribute('src') === '/ok-avatar.png';
                    })()`), label + ' discards the old image failure after rendering another person');
                }
            } finally {
                await themed.close();
                await context.dispose();
            }
        }

        // The face's life, on a clock the test turns (its 1 s and 6 s waits run when fire() is called, not in real time):
        // a picture in view (leading) and one far below (lazy), fast, missing, failing, stuck then asked again, and
        // replaced by another render. The review (12-22): a lazy face scrolled into view after six seconds made its first
        // request the retry, and a stuck one then had no second try; the clock starts when the picture is asked for.
        const life = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        await life.goto(base, { maxMs: 5000 });
        await life.evaluate(`(() => {
            const real = window.setTimeout.bind(window), realClear = window.clearTimeout.bind(window);
            const timers = new Map(); let next = 1e6;
            window.setTimeout = (fn, ms, ...rest) => { if (ms === 1000 || ms === 6000) { timers.set(++next, { fn, ms }); return next; } return real(fn, ms, ...rest); };
            window.clearTimeout = (id) => { timers.delete(id); realClear(id); };
            window.__pending = () => [...timers.values()].map((t) => t.ms).sort((x, y) => x - y);
            window.__fire = () => { const due = [...timers.values()]; timers.clear(); due.forEach((t) => t.fn()); return due.length; };
            window.__until = (test, ms = 8000) => new Promise((resolve) => { const end = performance.now() + ms;
                const go = () => test() ? resolve(true) : performance.now() > end ? resolve(false) : real(go, 25); go(); });
            window.__frames = (n) => new Promise((resolve) => { const go = () => n-- > 0 ? requestAnimationFrame(go) : resolve(); go(); });
            window.__face = () => document.querySelector('#pulse-grid .pulse-fact-face');
            window.__look = () => { const f = __face(); return { text: f.textContent.trim(), hasPic: f.classList.contains('has-pic'), colour: /gradient/.test(getComputedStyle(f).backgroundImage) }; };
        })()`);
        const person = (avatar) => JSON.stringify({ liveNow: { username: 'slow', display_name: 'Slow', viewer_count: 5, avatar_url: avatar, profile_color: '#0055aa' } });
        const shut = () => { while (hanging.length) hanging.pop().destroy(); };
        const COLOUR = { text: '', hasPic: false, colour: true }, INITIAL = { text: 'S', hasPic: false, colour: true }, PICTURE = { text: '', hasPic: true, colour: false };

        // Each stall twice: empty (headers, no byte) and partial (the size arrives, the picture does not; the review, 12-22:
        // the size made naturalWidth nonzero, which read as loaded, so a picture stalled after its size was never asked
        // again). Until the picture has really loaded, a stuck one is asked for once more.
        const sized = async (needle) => { // partial: the browser has the size and the picture is still incomplete
            assert.ok(await life.evaluate(`__until(() => { const i = __face().querySelector('img'); return i && i.naturalWidth > 0; })`), needle + ': the size arrives');
            assert.deepEqual(await life.evaluate(`(() => { const i = __face().querySelector('img'); return { width: i.naturalWidth, complete: i.complete }; })()`),
                { width: 96, complete: false }, needle + ': the size is known, the picture is not loaded');
        };
        for (const [kind, file] of [['empty', '/stuck-avatar.png'], ['partial', '/half-avatar.png']]) {
            // leading, stuck, then recovered: the colour at once, the initial after a second, a new request after six
            const lead = `case=lead-${kind}`;
            assert.deepEqual(await life.evaluate(`(_renderHomePulse(${person(file + '?' + lead)}), __look())`), COLOUR, kind + ': at first the colour, no letter that would flash');
            assert.deepEqual(await askedFor(lead), [file + '?' + lead], kind + ': a picture in view is asked for once, at once');
            assert.ok(await life.evaluate(`__until(() => __pending().join() === '1000,6000')`), kind + ': the face in view starts its clocks: ' + await life.evaluate('__pending().join()'));
            if (kind === 'partial') await sized(lead);
            assert.deepEqual(await life.evaluate(`(__fire(), __look())`), INITIAL, kind + ': a slow picture shows the initial on the colour');
            assert.deepEqual(await askedFor(lead + '&again'), [file + '?' + lead + '&again=1'], kind + ': a picture stuck for six seconds is asked for again');
            assert.ok(await life.evaluate(`__until(() => __face().classList.contains('has-pic'))`), kind + ': the picture, asked for again, arrives');
            assert.deepEqual(await life.evaluate('__look()'), PICTURE, kind + ': the picture, asked for again, takes its place');
            shut();

            // lazy: far below the view, nothing is asked for and no clock runs; time passes; scrolled to, the first request
            // is the picture itself, and when it sticks the retry still comes
            const lazy = `case=lazy-${kind}`;
            await life.evaluate(`(() => { const gap = document.createElement('div'); gap.id = 'gap'; gap.style.height = '9000px';
                document.body.prepend(gap); scrollTo(0, 0); _renderHomePulse(${person(file + '?' + lazy)}); })()`);
            await life.evaluate('__frames(6)');
            assert.deepEqual(asked.filter((x) => x.includes(lazy)), [], kind + ': a face far below the view is not asked for yet');
            assert.deepEqual(await life.evaluate('__pending()'), [], kind + ': and its clocks do not run before it is asked for');
            await life.evaluate('__fire()');
            await life.evaluate(`document.getElementById('home-pulse-section').scrollIntoView()`);
            assert.deepEqual(await askedFor(lazy), [file + '?' + lazy], kind + ': scrolled into view after the six seconds, its first request is the picture, not the retry');
            assert.ok(await life.evaluate(`__until(() => __pending().join() === '1000,6000')`), kind + ': its clocks start when it is asked for: ' + await life.evaluate('__pending().join()'));
            if (kind === 'partial') await sized(lazy);
            assert.deepEqual(await life.evaluate(`(__fire(), __look())`), INITIAL, kind + ': the lazy face, stuck, shows its initial');
            assert.deepEqual(await askedFor(lazy + '&again'), [file + '?' + lazy + '&again=1'], kind + ': the stuck lazy picture is asked for again');
            assert.ok(await life.evaluate(`__until(() => __face().classList.contains('has-pic'))`), kind + ': and the lazy picture arrives');
            assert.deepEqual(await life.evaluate('__look()'), PICTURE, kind + ': the lazy picture takes its place');
            shut();
            await life.evaluate(`(document.getElementById('gap').remove(), scrollTo(0, 0))`);
        }

        // fast: the picture, and no clock left to ask again
        await life.evaluate(`_renderHomePulse(${person('/ok-avatar.png?case=fast')})`);
        assert.ok(await life.evaluate(`__until(() => __face().classList.contains('has-pic'))`), 'a fast picture shows');
        await life.evaluate('__frames(3)');
        assert.deepEqual(await life.evaluate(`(__fire(), __look())`), PICTURE, 'a fast picture stays, no letter after it');
        assert.deepEqual(asked.filter((x) => x.includes('case=fast')), ['/ok-avatar.png?case=fast'], 'a fast picture is asked for once');

        // failing: the initial, and no retry of a picture the server refused
        await life.evaluate(`_renderHomePulse(${person('/missing-avatar.png?case=err')})`);
        assert.ok(await life.evaluate(`__until(() => !__face().querySelector('img'))`), 'a failed picture is dropped');
        assert.deepEqual(await life.evaluate(`(__fire(), __look())`), INITIAL, 'a failed picture leaves the initial on the colour');
        await life.evaluate('__frames(3)');
        assert.deepEqual(asked.filter((x) => x.includes('case=err')), ['/missing-avatar.png?case=err'], 'a refused picture is not asked for again');

        // missing: no picture at all is the initial at once
        assert.deepEqual(await life.evaluate(`(_renderHomePulse(${person('')}), __look())`), INITIAL, 'no picture is the initial at once');

        // replaced: a stuck face's clocks, empty or partial, do not reach the person drawn in its place
        for (const [kind, file] of [['empty', '/stuck-avatar.png'], ['partial', '/half-avatar.png']]) {
            const old = `case=old-${kind}`;
            await life.evaluate(`_renderHomePulse(${person(file + '?' + old)})`);
            assert.deepEqual(await askedFor(old), [file + '?' + old]);
            assert.ok(await life.evaluate(`__until(() => __pending().length === 2)`), kind + ': the stuck face is counting');
            if (kind === 'partial') await sized(old);
            await life.evaluate(`_renderHomePulse({ liveNow: { username: 'new', display_name: 'New', viewer_count: 5, avatar_url: '/ok-avatar.png?case=new-${kind}' } })`);
            assert.ok(await life.evaluate(`__until(() => __face().classList.contains('has-pic'))`), kind + ': the new picture shows');
            await life.evaluate('(__fire(), __frames(3))');
            assert.deepEqual(await life.evaluate('__look()'), PICTURE, kind + ': the replaced face leaves the new one alone');
            assert.deepEqual(asked.filter((x) => x.includes(old)), [file + '?' + old], kind + ': a replaced face is not asked for again');
            assert.deepEqual(asked.filter((x) => x.includes(`case=new-${kind}`)), [`/ok-avatar.png?case=new-${kind}`], kind + ': the new face is asked for once');
            shut();
        }
        await life.close();

        // The layout must not hang on one font's widths (the review, 12-22: on the hosted runner, whose sans-serif is DejaVu
        // Sans, TOP FANS's "10,415" left its words under 6.5em, they went under it and the whole row stood 142.375 px).
        // Each layout check runs in the page's own font and again in every wide Linux fallback this machine has.
        const fontProbe = await h.openPage(browser, await browser.newContext(), { width: 390, height: 300 });
        await fontProbe.goto(base);
        const fonts = [''].concat(await fontProbe.evaluate(`['DejaVu Sans', 'Liberation Sans'].filter((f) => {
            const c = document.createElement('canvas').getContext('2d'), w = (font) => { c.font = font; return c.measureText('10,415 channel points earned').width; };
            return w("16px '" + f + "', monospace") !== w('16px monospace') && w("16px '" + f + "', serif") !== w('16px serif');
        })`));
        await fontProbe.close();
        console.log('layout fonts: ' + fonts.map((f) => f || 'the page font').join(', '));
        const useFont = (pg, font) => font ? pg.evaluate(`(() => { const st = document.createElement('style');
            st.textContent = "#pulse-grid, #pulse-grid * { font-family: '${font}' !important; }"; document.head.append(st); })()`) : null;

        // A card is as tall as its words: the number and what it counts are one line, nothing is cut.
        for (const width of [390, 1280]) for (const font of fonts) {
            const sized = await h.openPage(browser, await browser.newContext(), { width, height: 900 });
            await sized.goto(base);
            await useFont(sized, font);
            // A count every place confirmed (viewer_count_complete, server/home/routes.js) is the count; one without that
            // mark is a floor (the review of #1710: unknown completeness is never shown as the exact number).
            for (const [complete, expected] of [[true, 'viewer watching'], [undefined, 'at least this many watching']]) {
                const cards = await sized.evaluate(`(() => {
                    const who = { username: 'alex', display_name: 'Alex', avatar_url: '/ok-avatar.png' };
                    _renderHomePulse({ liveNow: { ...who, viewer_count: 1, viewer_count_complete: ${complete} }, justWrapped: { ...who, seconds: 480, peak_viewers: 2 }, streamsDay: { streams: 21, hours: 23.2, channels: 9 },
                        chatDay: { messages: 832, chatters: 32 }, topStreamer: { ...who, hours: 62, peak_viewers: 8 }, topFan: { ...who, points: 10415 } });
                    return [...document.querySelectorAll('.pulse-fact-card')].map((c) => { const box = (x) => c.querySelector(x).getBoundingClientRect();
                        const w = c.querySelector('.pulse-fact-context'), n = box('.pulse-fact-number'), t = box('.pulse-fact-context');
                        return { kicker: c.querySelector('.pulse-kicker').textContent, words: w.textContent, height: c.getBoundingClientRect().height, beside: t.left > n.right && t.top < n.bottom && t.bottom > n.top, cut: w.scrollHeight > w.clientHeight + 1 }; });
                })()`);
                const label = width + 'px' + (font ? ' ' + font : '') + (complete ? '' : ' unconfirmed');
                assert.equal(cards.length, 6);
                for (const c of cards) assert.ok(c.height <= 136 && c.beside && !c.cut, label + ': compact, the words beside the number and whole: ' + JSON.stringify(c));
                assert.equal(cards[0].words, expected, label + (complete ? ': one confirmed viewer is not "1 viewers"' : ': an unconfirmed count is a floor'));
            }
            await sized.close();
        }

        // Every card, with the words they really carry, in Paper and Vibe at 390 and 1280 (the review, 12-22: a 123 px card
        // cut eight captions and three headings: JUST WRAPPED's "ended 2h ago · peak 9 viewers" needed 49 px and got 32,
        // LONGEST's title beside "11 h 59 m" got 32 of 114). Each heading and caption is whole inside its card, the words
        // sit beside the number or, when the number leaves them too little room, under it, and a card stays compact.
        for (const width of [390, 1280]) {
            for (const [theme, font] of [['paper', ''], ['vibe', '']].concat(fonts.filter(Boolean).map((f) => ['paper', f]))) {
                const sized = await h.openPage(browser, await browser.newContext(), { width, height: 900 });
                await sized.goto(base + '/?ov-try=' + theme);
                await useFont(sized, font);
                const label = width + 'px ' + theme + (font ? ' ' + font : '');
                const cards = await sized.evaluate(`(() => {
                    window.timeAgo = () => '2h ago';
                    const who = (n) => ({ username: 'viber' + n, display_name: 'Viber number ' + n, avatar_url: '/ok-avatar.png' });
                    _renderHomePulse({
                        liveNow: { ...who(1), viewer_count: 12, ai_viewer_count: 3 }, justWrapped: { ...who(2), seconds: 3840, peak_viewers: 9, ended_at: 1 },
                        streamsDay: { streams: 21, hours: 23.2, channels: 9 }, chatDay: { messages: 1234, chatters: 17 },
                        topStreamer: { ...who(3), hours: 62, peak_viewers: 8 }, busiestChat: { ...who(4), messages_per_minute: 14, window: 'last 10 minutes' },
                        topFan: { ...who(5), points: 10415 }, newChannels: { count: 3, newest: who(6) }, mostFollowedNewChannel: { ...who(7), follows: 12 },
                        followsDay: { follows: 40, channels: 11 }, newPeople: { count: 25, before: 20, newest: who(8) }, watchedWeek: { hours: 1234.5, before: 1500 },
                        busiestHour: { hour_utc: 22, viewers: 31 }, longestStream: { ...who(9), seconds: 43140, title: 'Building the whole OpenVibe home page live, start to finish, with chat' },
                        mostDaysLive: { ...who(10), days: 7 }, risingChannel: { ...who(11), follows: 4 }, firstChattersWeek: { count: 48, before: 30 },
                        clipsWeek: { count: 19, before: 25 }, newPeaks: { count: 6, before: 2, best: { ...who(12), peak: 140 } },
                        watchingNow: { count: 57, busiest: who(13) }, returningViewers: { count: 230, fresh: 41, before: 200 },
                        openCoinsToday: 98765, dailyFinished: 14,
                    });
                    const inside = (r, c) => r.left >= c.left - 0.5 && r.right <= c.right + 0.5 && r.top >= c.top - 0.5 && r.bottom <= c.bottom + 0.5;
                    const whole = (x) => x.scrollWidth <= x.clientWidth + 1 && x.scrollHeight <= x.clientHeight + 1;
                    return [...document.querySelectorAll('.pulse-fact-card')].map((c) => {
                        const k = c.querySelector('.pulse-kicker'), w = c.querySelector('.pulse-fact-context'), num = c.querySelector('.pulse-fact-number');
                        const cr = c.getBoundingClientRect(), kr = k.getBoundingClientRect(), wr = w.getBoundingClientRect(), n = num.getBoundingClientRect();
                        const pad = parseFloat(getComputedStyle(c).paddingBottom) + parseFloat(getComputedStyle(c).borderBottomWidth);
                        return { kicker: k.textContent, words: w.textContent,
                            headingWhole: whole(k) && inside(kr, cr), wordsWhole: whole(w) && inside(wr, cr), numberInside: inside(n, cr),
                            place: wr.left >= n.right - 0.5 && wr.top < n.bottom && wr.bottom > n.top ? 'beside' : wr.top >= n.bottom - 0.5 ? 'under' : 'over',
                            needs: Math.round(Math.max(kr.bottom, wr.bottom, n.bottom) + pad - cr.top) };
                    });
                })()`);
                assert.equal(cards.length, 23, label + ': every card renders');
                for (const c of cards) {
                    assert.ok(c.headingWhole, label + ': the heading is whole: ' + JSON.stringify(c));
                    assert.ok(c.wordsWhole, label + ': the caption is whole: ' + JSON.stringify(c));
                    assert.ok(c.numberInside, label + ': the number is inside its card: ' + JSON.stringify(c));
                    assert.ok(c.place !== 'over', label + ': the words sit beside or under the number: ' + JSON.stringify(c));
                    assert.ok(c.needs <= 180, label + ': the card stays compact (its own words, at most 180 px; three short lines stay under 136 above): ' + JSON.stringify(c));
                }
                const longest = cards.find((c) => c.kicker === 'LONGEST STREAM THIS WEEK');
                assert.equal(longest.place, 'under', label + ': a long title under a wide number, not squeezed beside it');
                assert.match(cards.find((c) => c.kicker === 'JUST WRAPPED').words, /ended 2h ago · peak 9 viewers/);
                await sized.close();
            }
        }

        // A picture that fails, and no picture: the initial reads on its colour (4.5:1 on every stop).
        const colours = ['#ffffff', '#ffd400', '#f5a623', '#ffff00', '#00ff00', '#2dd4bf', '#808080', '#9a9a9a', '#777777', '#6b7280',
            '#ff0000', '#0000ff', '#000000', '#e5e7eb', '#14b8a6'];
        const names = 'abcdefghijklmnopqrstuvwxyz'.split('').map((c) => c + 'viber' + c.charCodeAt(0)).concat(['thatguymarcus21', 'savita', 'alex', 'goosely']);
        const cases = [
            ...colours.map((c) => ({ username: 'broken' + c.slice(1), display_name: 'Broken', avatar_url: '/missing-avatar.png', profile_color: c })),
            ...colours.map((c) => ({ username: 'none' + c.slice(1), display_name: 'None', profile_color: c })),
            ...names.map((n) => ({ username: n, display_name: n })),
            ...names.slice(0, 8).map((n) => ({ username: n, display_name: n, avatar_url: '/missing-avatar.png' })),
        ];
        let worst = { min: 99 };
        for (const person of cases) {
            const m = await run(person);
            assert.ok(!m.hasPic && m.text.length === 1, `${person.username}: the initial stands in for a missing or failed picture: ${JSON.stringify(m)}`);
            assert.ok(m.stops >= 2 && /gradient/.test(m.bg), `${person.username}: the initial sits on the person's colour: ${m.bg}`);
            assert.ok(m.min >= 4.5, `${person.username} (${person.profile_color || 'drawn colour'}${person.avatar_url ? ', failed picture' : ''}): the initial keeps 4.5:1, measured ${m.min.toFixed(2)}:1`);
            if (m.min < worst.min) worst = { min: m.min, who: person.username };
        }
        console.log(`worst contrast ${worst.min.toFixed(2)}:1 (${worst.who}) over ${cases.length} faces`);
        console.log('home-pulse-face-fallback-chrome: passed');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });

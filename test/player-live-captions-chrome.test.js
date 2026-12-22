'use strict';
/* Live captions in the real Shared renderer (M30 step 4, Review 4 proof): the shipped
 * _pushLiveCaption from stream-player.js drives the REAL ov-captions.js (no fake): the first
 * cue attaches it live to #video-container, the rolling card shows the words, and the CC
 * button is there even before... it appears with the attach. The pinned renderer and prefs
 * are REQUIRED (Review 6: a missing file fails the test, never a silent skip — the pin,
 * Shared 4.464.0, serves both; OV_CAPTIONS_PATH still overrides for local work).
 *
 *   node test/player-live-captions-chrome.test.js
 *   OV_CAPTIONS_PATH=/path/to/ov-captions.js node test/player-live-captions-chrome.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('player-live-captions-chrome: skipped (no Chrome)');
    process.exit(0);
}
function findCaptionsJs() {
    if (process.env.OV_CAPTIONS_PATH && fs.existsSync(process.env.OV_CAPTIONS_PATH)) return process.env.OV_CAPTIONS_PATH;
    try {
        const p = require.resolve('openvibe-shared/ov-captions');
        if (fs.existsSync(p)) return p;
    } catch { /* not in the pin yet */ }
    const direct = path.join(__dirname, '..', 'node_modules', 'openvibe-shared', 'ov-captions.js');
    if (fs.existsSync(direct)) return direct;
    return null;
}
let prefsJs = null;
try { const p = require.resolve('openvibe-shared/player-prefs'); if (fs.existsSync(p)) prefsJs = p; } catch { /* pre-prefs pin */ }
const captionsJs = findCaptionsJs();
assert.ok(captionsJs, 'the pinned openvibe-shared must serve ov-captions.js (pin v4.464.0+; or set OV_CAPTIONS_PATH)');
assert.ok(prefsJs, 'the pinned openvibe-shared must serve player-prefs.js (the off/on proof needs the real prefs renderer)');
const root = path.join(__dirname, '..');
// The caption block as shipped (lazy loader + push + render, contiguous in stream-player.js):
// extracted whole so the lazy path is what runs -- the page above loads NEITHER file eagerly.
const playerCaptionBlock = (() => {
    const src0 = fs.readFileSync(path.join(root, 'public/js/stream-player.js'), 'utf8');
    const a = src0.indexOf('let _captionAssetsPromise');
    const b = src0.indexOf('function destroyPlayer()');
    assert.ok(a >= 0 && b > a, 'the caption lazy-load block must exist in stream-player.js');
    return src0.slice(a, b);
})();
const src = fs.readFileSync(path.join(root, 'public/js/stream-player.js'), 'utf8');
function extract(name) {
    const m = new RegExp(`(?:async )?function ${name}\\(`).exec(src);
    assert.ok(m, `${name}() must exist`);
    let i = m.index + m[0].length;
    for (let parens = 1; parens; i++) { if (src[i] === '(') parens++; else if (src[i] === ')') parens--; }
    i = src.indexOf('{', i);
    for (let depth = 0; i < src.length; i++) {
        if (src[i] === '{') depth++; else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(m.index, i + 1); }
    }
    throw new Error(`unbalanced ${name}`);
}
const page = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%;background:#0b0e14}
#video-container{position:fixed;inset:0}
#video-element{position:absolute;inset:0;width:100%;height:100%;background:#000}
</style></head><body>
<div id="video-container"><div id="video-element"></div></div>
<script>
var player = {};
var _playerGen = 1;
${playerCaptionBlock}
window.__ready = true;
</script></body></html>`;

// The REAL loaders carry prefs + renderer before the player (03:53): the viewer feature,
// the embed page and the popout page -- this test used to inject both privately and pass
// while production loaded neither.
{
    const features = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'public', 'features.json'), 'utf8'));
    const playerJs = features.features.player.js;
    assert.ok(!playerJs.includes('/shared/player-prefs.js') && !playerJs.includes('/shared/ov-captions.js'), 'the player feature does NOT eager-load captions (lazy on first cue, 04:08)');
    const embed = require('../server/streaming/channel-embed');
    for (const [name, html] of [['embed', embed.html()], ['popout', embed.popoutHtml({ username: 'someone' })]]) {
        assert.ok(!html.includes('/shared/player-prefs.js') && !html.includes('/shared/ov-captions.js'), `the ${name} page does not eager-load captions (embed budget, 04:08)`);
    }
    const playerSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'stream-player.js'), 'utf8');
    assert.ok(playerSrc.includes("_ensureCaptionAssets") && playerSrc.includes("load('/shared/player-prefs.js'") && playerSrc.includes("load('/shared/ov-captions.js'"), 'the player lazy-loads prefs + renderer at the loader paths on first cue');
    assert.ok(!page.includes('<script src="/shared/'), 'this test page itself eager-loads neither (the lazy path is exercised)');
}

let holdCaptions = false;
let heldResponses = [];
const server = http.createServer((req, res) => {
    const p = req.url.split('?')[0];
    if (p === '/shared/ov-captions.js' && holdCaptions) { heldResponses.push(res); return; }
    if (p === '/shared/ov-captions.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(fs.readFileSync(captionsJs)); }
    if (p === '/shared/player-prefs.js' && prefsJs) { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(fs.readFileSync(prefsJs)); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(page);
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ovcap-')) });
    try {
        const p = await h.openPage(browser, await browser.newContext(), { width: 900, height: 600 });
        await p.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 8000 });
        const until = async (expr) => { const end = Date.now() + 8000; while (Date.now() < end) { if (await p.evaluate(expr)) return true; await wait(60); } return false; };
        assert.ok(await until(`!!window.__ready`), 'the player caption layer mounts');
        await p.evaluate(`_pushLiveCaption({ text: 'delivered to the viewer', t0_ms: 0, t1_ms: 3000 })`);
        assert.ok(await until(`((document.querySelector('.ovc-card') || {}).textContent || '').includes('delivered to the viewer')`), 'the lazily loaded renderer shows the cue');
        const shown = await p.evaluate(`(() => ({
            card: (document.querySelector('.ovc-card') || {}).textContent || '',
            cc: !!document.querySelector('.ovc-cc'),
            attached: !!(player && player._ovCaptions),
        }))()`);
        assert.strictEqual(shown.card.trim(), 'delivered to the viewer', `the real renderer shows the cue (${JSON.stringify(shown)})`);
        assert.ok(shown.cc, 'the CC button is rendered by the real module');
        assert.ok(shown.attached, 'the player holds the attached caption control');

        // The REAL prefs renderer gates it (Review 5/6): captions off hides, on shows again —
        // unconditionally: the success line below prints only if every assertion here ran.
        assert.strictEqual(await p.evaluate(`!!(window.OVPlayerPrefs && typeof window.OVPlayerPrefs.set === 'function')`), true, 'the real OVPlayerPrefs loaded from the pin');
        const vis = () => p.evaluate(`(() => {
            const cards = [...document.querySelectorAll('.ovc-card')];
            return cards.some((c) => {
                const st = getComputedStyle(c);
                return st.display !== 'none' && st.visibility !== 'hidden' && c.offsetParent !== null;
            });
        })()`);
        assert.strictEqual(await vis(), true, 'visible with the default-on pref');
        await p.evaluate(`window.OVPlayerPrefs.set('captions', false)`);
        await wait(350);
        assert.strictEqual(await vis(), false, 'hidden with captions off in the real prefs');
        await p.evaluate(`window.OVPlayerPrefs.set('captions', true)`);
        await wait(350);
        assert.strictEqual(await vis(), true, 'shown again with captions back on');

        // A cue queued while the lazy assets load belongs to the player it arrived
        // for (04:19): switch streams mid-load and the old cue never renders on the
        // new player; a fresh cue for the new player still does.
        {
            const p2 = await h.openPage(browser, await browser.newContext(), { width: 900, height: 600 });
            try {
                holdCaptions = true;
                await p2.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 8000 });
                const until2 = async (expr) => { const end = Date.now() + 8000; while (Date.now() < end) { if (await p2.evaluate(expr)) return true; await wait(60); } return false; };
                assert.ok(await until2(`!!window.__ready`), 'the second player caption layer mounts');
                await p2.evaluate(`_pushLiveCaption({ text: 'stream A words', t0_ms: 0, t1_ms: 3000 })`);
                await wait(300);
                await p2.evaluate(`player = {}; _playerGen++;`);
                holdCaptions = false;
                for (const res of heldResponses.splice(0)) { res.writeHead(200, { 'content-type': 'application/javascript' }); res.end(fs.readFileSync(captionsJs)); }
                await until2(`!!window.OVCaptions`);
                await wait(500);
                const leaked = await p2.evaluate(`(document.body.textContent || '').includes('stream A words')`);
                assert.strictEqual(leaked, false, 'stream A cue queued during the load never renders on stream B player');
                await p2.evaluate(`_pushLiveCaption({ text: 'stream B words', t0_ms: 0, t1_ms: 3000 })`);
                assert.ok(await until2(`((document.querySelector('.ovc-card') || {}).textContent || '').includes('stream B words')`), 'a cue for the current player renders after the switch');
            } finally { await p2.close().catch(() => {}); }
        }
        // Each cue's language on its own card (reviews of Live #1711), in the real renderer at 390 and 1280 in Shared's
        // Paper and Vibe: a Spanish line, then a Japanese one while the Spanish one is still shown as the previous card,
        // then an untagged one. Every card keeps its own tag (the renderer repaints them untagged), the untagged one is
        // lang="" so it never reads as the page's English, and the shared caption region carries no tag at all.
        // Waits are on the page's own frames until a state holds, never a fixed delay.
        {
            const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
            const themes = BUILTIN_THEMES.filter((t) => t.id === 'paper' || t.id === 'vibe');
            assert.deepStrictEqual(themes.map((t) => t.id).sort(), ['paper', 'vibe'], 'Shared ships Paper and Vibe');
            const until3 = (cond) => `new Promise((ok) => { const end = performance.now() + 8000; const f = () => { let v = false; try { v = !!(${cond}); } catch { /* not yet */ } if (v || performance.now() > end) ok(v); else requestAnimationFrame(f); }; f(); })`;
            const cards = `[...document.querySelectorAll('.ovc-card')].map((c) => {
                const r = c.getBoundingClientRect();
                return { cls: c.classList.contains('is-prev') ? 'prev' : 'cur', text: c.textContent, lang: c.getAttribute('lang'),
                    es: c.matches(':lang(es)'), ja: c.matches(':lang(ja)'), en: c.matches(':lang(en)'),
                    inside: r.width > 0 && r.left >= 0 && r.right <= innerWidth + 0.5 && r.bottom <= innerHeight + 0.5 };
            })`;
            const onlyPrev = (text) => `(() => { const c = document.querySelectorAll('.ovc-card'); return c.length === 1 && c[0].classList.contains('is-prev') && c[0].textContent === ${JSON.stringify(text)}; })()`;
            for (const width of [390, 1280]) for (const { id, variables } of themes) {
                const at = `${width} ${id}`;
                const c3 = await browser.newContext();
                const p3 = await h.openPage(browser, c3, { width, height: 844 });
                try {
                    await p3.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 8000 });
                    assert.strictEqual(await p3.evaluate(until3('window.__ready')), true, `${at}: the player caption layer mounts`);
                    await p3.evaluate(`(() => { const d = document.documentElement; d.lang = 'en'; d.dataset.theme = ${JSON.stringify(id)};
                        for (const [k, v] of Object.entries(${JSON.stringify(variables)})) d.style.setProperty(k, v); })()`);
                    await p3.evaluate(`_pushLiveCaption({ text: 'Hola a todos', t0_ms: 0, t1_ms: 1500, lang: 'es' })`);
                    assert.strictEqual(await p3.evaluate(until3(onlyPrev('Hola a todos'))), true, `${at}: the Spanish cue shows, then becomes the previous line`);
                    await p3.evaluate(`_pushLiveCaption({ text: 'こんにちは、みなさん', t0_ms: 1500, t1_ms: 3000, lang: 'ja' })`);
                    let got = await p3.evaluate(cards);
                    assert.deepStrictEqual(got.map((c) => [c.cls, c.text, c.lang, c.es, c.ja, c.en]), [
                        ['prev', 'Hola a todos', 'es', true, false, false],
                        ['cur', 'こんにちは、みなさん', 'ja', false, true, false],
                    ], `${at}: mixed languages, each card its own (${JSON.stringify(got)})`);
                    assert.ok(got.every((c) => c.inside), `${at}: both cards fit the player (${JSON.stringify(got)})`);
                    assert.strictEqual(await p3.evaluate(until3(onlyPrev('こんにちは、みなさん'))), true, `${at}: the Japanese cue becomes the previous line`);
                    await p3.evaluate(`_pushLiveCaption({ text: 'words with no language', t0_ms: 3000, t1_ms: 4500 })`);
                    got = await p3.evaluate(cards);
                    assert.deepStrictEqual(got.map((c) => [c.cls, c.text, c.lang, c.ja, c.en]), [
                        ['prev', 'こんにちは、みなさん', 'ja', true, false],
                        ['cur', 'words with no language', '', false, false],
                    ], `${at}: an untagged cue is unknown (not the page's English) and the Japanese line keeps ja (${JSON.stringify(got)})`);
                    assert.ok(got.every((c) => c.inside), `${at}: both cards fit the player`);
                    assert.strictEqual(await p3.evaluate(`document.querySelector('.ovc-lines').getAttribute('lang')`), null, `${at}: the caption region itself carries no language`);
                } finally { await p3.close().catch(() => {}); await c3.dispose().catch(() => {}); }
            }
        }
        console.log('player-live-captions-chrome: real OVCaptions renders a pushed live cue with its CC button, real prefs off hides / on shows, queued cue drops on player switch, each cue\'s language on its own card (mixed/unknown) at 390/1280 in Paper/Vibe');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });

'use strict';
/**
 * M7-PIP part 2 (owner, 12-20), in real Chrome: the PiP container matches the site in both themes.
 *   - the border is theme-tinted (accent over the theme line), never the old fixed white, with a soft
 *     accent glow in box-shadow;
 *   - the title is a small glass pill with a 7 px live dot;
 *   - the buttons sit flat in one glass pill, raised targets (36 px mouse, 40 px to a finger), accent hover;
 *   - the resize corner is a clean rounded bracket (no striped gradient), quiet at rest.
 * Measured at 390 + 1280, dark (default Vibe tokens) and light (daylight tokens as theme-loader applies
 * them), docked in the player. Real Chrome over openvibe-shared/browser-harness: skipped (exit 0) without Chrome or with
 * OV_SKIP_BROWSER=1; OV_REQUIRE_BROWSER=1 makes a missing Chrome an error.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const c = require('./helpers/chrome');
const { afterPaint } = require('./helpers/chrome-ready');
c.needChrome('stream-pip-style-chrome');
const root = path.join(__dirname, '..');

const builtin = require(path.join(root, 'node_modules/openvibe-shared/builtin-themes.js'));
const themeVars = (slug) => {
    const t = builtin.BUILTIN_THEMES.find((x) => x.slug === slug);
    return { ...t.variables, ...builtin.deriveTokens(t.variables) };
};
const hexRgb = (hex) => { const n = parseInt(hex.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };

const pipJs = fs.readFileSync(path.join(root, 'public/js/stream-pip.js'), 'utf8');
const pipCss = fs.readFileSync(path.join(root, 'public/css/features/pip.css'), 'utf8');
const page = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>PiP style</title>
<style>*,*::before,*::after{box-sizing:border-box}body{margin:0;background:#0a0f1c;font:14px system-ui}#video-container{position:relative;width:100%;height:540px;background:#111}</style>
<div id="video-container"><video id="main" muted playsinline></video></div>
<script>
const __q = new URLSearchParams(location.search);
if (__q.get('popout') === '1') { try { Object.defineProperty(document, 'pictureInPictureEnabled', { value: true, configurable: true }); } catch {} }
window.OVFloat = { attach(el, opts) {
    const geom = { x: .6, y: .65, w: .25, mode: 'dock', tuck: null, muted: true, at: 0 };
    const small = window.innerWidth < 500;
    el.style.position = 'absolute'; el.style.left = small ? '52%' : '60%'; el.style.top = '62%';
    el.style.width = __q.get('w') ? __q.get('w') + 'px' : (small ? '150px' : '300px');
    el.style.height = __q.get('h') ? __q.get('h') + 'px' : (small ? '86px' : '170px');
    opts.frame && opts.frame.appendChild(el);
    return { geom: () => ({ ...geom }), set(p) { Object.assign(geom, p); },
        settle() {}, save() {}, destroy() {}, tuck() {}, untuck() {}, reset() {}, toggleMode() {}, setAspect() {}, metrics: () => ({ rw: 960 }) };
} };
window.flvjs = { isSupported: () => true, Events: { ERROR: 'error' }, createPlayer() { return { on() {}, attachMediaElement() {}, load() {}, destroy() {} }; } };
window.fetch = async () => ({ ok: true, json: async () => ({ pips: [{ source_msid: 222, title: __q.get('title') || 'Cam2', username: 'alex', slug: null, stream_id: 900, live: true, protocol: 'rtmp', defaults: { x: .7, y: .7, w: .25 }, muted: true }] }) });
</script>
<style>${pipCss}</style>
<script>${pipJs}</script>`;

const server = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(page); });
const MOVING = ['.ov-pip', '.ov-pip *'];   // the PiP and its parts: their finite animations and transitions
const PIP = { id: 555, managed_stream_id: 111, pip_overlays: [{ source_msid: 222, title: 'Cam2', username: 'alex', slug: null, stream_id: 900, live: true, protocol: 'rtmp', defaults: { x: .7, y: .7, w: .25 }, muted: true }] };

/**
 * A fresh tab at width x 800 in its own context: a phone (mobile, touch) under 700 px as the harness opens it, a finger
 * on a wide one when touch is asked, the colour scheme given; the page is the fixture with query, and the PiP is
 * attached and drawn. The touch half must really be touch (pointer: coarse chooses the 40 px targets).
 */
async function openPip(browser, { width, theme = 'dark', touch, query = '' }) {
    const ctx = await browser.newContext();
    const pg = await h.openPage(browser, ctx, { width, height: 800 });
    if (touch && width >= 700) await pg.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await pg.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
    // The entrance and the bar's fade play ten times as fast: the end state measured is the same, sooner.
    await pg.send('Animation.enable');
    await pg.send('Animation.setPlaybackRate', { playbackRate: 10 });
    await pg.goto(`http://127.0.0.1:${server.address().port}/${query}`, { quietMs: 100, minMs: 50 });
    assert.strictEqual(pg.state.doc && pg.state.doc.status, 200, 'the fixture page answered');
    assert.strictEqual(await pg.evaluate("matchMedia('(pointer: coarse)').matches"), !!touch, `${width}px: pointer is ${touch ? 'coarse (a finger)' : 'fine (a mouse)'}`);
    await c.run(pg, async (pip) => { await window.streamPip.attach(pip); }, PIP);
    await c.until(pg, "!!document.querySelector('.ov-pip')", { timeout: 8000, why: 'the PiP is drawn' });
    return { pg, ctx };
}

async function measure(browser, { width, theme, touch, query = '', state = null }) {
    const slug = theme === 'light' ? 'daylight' : 'vibe';
    const vars = themeVars(slug);
    const { pg, ctx } = await openPip(browser, { width, theme, touch, query });
    await c.run(pg, ([v, mode]) => {
        const root_ = document.documentElement;
        for (const [k, val] of Object.entries(v)) root_.style.setProperty(k, val);
        root_.setAttribute('data-theme-mode', mode);
    }, [vars, theme]);
    if (state) await c.run(pg, (s) => { document.querySelector('.ov-pip').dataset.state = s; }, state);
    // Measured at rest: the entrance scale has ended before the mouse comes (as Playwright's hover waited for a still
    // element), and the bar's hover transition has ended after it.
    await afterPaint(pg, MOVING);
    await c.hover(pg, '.ov-pip');
    await afterPaint(pg, MOVING);
    const m = await c.run(pg, () => {
        const el = document.querySelector('.ov-pip');
        const cs = getComputedStyle(el);
        const title = el.querySelector('.ov-pip-title');
        const tcs = getComputedStyle(title);
        const dot = title.querySelector('.ov-pip-dot');
        const actions = el.querySelector('.ov-pip-actions');
        const acs = getComputedStyle(actions);
        const btn = actions.querySelector('[data-act="mute"]') || actions.querySelector('button');   // the extras hide on a small PiP
        const br = btn.getBoundingClientRect();
        const grip = el.querySelector('.ov-pip-resize');
        const after = getComputedStyle(grip, '::after');
        const pr = el.getBoundingClientRect();
        const link = title.querySelector('a') || title;
        const lr = link.getBoundingClientRect();
        return {
            overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            border: cs.borderTopColor, shadow: cs.boxShadow,
            titleRadius: tcs.borderTopLeftRadius, titleBg: tcs.backgroundColor, titleDisplay: tcs.display,
            dot: dot ? [Math.round(dot.getBoundingClientRect().width), Math.round(dot.getBoundingClientRect().height)] : null,
            dotAnim: dot ? getComputedStyle(dot).animationName : null,
            pillRadius: acs.borderTopLeftRadius, pillBg: acs.backgroundColor,
            btn: [Math.round(br.width), Math.round(br.height)],
            gripBg: getComputedStyle(grip).backgroundImage, gripBorderR: after.borderRightWidth, gripRadius: after.borderBottomRightRadius,
            pip: [Math.round(pr.left), Math.round(pr.top), Math.round(pr.right), Math.round(pr.bottom)],
            titleLinkW: tcs.display === 'none' ? null : Math.round(lr.width),
            buttons: [...actions.querySelectorAll('button')].filter((b) => getComputedStyle(b).display !== 'none').map((b) => {
                const r = b.getBoundingClientRect();
                // Tappable: the button's own centre answers to it (not the resize corner, not clipped off).
                const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                return { act: b.dataset.act, x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width),
                    inside: r.left >= pr.left - 1 && r.right <= pr.right + 1 && r.top >= pr.top - 1 && r.bottom <= pr.bottom + 1,
                    hit: !!hit && (hit === b || b.contains(hit)) };
            }),
            errors: [],
        };
    });
    m.errors = c.thrown(pg);
    await c.screenshot(pg, path.join(os.tmpdir(), `m7-pip-style-${theme}-${width}${touch ? '-touch' : ''}.png`));
    await pg.close();
    await ctx.dispose();
    return { m, vars };
}

/**
 * Round 4 (#1629): the layout of the buttons follows the box that is there, not only its width. One page, the PiP
 * set to each border-box size in turn (the engine gives a viewer's minimum on a wide window as 102x57 at 16:9,
 * 77x77 at 1:1 and 58x102 at 9:16): every button that is drawn must be wholly inside the box, answer a tap at its
 * centre (not the resize corner, not clipped) and be at least 30 px wide; and a box with room for one target
 * (content 48x55, 57/62 high above 140 wide) always keeps Mute.
 */
async function sweep(browser, { touch, sizes }) {
    const { pg, ctx } = await openPip(browser, { width: 1280, touch, query: '?w=300&h=169' });
    const bad = [];
    await afterPaint(pg, MOVING);   // the bar has come up: each size below is laid out and read in the same task
    // Every size in one call: setting the size and reading the boxes forces the layout (container queries included)
    // for that size, as one call a size did, without thousands of round trips.
    const all = await c.run(pg, (list) => list.map(([bw, bh]) => {
        const el = document.querySelector('.ov-pip');
        el.style.animation = 'none';   // the entrance scale would shrink the rect being measured
        el.style.width = `${bw}px`; el.style.height = `${bh}px`; el.style.top = '30px'; el.style.left = '40px';
        const pr = el.getBoundingClientRect();
        document.querySelector('.ov-pip-bar').style.opacity = '1';
        document.querySelector('.ov-pip-bar').style.pointerEvents = 'auto';
        return {
            pip: [Math.round(pr.left), Math.round(pr.top), Math.round(pr.right), Math.round(pr.bottom)],
            buttons: [...el.querySelectorAll('.ov-pip-actions button')].filter((b) => b.getClientRects().length > 0).map((b) => {   // drawn: not itself or its pill display:none
                const r = b.getBoundingClientRect();
                const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                return { act: b.dataset.act, x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height),
                    inside: r.left >= pr.left - 1 && r.right <= pr.right + 1 && r.top >= pr.top - 1 && r.bottom <= pr.bottom + 1,
                    hit: !!hit && (hit === b || b.contains(hit)) };
            }),
        };
    }), sizes);
    assert.strictEqual(all.length, sizes.length, 'every size was measured');
    for (const [i, [w, ht]] of sizes.entries()) {
        const m = all[i];
        const label = `${touch ? 'touch' : 'mouse'} pip ${w}x${ht}`;
        for (const b of m.buttons) {
            if (!b.inside) bad.push(`${label}: ${b.act} not inside the box (x=${b.x} y=${b.y} ${b.w}x${b.h}, pip=${m.pip})`);
            else if (!b.hit) bad.push(`${label}: ${b.act} does not answer a tap at its centre (x=${b.x} y=${b.y}, pip=${m.pip})`);
            else if (b.w < 30) bad.push(`${label}: ${b.act} is only ${b.w}px wide`);
        }
        const needH = w - 2 >= 141 ? (touch ? 62 : 57) : 55;   // under it the 36/40 px buttons would sit under the resize corner (bounds as in pip.css)
        if (w - 2 >= 48 && ht - 2 >= needH && !m.buttons.some((b) => b.act === 'mute')) bad.push(`${label}: Mute is gone though a target fits`);
    }
    const errors = c.thrown(pg);
    await pg.close();
    await ctx.dispose();
    assert.deepStrictEqual(errors, [], 'sweep: no page errors');
    assert.deepStrictEqual(bad.slice(0, 12), [], `${bad.length} of ${sizes.length} sizes put a control out of the box or out of reach`);
}

(async () => {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const browser = await c.start();
    try {
        for (const theme of ['dark', 'light']) {
            for (const width of [390, 1280]) {
                const { m, vars } = await measure(browser, { width, theme, touch: width === 390 });
                const [ar, ag, ab] = hexRgb(vars['--accent']);
                const label = `${theme} ${width}px`;
                assert.strictEqual(m.overflow, 0, `${label}: no sideways overflow`);
                assert.deepStrictEqual(m.errors, [], `${label}: no page errors`);
                assert.notStrictEqual(m.border, 'rgba(255, 255, 255, 0.16)', `${label}: border is not the old fixed white (got ${m.border})`);
                const srgb = [ar, ag, ab].map((v) => (v / 255).toFixed(6)).join(' ');
                assert.ok(m.shadow.includes(`color(srgb ${srgb}`) || m.shadow.includes(`rgb(${ar}, ${ag}, ${ab})`), `${label}: soft accent glow in shadow (got ${m.shadow.slice(0, 90)}...)`);
                assert.strictEqual(m.titleRadius, '999px', `${label}: title is a pill`);
                assert.strictEqual(m.titleBg, 'rgba(8, 10, 16, 0.55)', `${label}: title glass over the picture`);
                if (width === 1280) assert.deepStrictEqual(m.dot, [7, 7], `${label}: live dot 7px`);
                else assert.strictEqual(m.titleDisplay, 'none', `${label}: a 150px PiP hides its title by design (container query)`);
                assert.strictEqual(m.pillRadius, '999px', `${label}: actions grouped in one pill`);
                assert.strictEqual(m.pillBg, 'rgba(8, 10, 16, 0.55)', `${label}: actions glass`);
                const minBtn = width === 390 ? 40 : 36;
                assert.ok(m.btn[0] >= minBtn && m.btn[1] >= minBtn, `${label}: button targets >= ${minBtn}px (got ${m.btn})`);
                assert.strictEqual(m.gripBg, 'none', `${label}: corner has no striped gradient`);
                assert.strictEqual(m.gripBorderR, '2px', `${label}: corner bracket drawn`);
                console.log(`ok ${label}: border=${m.border} btn=${m.btn[0]}x${m.btn[1]} dot=${m.dot} grip=${m.gripBorderR}/${m.gripRadius}`);
            }
        }
        // Size/state matrix (review round on #1629): every visible control inside the box at
        // every size, portrait included; the title link never collapses to zero while shown;
        // the dot pulses only for live frames.
        const sizes = [[84, 150], [110, 196], [150, 86], [150, 267], [234, 132], [240, 135], [260, 146], [300, 169], [480, 270]];
        for (const width of [390, 1280]) for (const popout of [false, true]) for (const [w, hgt] of sizes) {
            const query = `?w=${w}&h=${hgt}${popout ? '&popout=1' : ''}`;
            const { m } = await measure(browser, { width, theme: 'dark', touch: width === 390, query });
            const label = `${width}px pip ${w}x${hgt} popout=${popout}`;
            for (const b of m.buttons) {
                assert.ok(b.inside, `${label}: ${b.act} inside the PiP (x=${b.x} y=${b.y} w=${b.w}, pip=${m.pip})`);
                assert.ok(b.hit, `${label}: ${b.act} answers a tap at its centre (x=${b.x} y=${b.y}, pip=${m.pip})`);
                assert.ok(b.w >= 30, `${label}: ${b.act} target >= 30px (got ${b.w})`);
            }
            if (m.titleLinkW != null) assert.ok(m.titleLinkW >= 10, `${label}: title link not collapsed (w=${m.titleLinkW})`);
            assert.deepStrictEqual(m.errors, [], `${label}: no page errors`);
        }
        // A portrait camera PiP at a phone's minimum default area (9:16 of the 150px 16:9 area):
        // Mute must be inside the box and tappable, not clipped past the overflow-hidden edge.
        const portraitMinimum = await measure(browser, { width: 390, theme: 'dark', touch: true, query: '?w=84&h=150' });
        const mute = portraitMinimum.m.buttons.find((b) => b.act === 'mute');
        assert.ok(mute, '84x150 portrait: Mute control is rendered');
        assert.ok(mute.inside, `84x150 portrait: Mute is inside the PiP (x=${mute.x} y=${mute.y} w=${mute.w}, pip=${portraitMinimum.m.pip})`);
        assert.ok(mute.hit, `84x150 portrait: a tap on Mute's centre reaches Mute (x=${mute.x} y=${mute.y}, pip=${portraitMinimum.m.pip})`);
        assert.ok(mute.w >= 30, `84x150 portrait: Mute target is tappable (${mute.w}px)`);
        // A viewer's minimum on a wide window (0.08 of 1280 at 16:9, the same area at 1:1 and 9:16), and every size
        // around it: the layout follows the box's height as well as its width.
        const swept = [];
        for (let w = 40; w <= 170; w += 5) for (let h = 36; h <= 210; h += 6) swept.push([w, h]);
        for (const w of [100, 116, 150, 200]) for (let h = 48; h <= 72; h += 1) swept.push([w, h]);   // every pixel round the thresholds
        for (const s of [[102, 57], [77, 77], [58, 102], [88, 66], [84, 150], [140, 79], [116, 66], [110, 196], [52, 30]]) swept.push(s);
        // Fractional sizes (review on dfc3c3ed): dragging the resize corner draws half pixels, so every threshold is
        // crossed in half-pixel steps in both sizes, from just under to just over it: content 47..48, 81..82, 115..116,
        // 140..141, 230..231, 262..263, 300..301 wide against content 54..57 / 61..62 / 89..90 / 123..124 high, plus
        // the two recorded boxes (65x91.5 mouse, 264.5x58.5 mouse, 84x56.5 touch).
        const halfSteps = (lo) => [lo - 0.5, lo, lo + 0.5, lo + 1, lo + 1.5, lo + 2, lo + 2.5];   // border-box, content = - 2
        for (const cw of [47, 81, 115, 140, 230, 262, 300]) for (const ch of [54, 56, 61, 89, 123]) {
            for (const w of halfSteps(cw + 1)) for (const h of halfSteps(ch + 1)) swept.push([w, h]);
        }
        for (const s of [[65, 91.5], [264.5, 58.5], [84, 56.5], [264.5, 59], [84, 57], [83.75, 91.25], [141.5, 63.5]]) swept.push(s);
        await sweep(browser, { touch: false, sizes: swept });
        await sweep(browser, { touch: true, sizes: swept });
        const minLandscape = await measure(browser, { width: 1280, theme: 'dark', touch: false, query: '?w=102&h=57' });
        assert.deepStrictEqual(minLandscape.m.buttons.map((b) => b.act).sort(), ['mute', 'tuck'], '102x57: the two controls that fit are drawn, Reset steps aside');
        // A long channel/cam name ellipsizes in the pill; it never collapses the link to zero.
        for (const [w, hgt] of [[320, 180], [480, 270], [900, 506]]) {
            const { m } = await measure(browser, { width: 1280, theme: 'dark', touch: false, query: `?w=${w}&h=${hgt}&title=${encodeURIComponent('A very long camera name that keeps going')}` });
            assert.ok(m.titleLinkW >= 10, `long title at ${w}px: link ellipsizes, not zero (w=${m.titleLinkW})`);
            for (const b of m.buttons) assert.ok(b.inside, `long title at ${w}px: ${b.act} inside`);
        }
        for (const state of ['waiting', 'offline']) {
            const { m } = await measure(browser, { width: 1280, theme: 'dark', touch: false, query: '?w=300&h=169', state });
            assert.strictEqual(m.dotAnim, 'none', `${state}: live dot does not pulse without live frames (got ${m.dotAnim})`);
        }
        const live = await measure(browser, { width: 1280, theme: 'dark', touch: false, query: '?w=300&h=169', state: 'live' });
        assert.notStrictEqual(live.m.dotAnim, 'none', `live: dot pulses (got ${live.m.dotAnim})`);
        console.log('stream-pip-style-chrome: theme border+glow, title pill+dot, button pill targets, corner bracket, both themes at 390/1280 + size/popout/state matrix: passed');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });

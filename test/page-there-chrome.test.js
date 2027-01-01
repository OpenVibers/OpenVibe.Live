'use strict';
/**
 * "Your page there" in Chrome (public/js/page-there.js, public/css/features/page-there.css) at 390 and 1280 px, dark
 * and light: the real script and stylesheets over the kit, against a stub of the owner routes whose check is the real
 * RobotStreamer rules (server/profiles-elsewhere/robotstreamer.js). Never RobotStreamer itself, never the network.
 *
 *  - no sideways scroll; every control is a 44 px target;
 *  - the preview is a sandboxed frame without scripts, its own policy pictures from i.imgur.com only, 349 px wide on a
 *    phone and 709 on a computer, dark grey with 12 / 14 px grey centred text;
 *  - the problems show as you type, in plain words with where; Save waits until there are none;
 *  - nothing below the text moves while typing (the count, the problems, the preview and Save keep their place);
 *  - a ready part asks for a picture on i.imgur.com, refuses another address there and then, and goes in at the cursor;
 *  - Save and Take back; the button rows tab draws a row in its colours and saves where each button came from;
 *  - Add steering buttons: a row of six mapped to the stage, in the form only, the buttons there kept; Save sends their
 *    keys (the arrows, Space and X, W S A D as alt_keycodes), which the server writes for a new button;
 *  - a stage button with no word stops Save before the rows are written there (the real rs-presses rules);
 *  - held-save: while the rows' PUT is held, typing reaches nothing, so the rows there and what each press does here
 *    are one snapshot (a command renamed before Save is the new name in both) and the form shows what was saved;
 *  - switch-during-check: Save on slot A, its press check (or its rows' PUT) held, A closed and slot B opened: every
 *    write goes to A with A's page_ref, nothing is written to B and B's sheet is not redrawn; staying on A, both land.
 *
 *   ov test test/page-there-chrome.test.js      (OV_PAGE_THERE_SHOTS=<dir> keeps screenshots)
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
const { gotoReady, afterPaint } = require('./helpers/chrome-ready');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('page-there-chrome: skipped (no Chrome)'); process.exit(0); }
const rs = require('../server/profiles-elsewhere/robotstreamer');
const rsPresses = require('../server/integrations/rs-presses');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const shared = (p) => fs.readFileSync(path.join(root, 'node_modules/openvibe-shared', p), 'utf8');
const ROWS = [{ label: 'Drive', buttons: [{ label: 'Fwd', command: 'f', price: 0, keycode: 87, style: { bg: '222222', text: 'ffffff' }, alt_keycodes: [38], sound: 'snd_9' }] }];
let page, versions, puts, presses, pressPuts;
let holdPut = null;   // an array: the rows' PUT waits there until the test lets it answer
let holdCheck = null; // an array: the press check waits there until the test lets it answer
let aRef = null;      // slot A's page_ref, when the test gives it one
// Slot B (8): another slot's page with rows of its own; every write to it is kept to be counted.
const API_B = '/api/streams/managed/8/elsewhere/robotstreamer';
const ROWS_B = [{ label: 'B row', buttons: [{ label: 'Go', command: 'go', price: 0, style: { bg: '333333', text: 'ffffff' } }] }];
let bWrites = [];
const reset = () => {
    page = { name: 'Rover 6980', description: 'Welcome to the rover.<br><a href=https://openvibe.live>OpenVibe.Live</a>', panels: JSON.parse(JSON.stringify(ROWS)) };
    versions = { name: 0, description: 0, panels: 0 };
    puts = [];
    presses = { on: false, cooldown: 0, commands: { f: { label: 'Fwd', does: 'say', say: 'Forward we go' } } };
    pressPuts = [];
};
reset();
const theme = (t) => t === 'light'
    ? '--bg-primary:#f6f7fa;--bg-card:#fff;--bg-hover:#eef1f6;--bg-input:#fff;--text-primary:#182033;--text-secondary:#4d566b;--border:#cbd2df;--accent:#0560b8;--danger-text:#b42318;--success-text:#146c2e;color-scheme:light'
    : '--bg-primary:#10131d;--bg-card:#181d2b;--bg-hover:#222838;--bg-input:#121624;--text-primary:#edf0f6;--text-secondary:#b2bdd1;--border:#394253;--accent:#4ea1ff;--danger-text:#ff8a80;--success-text:#6fdc8c;color-scheme:dark';
const html = (t) => `<!doctype html><html data-theme="${t}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/kit.css"><link rel="stylesheet" href="/ov-color-picker.css"><link rel="stylesheet" href="/page-there.css">
<style>:root{${theme(t)}} body{margin:0;background:var(--bg-primary);color:var(--text-primary)}</style></head>
<body><main style="padding:16px"><button id="open" class="ovk-btn ovk-btn--quiet" type="button">Your page there</button></main>
<script>window.__errs = []; addEventListener('error', (e) => __errs.push(e.message)); addEventListener('unhandledrejection', (e) => __errs.push(String(e.reason && (e.reason.message || e.reason.stack) || e.reason)));</script>
<script>window.currentUser = { id: 1 };</script>
<script>window.api = async (p, o = {}) => { const r = await fetch('/api' + p, { method: o.method || 'GET', headers: { 'content-type': 'application/json' }, body: o.body ? JSON.stringify(o.body) : undefined });
const data = await r.json(); if (!r.ok) throw { status: r.status, message: data.error, data }; return data; };</script>
<script src="/ov-color-picker.js"></script><script src="/page-there.js"></script>
<script>document.getElementById('open').addEventListener('click', () => ovPageThere.open(7, '6980'));</script></body></html>`;

const API = '/api/streams/managed/7/elsewhere/robotstreamer';
const server = http.createServer((req, res) => {
    // Live's own policy for these: images from i.imgur.com may show; the frame inherits it and adds its own.
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://i.imgur.com");
    const files = { '/style.css': () => read('public/css/style.css'), '/kit.css': () => shared('kit.css'), '/ov-color-picker.css': () => shared('ov-color-picker.css'),
        '/page-there.css': () => read('public/css/features/page-there.css'), '/ov-color-picker.js': () => shared('ov-color-picker.js'), '/page-there.js': () => read('public/js/page-there.js') };
    const url = new URL(req.url, 'http://x');
    if (files[url.pathname]) { res.setHeader('Content-Type', url.pathname.endsWith('.css') ? 'text/css' : 'application/javascript'); return res.end(files[url.pathname]()); }
    if (url.pathname.startsWith('/ov-small-actions.css')) { res.setHeader('Content-Type', 'text/css'); return res.end(shared('ov-small-actions.css')); }
    if (!url.pathname.startsWith('/api/')) { res.setHeader('Content-Type', 'text/html'); return res.end(html(url.searchParams.get('theme') || 'dark')); }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
        const json = body ? JSON.parse(body) : {};
        const send = (status, out) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(out)); };
        if (url.pathname === '/api/sounds/channel/1') return send(200, { sounds: [{ command: 'bonk' }, { command: 'airhorn' }, { command: 'bonk' }] });
        if (url.pathname.startsWith(API_B)) {
            if (req.method === 'GET' && url.pathname === API_B) return send(200, { site: 'RobotStreamer', fields: rs.fields(), versions: { name: 0, description: 0, panels: 0 }, page_ref: 'b-ref',
                page: { name: 'Slot B rover', description: 'Slot B page.', panels: JSON.parse(JSON.stringify(ROWS_B)) } });
            if (req.method === 'GET' && url.pathname === `${API_B}/presses`) return send(200, { on: true, cooldown: 0, commands: { go: { label: 'Go', does: 'chat' } } });
            if (req.method === 'POST' && url.pathname === `${API_B}/check`) return send(200, { problems: rs.check(json.field, json.value) });
            bWrites.push({ method: req.method, path: url.pathname, body: json });
            return send(200, { changed: true, problems: [] });
        }
        if (url.pathname === `${API}/presses/check` && req.method === 'POST') {
            const reply = () => send(200, { problems: rsPresses.check(json).problems || [] });
            return holdCheck ? holdCheck.push(reply) : reply();
        }
        if (url.pathname === `${API}/presses`) {
            if (req.method === 'PUT') {
                const c = rsPresses.check(json);
                if (c.problems) return send(400, { error: c.problems[0], problems: c.problems });
                pressPuts.push(json); presses = json;
            }
            return send(200, presses);
        }
        if (req.method === 'GET' && url.pathname === API) return send(200, { site: 'RobotStreamer', fields: rs.fields(), page, versions, ...(aRef ? { page_ref: aRef } : {}) });
        // A name of 200 letters is answered late: after the answer to what was typed next.
        if (req.method === 'POST' && url.pathname === `${API}/check`) return setTimeout(() => send(200, { problems: rs.check(json.field, json.value) }), json.field === 'name' && String(json.value).length >= 200 ? 900 : 0);
        const paired = url.pathname === `${API}/panels-and-presses`;
        if (req.method === 'PUT' && (url.pathname === API || paired)) {
            puts.push(json);
            const fields = Object.entries(json).filter(([k]) => k !== 'page_ref' && k !== 'presses');
            const reply = () => {
                for (const [k, v] of fields) { const p = rs.check(k, v); if (p.length) return send(400, { error: p[0].words, problems: p }); }
                if (paired) { pressPuts.push(json.presses); presses = json.presses; }
                for (const [k, v] of fields) { versions[k]++; page[k] = v; }
                return send(200, { changed: true, page, presses });
            };
            return holdPut ? holdPut.push(reply) : reply();
        }
        if (req.method === 'POST' && url.pathname === `${API}/take-back`) { versions[json.field]--; page[json.field] = ROWS && json.field === 'panels' ? ROWS : 'Taken back text'; return send(200, { changed: true, page }); }
        return send(404, { error: 'Not found' });
    });
});

const facts = (p) => p.evaluate(`(() => {
    const box = document.getElementById('ov-page-there'); if (!box) return null;
    const r = (s) => { const e = box.querySelector(s); if (!e) return null; const b = e.getBoundingClientRect(); return { top: Math.round(b.top), h: Math.round(b.height), w: Math.round(b.width) }; };
    const frame = box.querySelector('.pt-frame');
    const small = [...box.querySelectorAll('button, input, textarea, select, .ovk-seg-item, .ovcp-field')].filter((e) => e.getClientRects().length && !e.closest('[hidden]') && !e.closest('dialog:not([open])'))
        .filter((e) => { const b = e.getBoundingClientRect(); return b.height < 44 && !(e.type === 'radio') && !(e.type === 'color' && e.nextElementSibling)
            && !(e.classList.contains('ovk-switch') && e.closest('label').getBoundingClientRect().height >= 44); })
        .map((e) => (e.className || e.tagName) + ':' + Math.round(e.getBoundingClientRect().height));
    return { open: box.open, name: box.querySelector('#pt-name').value, desc: box.querySelector('#pt-desc').value,
        count: box.querySelector('.pt-count').textContent, problems: box.querySelector('#pt-desc-problems').textContent,
        save: box.querySelector('.pt-save').disabled, back: box.querySelector('.pt-back').disabled, status: box.querySelector('.pt-status').textContent,
        sandbox: frame.getAttribute('sandbox'), frameW: frame.style.width, srcdoc: frame.srcdoc, small,
        textarea: r('#pt-desc'), countBox: r('.pt-count'), list: r('#pt-desc-problems'), parts: r('.pt-parts'), wrap: r('.pt-frame-wrap'), saveBox: r('.pt-save'),
        pageW: document.documentElement.scrollWidth, bodyOver: (() => { const b = box.querySelector('.ovk-sheet-body'); return b.scrollWidth - b.clientWidth; })() };
})()`);
// The frame is sandboxed (an opaque origin, in a process of its own: the page cannot read it), so its look is read
// through DevTools, attached to the frame itself.
async function frameLook(browser, context) {
    const { targetInfos } = await browser.send('Target.getTargets');
    const t = targetInfos.find((x) => x.type === 'iframe' && x.browserContextId === context.id);
    if (!t) return null;
    const { sessionId } = await browser.send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
    try {
        const out = await browser.send('Runtime.evaluate', { returnByValue: true, expression: `(() => { const c = getComputedStyle(document.body);
            return { bg: c.backgroundColor, color: c.color, size: c.fontSize, align: c.textAlign, scripts: document.scripts.length, origin: String(origin) }; })()` }, sessionId);
        return out.result.value;
    } finally { await browser.send('Target.detachFromTarget', { sessionId }).catch(() => {}); }
}
const shot = async (p, name) => {
    const dir = process.env.OV_PAGE_THERE_SHOTS;
    if (!dir) return;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${name}.png`), Buffer.from((await p.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })).data, 'base64'));
};
const type = async (p, text) => { await p.send('Input.insertText', { text }); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// switch-during-check: steering added to slot A's empty rows, Save pressed, then the press check (or the rows' PUT) held
// while A is closed and slot B opened from the Go live screen (broadcast-workspace.js: ovPageThere.open(selected slot)).
async function switchDuringCheck(browser, base) {
    const context = await browser.newContext();
    const p = await h.openPage(browser, context, { width: 1280, height: 900 });
    const sheet = () => p.evaluate(`(() => { const b = document.getElementById('ov-page-there'); return b && { open: b.open, n: document.querySelectorAll('#ov-page-there').length, name: b.querySelector('#pt-name').value,
        desc: b.querySelector('#pt-desc').value, rows: [...b.querySelectorAll('.pt-rs-btn')].map((x) => x.textContent), status: b.querySelector('.pt-status').textContent }; })()`);
    const status = async () => (await sheet() || {}).status;
    const saveA = async (hold) => {
        reset(); page.panels = []; aRef = 'a-ref'; bWrites = [];
        await gotoReady(p, `${base}/?theme=dark`, { mounted: '#open' });
        await p.evaluate(`document.getElementById('open').click()`);
        await h.eventually(async () => assert.strictEqual((await sheet() || {}).name, 'Rover 6980'), { timeout: 8000, every: 50 });
        await p.evaluate(`document.querySelector('input[name="pt-tab"][value="rows"]').click()`);
        await p.evaluate(`document.querySelector('.pt-steer').click()`);
        await h.eventually(async () => assert.strictEqual(await p.evaluate(`document.querySelector('.pt-save').disabled`), false), { timeout: 4000, every: 50 });
        hold();
        await p.evaluate(`document.querySelector('.pt-save').click()`);
    };
    const STAGE = ['up', 'down', 'left', 'right', 'a', 'b'];
    const aLanded = async () => {
        await h.eventually(async () => assert.ok(puts.length === 1 && pressPuts.length === 1, JSON.stringify([puts.length, pressPuts.length, bWrites.map((w) => `${w.method} ${w.path}`)])), { timeout: 4000, every: 50 });
        assert.strictEqual(puts[0].page_ref, 'a-ref', 'the rows go to A with A\'s page_ref');
        assert.deepStrictEqual(puts[0].presses, pressPuts[0], 'one PUT carries both rows and actions');
        assert.deepStrictEqual(puts[0].panels.map((r) => r.buttons.map((b) => b.command)), [['forward', 'back', 'left', 'right', 'harvest', 'water']]);
        assert.deepStrictEqual(Object.values(pressPuts[0].commands).map((c) => c.stage), STAGE, 'what each press does goes to A');
    };
    const switchToB = async (sameTick) => {
        await p.evaluate(`(() => { document.querySelector('#ov-page-there > .ovk-sheet-head .pt-close').click(); ${sameTick ? `ovPageThere.open(8, '7000');` : ''} })()`);
        if (!sameTick) {
            await h.eventually(async () => assert.strictEqual(await sheet(), null), { timeout: 4000, every: 50 });
            await p.evaluate(`ovPageThere.open(8, '7000')`);
        }
        await h.eventually(async () => assert.strictEqual((await sheet() || {}).name, 'Slot B rover', JSON.stringify(await sheet())), { timeout: 4000, every: 50 });
    };
    const bUntouched = async (why) => {
        assert.deepStrictEqual(bWrites, [], `${why}: nothing is written to slot B`);
        const b = await sheet();
        assert.deepStrictEqual(b && [b.open, b.n, b.name, b.desc, b.status], [true, 1, 'Slot B rover', 'Slot B page.', ''], `${why}: slot B's sheet is still B's, not redrawn`);
        await p.evaluate(`document.querySelector('input[name="pt-tab"][value="rows"]').click()`);
        assert.deepStrictEqual((await sheet()).rows, ['Go'], `${why}: slot B's rows are B's own`);
    };
    try {
        // The press check held; A closed, B opened once A is gone and read; then the check answers.
        await saveA(() => { holdCheck = []; });
        await h.eventually(async () => assert.strictEqual(holdCheck.length, 1), { timeout: 4000, every: 50 });
        await switchToB(false);
        const checks = holdCheck; holdCheck = null;
        for (const reply of checks) reply();
        await aLanded();
        await bUntouched('switch-during-check');
        // The rows' PUT held; A closed and B opened in the same moment (A's close event comes after B is open).
        await saveA(() => { holdPut = []; });
        await h.eventually(async () => assert.strictEqual(puts.length, 1), { timeout: 4000, every: 50 });
        await switchToB(true);
        const held = holdPut; holdPut = null;
        for (const reply of held) reply();
        await aLanded();
        await bUntouched('switch-during-put');
        // Staying on A: the check held and answered, both writes land on A and A shows them saved.
        await saveA(() => { holdCheck = []; });
        await h.eventually(async () => assert.strictEqual(holdCheck.length, 1), { timeout: 4000, every: 50 });
        const stay = holdCheck; holdCheck = null;
        for (const reply of stay) reply();
        await aLanded();
        await h.eventually(async () => assert.strictEqual(await status(), 'Saved. Your buttons are on RobotStreamer.'), { timeout: 4000, every: 50 });
        assert.deepStrictEqual(bWrites, [], 'stay: nothing is written to slot B');
        assert.deepStrictEqual(await p.evaluate('window.__errs'), [], 'no errors on the page');
        console.log('page-there-chrome switch-during-check: A\'s writes stay A\'s, B untouched');
    } finally { aRef = null; holdCheck = null; holdPut = null; await context.dispose(); }
}

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-page-there-'));
    const browser = await h.launch({ tmpDir: tmp, args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
    try {
        for (const width of [390, 1280]) for (const t of ['dark', 'light']) {
            reset();
            const context = await browser.newContext();
            const p = await h.openPage(browser, context, { width, height: width === 390 ? 844 : 900 });
            await gotoReady(p, `${base}/?theme=${t}`, { mounted: '#open' });
            await p.evaluate(`document.getElementById('open').click()`);
            await h.eventually(async () => { const f = await facts(p); assert.ok(f && f.name === 'Rover 6980' && /Nothing wrong/.test(f.problems), JSON.stringify(f || await p.evaluate('window.__errs'))); }, { timeout: 8000, every: 50 });
            await afterPaint(p, ['#ov-page-there']);
            let f = await facts(p);
            const at = `${width}/${t}`;
            assert.ok(f.pageW <= width && f.bodyOver <= 0, `${at}: no sideways scroll (${f.pageW}, ${f.bodyOver})`);
            assert.deepStrictEqual(f.small, [], `${at}: every control is a 44 px target`);
            assert.strictEqual(f.sandbox, '', `${at}: a sandboxed frame, no scripts`);
            assert.strictEqual(f.frameW, width === 390 ? '349px' : '709px', `${at}: drawn at RobotStreamer's width`);
            assert.ok(f.srcdoc.includes("default-src 'none'; img-src https://i.imgur.com http://i.imgur.com"), 'the frame\'s own policy');
            const look = await frameLook(browser, context);
            assert.deepStrictEqual(look && [look.bg, look.color, look.size, look.align, look.scripts, look.origin],
                ['rgb(44, 44, 50)', 'rgba(247, 247, 247, 0.7)', width === 390 ? '12px' : '14px', 'center', 0, 'null'], `${at}: drawn as RobotStreamer draws it, in an opaque origin`);
            assert.ok(f.save && f.back, 'nothing to save or take back yet');
            assert.strictEqual(f.count, `${[...page.description].length} of 7000 characters`);
            await shot(p, `page-${width}-${t}`);

            // Typing: the problems in plain words with where; nothing below the text moves.
            const before = f;
            await p.evaluate(`(() => { const ta = document.getElementById('pt-desc'); ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); })()`);
            await type(p, ' Say "hi" to me@home');
            const quoteAt = `Character ${[...page.description].length + 6}: A quote mark is not allowed there. Leave it out.`;
            await h.eventually(async () => { f = await facts(p); assert.ok(f.problems.includes(quoteAt), f.problems); }, { timeout: 4000, every: 50 });
            assert.ok(f.problems.includes('An @ is not allowed. Leave it out.'));
            assert.ok(f.save, 'Save waits until RobotStreamer would take it');
            for (const k of ['textarea', 'countBox', 'list', 'parts', 'wrap', 'saveBox']) assert.deepStrictEqual(f[k], before[k], `${at}: ${k} did not move while typing`);
            await shot(p, `problems-${width}-${t}`);
            await p.evaluate(`(() => { const ta = document.getElementById('pt-desc'); ta.value = ta.value.replace(' Say "hi" to me@home', ''); ta.setSelectionRange(21, 21); ta.dispatchEvent(new Event('input')); })()`);

            // A ready part: a picture must be on i.imgur.com, said there and then; it goes in at the cursor.
            await p.evaluate(`[...document.querySelectorAll('.pt-parts button')].find((b) => b.textContent === 'One wide picture with a link').click()`);
            await p.evaluate(`document.getElementById('pt-part-0').focus()`);
            await type(p, 'https://example.com/me.png');
            const partFacts = () => p.evaluate(`(() => { const d = document.getElementById('pt-part'); return { open: d.open, hint: d.textContent.includes('must be on imgur'), line: d.querySelector('.pt-problem').textContent,
                ok: [...d.querySelectorAll('button')].find((b) => b.textContent === 'Put it in').disabled, over: document.documentElement.scrollWidth }; })()`);
            await h.eventually(async () => { const pf = await partFacts(); assert.ok(pf.open && pf.hint && /must be on imgur/.test(pf.line) && pf.ok, JSON.stringify(pf)); }, { timeout: 4000, every: 50 });
            if (t === 'dark') await shot(p, `part-${width}`);
            await p.evaluate(`(() => { const i = document.getElementById('pt-part-0'); i.value = ''; i.focus(); })()`);
            await type(p, 'https://i.imgur.com/abc.png');
            await p.evaluate(`document.getElementById('pt-part-1').focus()`);
            await type(p, 'https://openvibe.live/to/alex');
            await h.eventually(async () => { const pf = await partFacts(); assert.ok(!pf.ok && !pf.line, JSON.stringify(pf)); }, { timeout: 4000, every: 50 });
            await p.evaluate(`[...document.querySelectorAll('#pt-part button')].find((b) => b.textContent === 'Put it in').click()`);
            f = await facts(p);
            assert.strictEqual(f.desc, 'Welcome to the rover.<a href=https://openvibe.live/to/alex><img src=https://i.imgur.com/abc.png width=709></a><br><br><a href=https://openvibe.live>OpenVibe.Live</a>', `${at}: at the cursor`);
            await h.eventually(async () => { f = await facts(p); assert.ok(!f.save && /Nothing wrong/.test(f.problems), JSON.stringify(f.problems)); }, { timeout: 4000, every: 50 });

            // Save, then Take back.
            await p.evaluate(`document.querySelector('.pt-save').click()`);
            await h.eventually(async () => { f = await facts(p); assert.ok(/^Saved\./.test(f.status) && !f.back, f.status); }, { timeout: 4000, every: 50 });
            assert.deepStrictEqual(Object.keys(puts.at(-1)), ['description'], 'only what changed is sent');
            assert.ok(/Take back puts your description back/.test(await p.evaluate(`document.querySelector('.pt-back-note').textContent`)));
            await p.evaluate(`document.querySelector('.pt-back').click()`);
            await h.eventually(async () => { f = await facts(p); assert.ok(f.status === 'Taken back.' && f.desc === 'Taken back text', f.status); }, { timeout: 4000, every: 50 });

            // The button rows: a row drawn in its colours; a new colour redraws it; Save sends where each came from.
            await p.evaluate(`document.querySelector('input[name="pt-tab"][value="rows"]').click()`);
            await afterPaint(p, ['.pt-tab-rows']);
            const rowFacts = () => p.evaluate(`(() => { const b = document.querySelector('.pt-rs-btn'); const c = getComputedStyle(b); return { text: b.textContent, bg: c.backgroundColor, label: document.querySelector('.pt-rs-row-label').textContent }; })()`);
            assert.deepStrictEqual(await rowFacts(), { text: 'Fwd', bg: 'rgb(34, 34, 34)', label: 'Drive' });
            f = await facts(p);
            assert.ok(f.pageW <= width && f.bodyOver <= 0, `${at}: rows, no sideways scroll`);
            assert.deepStrictEqual(f.small, [], `${at}: rows, every control is a 44 px target`);
            await p.evaluate(`(() => { const c = document.querySelector('.pt-colour input[type=color]'); c.value = '#2a6dd9'; c.dispatchEvent(new Event('input', { bubbles: true })); })()`);
            assert.strictEqual((await rowFacts()).bg, 'rgb(42, 109, 217)', 'the drawn row follows the colour');
            await p.evaluate(`document.querySelector('.pt-rs').scrollIntoView({ block: 'center' })`);
            await shot(p, `rows-${width}-${t}`);
            await h.eventually(async () => assert.strictEqual(await p.evaluate(`document.querySelector('.pt-save').disabled`), false), { timeout: 4000, every: 50 });
            await p.evaluate(`document.querySelector('.pt-save').click()`);
            await h.eventually(async () => { assert.ok(puts.at(-1).panels); }, { timeout: 4000, every: 50 });
            assert.deepStrictEqual(puts.at(-1).panels, [{ from: 0, label: 'Drive', buttons: [{ from: [0, 0], label: 'Fwd', command: 'f', price: 0, style: { bg: '2a6dd9', text: 'ffffff' } }] }],
                'the screen sends what it shows and where each button came from; the server keeps the sound');

            // What a press does: kept by command; the switch, the wait, a sound from the channel's own; saved without
            // touching RobotStreamer when only that changed.
            await h.eventually(async () => assert.ok(/^Saved\./.test(await p.evaluate(`document.querySelector('.pt-status').textContent`))), { timeout: 4000, every: 50 });
            assert.deepStrictEqual(pressPuts.at(-1).commands, { f: { label: 'Fwd', does: 'say', say: 'Forward we go' } }, 'a rows save keeps what each button does');
            const doesFacts = () => p.evaluate(`(() => { const s = document.querySelector('.pt-does select');
                return { does: s.value, options: s.options.length, extra: [...document.querySelectorAll('.pt-does-extra input')].map((i) => i.value),
                    on: document.querySelector('.pt-presses-on').checked, sounds: [...document.querySelectorAll('#pt-sounds option')].map((o) => o.value) }; })()`);
            assert.deepStrictEqual(await doesFacts(), { does: 'say', options: 6, extra: ['Forward we go'], on: false, sounds: ['airhorn', 'bonk'] }, `${at}: the button says what it does`);
            const putsBefore = puts.length;
            await p.evaluate(`document.querySelector('.pt-presses-on').closest('label').click()`);
            await p.evaluate(`(() => { const s = document.querySelector('.pt-does select'); s.value = 'sound'; s.dispatchEvent(new Event('change')); })()`);
            await p.evaluate(`document.querySelector('.pt-does-extra input').focus()`);
            await type(p, 'bonk');
            await p.evaluate(`(() => { const c = document.getElementById('pt-cooldown'); c.value = '10'; c.dispatchEvent(new Event('input')); })()`);
            f = await facts(p);
            assert.ok(f.pageW <= width && f.bodyOver <= 0, `${at}: What it does, no sideways scroll`);
            assert.deepStrictEqual(f.small, [], `${at}: What it does, every control is a 44 px target`);
            await p.evaluate(`document.querySelector('.pt-does').scrollIntoView({ block: 'center' })`);
            await shot(p, `does-${width}-${t}`);
            await p.evaluate(`document.querySelector('.pt-presses').scrollIntoView({ block: 'start' })`);
            await shot(p, `presses-${width}-${t}`);
            await p.evaluate(`document.querySelector('.pt-save').click()`);
            await h.eventually(async () => assert.strictEqual(await p.evaluate(`document.querySelector('.pt-status').textContent`), 'Saved. A press does this from now on.'), { timeout: 4000, every: 50 });
            assert.deepStrictEqual(pressPuts.at(-1), { on: true, cooldown: 10, commands: { f: { label: 'Fwd', does: 'sound', sound: 'bonk' } } }, `${at}: saved as chosen`);
            assert.strictEqual(puts.length, putsBefore, 'only what a press does changed: nothing is sent to RobotStreamer');
            assert.deepStrictEqual((await doesFacts()).extra, ['bonk'], 'shown again as saved');
            // Add steering buttons: one row of six played on the stage, in the form only; the buttons there stay.
            const putsAt = puts.length, pressAt = pressPuts.length;
            await p.evaluate(`document.querySelector('.pt-steer').click()`);
            const steerFacts = () => p.evaluate(`(() => { const rows = [...document.querySelectorAll('.pt-rows > fieldset.pt-row:not(.pt-presses)')], last = rows.at(-1);
                return { rows: rows.length, first: [...rows[0].querySelectorAll('.pt-rs-btn')].map((b) => b.textContent), labels: [...last.querySelectorAll('.pt-rs-btn')].map((b) => b.textContent),
                    does: [...last.querySelectorAll('.pt-does select')].map((x) => x.value), words: [...last.querySelectorAll('.pt-does-extra input')].map((i) => i.value),
                    wordList: [...document.querySelectorAll('#pt-stage-words option')].map((o) => o.value), status: document.querySelector('.pt-status').textContent }; })()`);
            assert.deepStrictEqual(await steerFacts(), { rows: 2, first: ['Fwd'], labels: ['Forward', 'Back', 'Left', 'Right', 'Harvest', 'Water'], does: Array(6).fill('stage'),
                words: ['up', 'down', 'left', 'right', 'a', 'b'], wordList: ['up', 'down', 'left', 'right', 'a', 'b'], status: 'Steering buttons added. Save to put them on RobotStreamer.' }, `${at}: a steering row`);
            assert.deepStrictEqual([puts.length, pressPuts.length], [putsAt, pressAt], 'Add steering buttons saves nothing by itself');
            f = await facts(p);
            assert.ok(f.pageW <= width && f.bodyOver <= 0, `${at}: steering, no sideways scroll`);
            assert.deepStrictEqual(f.small, [], `${at}: steering, every control is a 44 px target`);
            await p.evaluate(`document.querySelectorAll('.pt-rows > fieldset.pt-row')[2].scrollIntoView({ block: 'start' })`);
            await shot(p, `steer-row-${width}-${t}`);
            await p.evaluate(`document.querySelector('.pt-steer').scrollIntoView({ block: 'end' })`);
            await shot(p, `steer-${width}-${t}`);
            const steerRow = `document.querySelectorAll('.pt-rows > fieldset.pt-row:not(.pt-presses)')[1]`;
            const setIn = (sel, v) => p.evaluate(`(() => { const i = ${sel}; i.value = ${JSON.stringify(v)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
            const status = () => p.evaluate(`document.querySelector('.pt-status').textContent`);
            const saveOn = () => h.eventually(async () => assert.strictEqual(await p.evaluate(`document.querySelector('.pt-save').disabled`), false), { timeout: 4000, every: 50 });
            // A stage button with no word: said, and nothing written there or here.
            const waterWord = `${steerRow}.querySelectorAll('.pt-does-extra input')[5]`;
            await setIn(waterWord, '');
            await saveOn();
            await p.evaluate(`document.querySelector('.pt-save').click()`);
            await h.eventually(async () => assert.ok(/Water.*stage/.test(await status()), await status()), { timeout: 4000, every: 50 });
            assert.deepStrictEqual([puts.length, pressPuts.length], [putsAt, pressAt], `${at}: a blank stage word stops Save before the rows are written`);
            await setIn(waterWord, 'b');
            // held-save: Forward's command renamed before Save; then, while the rows' PUT is held, typed into again.
            const fwdCommand = `${steerRow}.querySelector('.pt-btn-grid').querySelectorAll('input')[1]`;
            await setIn(fwdCommand, 'north');
            await saveOn();
            holdPut = [];
            await p.evaluate(`${fwdCommand}.focus()`);
            await p.evaluate(`document.querySelector('.pt-save').click()`);
            await h.eventually(async () => assert.strictEqual(puts.length, putsAt + 1), { timeout: 4000, every: 50 });
            await type(p, 'east');
            const held = holdPut; holdPut = null;
            for (const reply of held) reply();
            await h.eventually(async () => assert.ok(/^Saved\./.test(await status()), await status()), { timeout: 4000, every: 50 });
            assert.strictEqual(await p.evaluate(`${fwdCommand}.value`), 'north', `${at}: held-save: the form shows what was saved`);
            const KEYS = [['Forward', 'north', 38, 87], ['Back', 'back', 40, 83], ['Left', 'left', 37, 65], ['Right', 'right', 39, 68], ['Harvest', 'harvest', 32], ['Water', 'water', 88]];
            const sentRows = puts.at(-1).panels;
            assert.deepStrictEqual(sentRows[1], { label: 'Steer the game', buttons: KEYS.map(([label, command, keycode, alt]) => ({ label, command, price: 0, keycode, ...(alt ? { alt_keycodes: [alt] } : {}), style: { bg: '', text: '' } })) },
                `${at}: the new buttons go with their keys`);
            assert.deepStrictEqual(rs.prepare('panels', sentRows, { panels: ROWS })[1].buttons.map((b) => [b.keycode, b.alt_keycodes]), KEYS.map((k) => [k[2], k[3] ? [k[3]] : undefined]),
                'the server writes a new button\'s keys');
            assert.deepStrictEqual(pressPuts.at(-1).commands, { f: { label: 'Fwd', does: 'sound', sound: 'bonk' },
                ...Object.fromEntries(KEYS.map(([label, command], i) => [command, { label, does: 'stage', stage: ['up', 'down', 'left', 'right', 'a', 'b'][i] }])) }, `${at}: each played on the stage`);
            // Two questions at once: the first answer comes last, and is about a name that is not there any more.
            const name = (v) => p.evaluate(`(() => { const i = document.querySelector('#pt-name'); i.value = ${JSON.stringify(v)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
            const said = () => p.evaluate(`document.querySelector('#pt-name-problem').textContent`);
            await name('N'.repeat(200)); await new Promise((r) => setTimeout(r, 400));
            await name('Rover'); await new Promise((r) => setTimeout(r, 1300));
            assert.strictEqual(await said(), '', 'a late answer about an older name is not shown');
            await name('N'.repeat(200)); await h.eventually(async () => assert.ok(await said(), 'the name is too long'), { timeout: 4000, every: 50 });
            console.log(`page-there-chrome ${at}: frame ${f.frameW}, no sideways scroll, 44 px targets, nothing moved while typing`);
            await context.dispose();
        }
        await switchDuringCheck(browser, base);
    } finally {
        await browser.close();
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    console.log('page-there-chrome: ok');
})().catch((err) => { console.error(err); process.exit(1); });

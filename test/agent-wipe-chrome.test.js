'use strict';
// Serve the real owner fragment, client, layout and theme tokens. All stream/desk work is inert.
// The fixture advances the real page's poll callback explicitly rather than sleeping 20 seconds.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('agent-wipe-chrome: skipped (no Chrome)');
    process.exit(0);
}
const read = (name) => fs.readFileSync(path.join(__dirname, '../public', name), 'utf8');
const fragment = read('fragments/agent-stream.html');
const assets = {
    '/wipe.js': ['text/javascript', read('js/agent-stream.js')],
    '/style.css': ['text/css', read('css/style.css')],
    '/agent.css': ['text/css', read('css/features/agent-stream.css')],
};
const id = 'ags_01JAB2C3D4E5F6G7H8J9K0MNA1';
const accepted = 'wrq_201020304050';
const newer = 'wrq_201020304051';
const stamp = '2026-12-20T17:53:00.000Z';
const pagePath = '/@ann/agents/' + id;
const streamPath = '/api/streams/agent/' + id;
const note = 'document.getElementById("agent-plays-state").textContent';

const bootstrap = `
const fixedNow = Date.now;
window.testElapsed = 0;
Date.now = () => fixedNow() + window.testElapsed;
const later = window.setTimeout, clear = window.clearTimeout;
let poll = null, wipeTimer = null;
window.setTimeout = (fn, ms, ...args) => {
    if (ms === 20000) { poll = fn; return -1; }
    if (ms === 12000) { wipeTimer = fn; return -2; }
    return later(fn, ms, ...args);
};
window.clearTimeout = (id) => { if (id === -1) poll = null; else if (id === -2) wipeTimer = null; else clear(id); };
window.nextPoll = () => { if (!poll) throw Error('Missing detail poll'); return poll(); };
window.wipeTimedOut = () => { if (!wipeTimer) throw Error('A wipe press with no deadline'); const fn = wipeTimer; wipeTimer = null; fn(); };
window.api = async (route, options) => (await fetch('/api' + route, options)).json();
addEventListener('DOMContentLoaded', () => window.loadAgentStreamPage('ann', ${JSON.stringify(id)}));`;

function frame(theme) {
    return new Promise((resolve) => {
        let correlation = { plays_wipe_request_id: null, plays_wipe_requested_at: null, plays_wiped_at: null };
        let answer = 'accept';
        let wipeOn = false;
        let posts = 0;
        let failNextRead = false;
        let releaseControl;
        const send = (res, code, type, body) => {
            res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' });
            res.end(body);
        };
        const json = (res, code, body) => send(res, code, 'application/json', JSON.stringify(body));
        const tokens = Object.entries(theme.variables).map(([k, v]) => k + ':' + v).join(';');
        const html = '<!doctype html><html data-theme="' + theme.mode + '" data-ov-theme="' + theme.slug + '"><head>'
            + '<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
            + '<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/agent.css">'
            + '<style>:root{' + tokens + '}</style><script>' + bootstrap + '</script><script src="/wipe.js" defer></script>'
            + '</head><body><main>' + fragment + '</main></body></html>';
        const server = http.createServer((req, res) => {
            const route = new URL(req.url, 'http://127.0.0.1').pathname;
            if (route === pagePath) return send(res, 200, 'text/html', html);
            if (assets[route]) return send(res, 200, ...assets[route]);
            if (route === streamPath) {
                if (failNextRead) { failNextRead = false; return send(res, 503, 'text/plain', 'Temporary outage'); }
                return json(res, 200, { can_manage: true, can_moderate: true, stream: {
                    id, title: 'Synthetic chatplays stream', task: { source: 'desk', title: 'Local fixture' },
                    state: 'live', mode: 'chatplays', channel: 'ann', visibility: 'public', page_url: pagePath,
                    curtain: { up: false }, ...correlation,
                } });
            }
            if (route === streamPath + '/plays/worker') return json(res, 200, { worker: { ready: true }, wipe: { available: wipeOn } });
            if (route === streamPath + '/control') {
                req.resume();
                posts++;
                releaseControl = null;
                const success = () => json(res, 200, { control: { control: 'wipe', stream: id }, wipe_request_id: accepted });
                if (answer === 'refuse') return json(res, 409, { code: 'wipe_not_chatplays' });
                if (answer === 'timeout408') return send(res, 408, 'text/html', '<h1>408 Request Time-out</h1>');
                if (answer === 'off') return json(res, 503, { code: 'wipe_unavailable' });
                if (answer === 'unknown') return json(res, 200, { control: { control: 'wipe', stream: id } });
                if (answer === 'hold') { releaseControl = success; return; }
                return success();
            }
            return json(res, 200, { steps: [], lines: [], voices: [], controls: [], chapters: [] });
        }).listen(0, '127.0.0.1', () => resolve({
            server, url: 'http://127.0.0.1:' + server.address().port + pagePath,
            set: (requestId, pending, wiped) => { correlation = { plays_wipe_request_id: requestId, plays_wipe_requested_at: pending, plays_wiped_at: wiped }; },
            reply: (value) => { answer = value; },
            wipe: (on) => { wipeOn = on; },
            holding: () => !!releaseControl, release: () => releaseControl(),
            posts: () => posts, failRead: () => { failNextRead = true; },
        }));
    });
}

const has = (page, phrase) => h.eventually(async () => {
    const actual = await page.evaluate(note);
    assert.ok(actual.includes(phrase), 'Expected ' + phrase + '; saw ' + actual);
});
async function enter(page) {
    const fields = { key: 'Enter', code: 'Enter', nativeVirtualKeyCode: 13, windowsVirtualKeyCode: 13 };
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', ...fields, text: '\r', unmodifiedText: '\r' });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...fields });
}

(async () => {
    let cases = 0;
    const chrome = await h.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
    try {
        for (const width of [390, 1280]) for (const slug of ['paper', 'vibe']) {
            const fixture = await frame(BUILTIN_THEMES.find((theme) => theme.slug === slug));
            const context = await chrome.newContext();
            let page;
            try {
                page = await h.openPage(chrome, context, { width, height: 844 });
                // Off by default: until the server says the desk can confirm a reset, Wipe cannot be pressed.
                await page.goto(fixture.url, { quietMs: 85, maxMs: 8000 });
                await h.eventually(async () => {
                    const off = await page.evaluate(`(() => { const b = document.getElementById('agent-plays-wipe');
                        return { disabled: b.disabled, title: b.title }; })()`);
                    assert.deepEqual(off, { disabled: true, title: 'Wipe is not available yet' });
                });
                await page.evaluate(`document.getElementById('agent-plays-wipe').click()`);
                assert.equal(fixture.posts(), 0, 'Wipe off sends nothing');
                cases++;
                fixture.wipe(true);
                await page.goto(fixture.url, { quietMs: 85, maxMs: 8000 });
                const geometry = await h.eventually(async () => {
                    const g = await page.evaluate(`(() => {
                        const button = document.getElementById('agent-plays-wipe');
                        const rect = button.getBoundingClientRect();
                        button.focus();
                        const style = getComputedStyle(button);
                        const light = (rgb) => rgb.match(/[0-9.]+/g).slice(0, 3).map(Number).reduce((n, v, i) => {
                            const c = v / 255;
                            return n + [0.2126, 0.7152, 0.0722][i] * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
                        }, 0);
                        const ink = light(style.color), fill = light(style.backgroundColor);
                        return { contrast: (Math.max(ink, fill) + 0.05) / (Math.min(ink, fill) + 0.05), width: rect.width, height: rect.height, scroll: document.documentElement.scrollWidth,
                            inner: innerWidth, focused: document.activeElement === button,
                            role: document.getElementById('agent-plays-state').getAttribute('role') };
                    })()`);
                    assert.ok(g.focused);
                    return g;
                });
                await enter(page);
                await has(page, 'Wipe requested. Waiting for the desk');
                assert.equal(geometry.role, 'status');
                assert.ok(geometry.width >= 44 && geometry.height >= 44, JSON.stringify(geometry));
                assert.ok(geometry.scroll <= geometry.inner, JSON.stringify(geometry));
                assert.ok(geometry.contrast >= 4.5, JSON.stringify(geometry));
                fixture.set(accepted, stamp, stamp);
                await page.evaluate('nextPoll()');
                await has(page, 'Waiting for the desk to confirm');
                fixture.failRead();
                await page.evaluate('window.testElapsed = 61000; nextPoll()');
                await has(page, 'Wipe not confirmed yet');
                fixture.set(accepted, null, stamp);
                await page.evaluate('nextPoll()');
                await has(page, 'Wiped: the desk confirmed');
                cases++;

                await enter(page);
                await has(page, 'Wipe requested. Waiting for the desk');
                fixture.set(newer, null, stamp);
                await page.evaluate('nextPoll()');
                await has(page, 'no longer pending');
                assert.ok(!(await page.evaluate(note)).startsWith('Wiped:'));
                cases++;

                fixture.reply('refuse');
                await enter(page);
                await has(page, 'Wipe refused');
                // A 408 is no answer at all: unknown, never a definite refusal.
                fixture.reply('timeout408');
                await enter(page);
                await has(page, 'Could not verify');
                assert.ok(!(await page.evaluate(note)).includes('refused'));
                fixture.reply('accept');
                await enter(page);
                await has(page, 'Wipe requested. Waiting for the desk');
                fixture.reply('unknown');
                await enter(page);
                await has(page, 'Could not verify');
                fixture.reply('off');
                await enter(page);
                await has(page, 'Wipe is not available yet');
                cases++;

                // A press that never gets an answer is reported as unknown at its deadline, and Wipe works again.
                fixture.reply('hold');
                const before = fixture.posts();
                await enter(page);
                await h.eventually(() => assert.equal(fixture.holding(), true));
                await page.evaluate('window.wipeTimedOut()');
                await has(page, 'Could not verify');
                fixture.reply('accept');
                await enter(page);
                await has(page, 'Wipe requested. Waiting for the desk');
                assert.equal(fixture.posts(), before + 2, 'the press after a timeout is sent');
                cases++;

                fixture.reply('hold');
                const expected = fixture.posts() + 1;
                await enter(page);
                await enter(page);
                await h.eventually(() => assert.equal(fixture.holding(), true));
                assert.equal(fixture.posts(), expected, 'no second send while accepting');
                await page.evaluate('window.stopAgentStreamPage()');
                fixture.release();
                await h.eventually(async () => assert.equal(await page.evaluate(note), ''));
                cases++;
                console.log(width + 'px ' + slug + ': verified keyboard, status and sizing ' + geometry.width + '×' + geometry.height);
            } finally {
                if (page) await page.close();
                await context.dispose();
                fixture.server.closeAllConnections?.();
                await new Promise((resolve) => fixture.server.close(resolve));
            }
        }
    } finally { await chrome.close(); }
    assert.equal(cases, 24);
    console.log('agent-wipe-chrome: ' + cases + ' grouped checks passed');
})().catch((error) => { console.error(error); process.exitCode = 1; });

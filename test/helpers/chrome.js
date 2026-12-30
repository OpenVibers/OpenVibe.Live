'use strict';
/**
 * The few things Live's real-Chrome checks do on top of openvibe-shared/browser-harness (the form of OpenVibe.Codes'
 * test/helpers/chrome.js): decide whether a browser runs (OV_SKIP_BROWSER=1 skips on purpose, OV_REQUIRE_BROWSER=1 makes
 * a missing Chrome an error, else no Chrome skips), start one, and act as a person does, with real input events over the
 * DevTools protocol, never a script's element.click().
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const { localChromeArgs } = require('./chrome-ready');

const say = (s) => fs.writeSync(1, s + '\n');

/** Exits now when no browser is to run: 0 for a skip, 1 when a browser is required and there is none. */
function needChrome(name) {
    if (process.env.OV_SKIP_BROWSER === '1') { say(`${name}: skipped (OV_SKIP_BROWSER=1)`); process.exit(0); }
    if (h.findChrome()) return;
    if (process.env.OV_REQUIRE_BROWSER === '1') { fs.writeSync(2, `${name}: a browser is required (OV_REQUIRE_BROWSER=1) and no Chrome was found (set CHROME_BIN)\n`); process.exit(1); }
    say(`${name}: skipped (no Chrome; set CHROME_BIN)`);
    process.exit(0);
}

/**
 * Headless Chrome in a temporary profile. By default every host but this machine fails to resolve; { network: true }
 * lets it reach a running site (a tool pointed at BASE). close() removes the profile.
 */
async function start({ network = false } = {}) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-chrome-'));
    const b = await h.launch({ tmpDir, args: ['--disable-dev-shm-usage', ...(network ? [] : localChromeArgs)] });
    const close = b.close;
    b.close = async () => { await close(); fs.rmSync(tmpDir, { recursive: true, force: true }); };
    return b;
}

/** Runs fn in the page with arg (JSON) and answers its value, as Playwright's page.evaluate(fn, arg) did. */
const run = (p, fn, arg) => p.evaluate(`(${fn})(${arg === undefined ? '' : JSON.stringify(arg)})`);

const q = (sel) => `document.querySelector(${JSON.stringify(sel)})`;
/** The middle of the element, brought into view first (CSS pixels in the viewport); throws while it is not there. */
async function middle(p, sel) {
    const r = await p.evaluate(`(() => { const e = ${q(sel)}; if (!e) return null; e.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        const b = e.getBoundingClientRect(); return b.width && b.height ? { x: b.left + b.width / 2, y: b.top + b.height / 2 } : null; })()`);
    if (!r) throw new Error(`${sel}: not on the page`);
    return r;
}
const mouseAt = (p, x, y, type) => p.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 });
/** The mouse moves to the point (hover). */
const moveTo = (p, x, y) => p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
/** A mouse click at the point: moved there, pressed, released. */
async function clickAt(p, x, y) {
    await moveTo(p, x, y);
    await mouseAt(p, x, y, 'mousePressed');
    await mouseAt(p, x, y, 'mouseReleased');
}
/** The mouse rests over the middle of the element, once it is there. */
async function hover(p, sel, { timeout = 8000 } = {}) {
    const { x, y } = await h.eventually(() => middle(p, sel), { timeout });
    await moveTo(p, x, y);
}
/** A mouse click on the middle of the element, once it is there. */
async function click(p, sel, { timeout = 8000 } = {}) {
    const { x, y } = await h.eventually(() => middle(p, sel), { timeout });
    await clickAt(p, x, y);
}
/** Waits for the expression to be truthy in the page and answers its value. */
async function until(p, expression, { timeout = 15000, why = expression } = {}) {
    return h.eventually(async () => {
        const v = await p.evaluate(expression);
        if (!v) throw new Error(`never became true: ${why}`);
        return v;
    }, { timeout });
}
/** The uncaught exceptions the page threw (console.error and failed loads are p.state.errors too). */
const thrown = (p) => p.state.errors.filter((e) => e.source === 'exception').map((e) => e.text);
/** A PNG of the viewport at file. */
async function screenshot(p, file) {
    const { data } = await p.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
}

module.exports = { needChrome, start, run, middle, moveTo, clickAt, hover, click, until, thrown, screenshot, say };

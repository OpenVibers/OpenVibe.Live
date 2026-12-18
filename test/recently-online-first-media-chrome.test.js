'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('recently-online-first-media-chrome: skipped (no Chrome; set CHROME_BIN)');
    process.exit(0);
}
const app = fs.readFileSync(path.join(__dirname, '..', 'public/js/app-home.js'), 'utf8');
const render = app.slice(app.indexOf('function _sgThumbSrc('), app.indexOf('function _ovNameAttr(')).trim();
const css = fs.readFileSync(path.join(__dirname, '..', 'public/css/features/home.css'), 'utf8');
const html = `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
<style>${css}</style><div id="recent"></div><script>
const formatDuration = String, timeAgo = () => 'yesterday', homeDecorateNames = () => {};
const videoHref = (kind, id) => '/' + kind + '/' + id;
${render}
renderRecentlyOnline('recent', [{ username: 'channel', recent_facts: { streams: [
    { title: 'No encoder', didnt_start: true, vod_id: 'empty' },
    { title: 'Playable partial without a stamp', didnt_start: false, vod_id: 42, recorded_seconds: 12, length_seconds: 90 },
] } }, { username: 'another-channel', recent_facts: { streams: [
    { title: 'More replay parts are not yet verified', didnt_start: false, vod_id: 43, recorded_seconds: null, length_seconds: 90 },
] } }]);
window.linksOpened = [];
document.addEventListener('click', (e) => { const a = e.target.closest('a'); if (a) {
    e.preventDefault(); window.linksOpened.push(a.getAttribute('href'));
} });
</script>`;
const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(html);
});

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-recent-rows-'));
    let browser;
    try {
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        browser = await h.launch({ tmpDir: dir });
        const tab = await h.openPage(browser, await browser.newContext(), { width: 390, height: 700 });
        await tab.goto(`http://127.0.0.1:${server.address().port}/`);
        const rows = await tab.evaluate(`[...document.querySelectorAll('.recent-stream-row')].map(r => ({
            tag: r.tagName, href: r.getAttribute('href'), focusable: r.tabIndex, badge: r.querySelector('.recent-stream-tag').textContent
        }))`);
        assert.deepEqual(rows, [
            { tag: 'DIV', href: null, focusable: -1, badge: "Didn't start" },
            { tag: 'A', href: '/vod/42', focusable: 0, badge: 'Replay · 12 of 90' },
            { tag: 'A', href: '/vod/43', focusable: 0, badge: 'Replay' },
        ]);
        await tab.evaluate("document.querySelector('.streamer-group-name').focus()");
        for (const type of ['rawKeyDown', 'keyUp']) {
            await tab.send('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
        }
        const focused = await tab.evaluate("document.activeElement.getAttribute('href')");
        assert.equal(focused, '/vod/42', 'Tab from channel skips the never-started tile and lands on the replay');
        await tab.evaluate("document.querySelector('.recent-stream-row').querySelector('.recent-stream-title').click()");
        assert.deepEqual(await tab.evaluate('window.linksOpened'), [], 'clicking the never-started tile navigates nowhere');
        await tab.close();
        console.log('recently-online-first-media-chrome: never-started tile skips Tab/click; partial replay remains navigable');
    } finally {
        await browser?.close();
        server.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });

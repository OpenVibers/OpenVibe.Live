'use strict';
// A channel's own icons, chosen with openvibe-shared's icon picker (plan AD.43 C, the owner 12-05: "a modular system
// for icons so people can set icons for stuff"). The points icon and each reward's icon were Font Awesome class names
// typed into a text field or picked from a select of ten; now they are OpenVibe glyph names from the picker, and a
// channel saved before keeps its fa- class, which ov-glyphs.js still draws. In real Chrome:
//   - both forms draw a glyph (an SVG), in the rewards panel and in fresh markup;
//   - the dashboard opens on the glyph an older fa-coins stands for, and a pick in the grid writes the new name;
//   - the reward editor's icon is the picker, not a select;
//   - the server takes a glyph name or an older fa- class and nothing else.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const { pointsIconOf } = require('../server/monetization/points-icon');
assert.strictEqual(pointsIconOf('gem'), 'gem', 'a glyph name');
assert.strictEqual(pointsIconOf('fa-coins'), 'fa-coins', 'an older Font Awesome class');
assert.strictEqual(pointsIconOf('"><img src=x>'), null, 'markup');
assert.strictEqual(pointsIconOf('no-such-glyph'), null, 'an unknown name');
assert.strictEqual(pointsIconOf(''), null, 'nothing');

const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('channel-icons-chrome: server checks passed; browser part skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..');
const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>:root{color-scheme:dark;--bg-card:#151923;--border:#343947;--text-primary:#f0f2f6;--accent:#68a6ff}body{margin:0;padding:20px;background:#10141d;color:#f0f2f6;font:15px system-ui}</style>
<div id="panel"><span><i class="fa-solid fa-coins rewards-cp-icon"></i> <span class="rewards-cp-label">Channel Points</span> Rewards</span></div>
<div id="dash-card-points-config"><input id="dash-cp-name"><label><span>Icon</span><input type="text" id="dash-cp-icon" class="form-input" data-ov-icon-picker value="coin" aria-label="Channel points icon"></label></div>
<div id="fresh"></div><div id="modal"></div>
<script>
window.esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
window.currentUser = { id: 7 };
window.api = async () => ({ config: { name: 'Gems', icon: 'fa-coins' } });
window.toast = () => {};
</script>
<script src="/ov-glyphs.js"></script><script src="/ov-icon-picker.js"></script><script src="/opencoins.js"></script>`;
const server = http.createServer((req, res) => {
    const files = { '/ov-glyphs.js': path.join(shared, 'ov-glyphs.js'), '/ov-icon-picker.js': path.join(shared, 'ov-icon-picker.js'), '/opencoins.js': path.join(root, 'public/js/opencoins.js') };
    const f = files[req.url];
    if (f) { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(fs.readFileSync(f)); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(html);
});
const settle = () => new Promise((ok) => setTimeout(ok, 120));

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-channel-icons-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        const context = await browser.newContext();
        for (const width of [390, 1280]) {
            const p = await h.openPage(browser, context, { width, height: 900 });
            const errors = [];
            p.on && p.on('pageerror', (e) => errors.push(String(e && e.message || e)));
            await p.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 5000 });
            await settle();

            // A glyph name repaints the rewards panel's icon, and it is drawn.
            await p.evaluate("_applyChannelPointsBranding({ name: 'Gems', icon: 'gem' })");
            await settle();
            assert.strictEqual(await p.evaluate("document.querySelector('.rewards-cp-icon').getAttribute('data-ov-icon')"), 'gem', `${width}: the panel names the glyph`);
            assert.ok(await p.evaluate("!!document.querySelector('.rewards-cp-icon svg')"), `${width}: the glyph is drawn`);
            assert.strictEqual(await p.evaluate("document.querySelector('.rewards-cp-label').textContent"), 'Gems');

            // Back to an older channel's fa-coins: still drawn.
            await p.evaluate("_applyChannelPointsBranding({ name: 'Coins', icon: 'fa-coins' })");
            await settle();
            assert.strictEqual(await p.evaluate("document.querySelector('.rewards-cp-icon').hasAttribute('data-ov-icon')"), false, `${width}: the fa- class leads again`);
            assert.ok(await p.evaluate("!!document.querySelector('.rewards-cp-icon svg')"), `${width}: fa-coins is drawn as a glyph`);

            // Fresh markup for a reward, both forms, and an escaped style.
            await p.evaluate("document.getElementById('fresh').innerHTML = channelIconHtml('trophy', 'star') + channelIconHtml('fa-fire', 'star') + channelIconHtml('', 'star', { style: 'color:#ff0' })");
            await settle();
            assert.strictEqual(await p.evaluate("document.querySelectorAll('#fresh i svg').length"), 3, `${width}: every reward icon is drawn`);

            // The dashboard: an older fa-coins opens on its glyph; a pick in the grid writes the new name.
            await p.evaluate('loadDashPointsConfig()');
            await settle();
            assert.strictEqual(await p.evaluate("document.getElementById('dash-cp-icon').value"), 'coin', `${width}: fa-coins opens as coin`);
            assert.ok(await p.evaluate("!!document.querySelector('#dash-card-points-config .ovip-btn svg')"), `${width}: the field is the picker, showing its glyph`);
            await p.evaluate("document.querySelector('#dash-card-points-config .ovip-btn').click()");
            await settle();
            await p.evaluate("(() => { const s = document.querySelector('.ovip input'); s.value = 'gem'; s.dispatchEvent(new Event('input')); })()");
            await p.evaluate("document.querySelector('.ovip-grid button[aria-label=\"gem\"]').click()");
            await settle();
            assert.strictEqual(await p.evaluate("document.getElementById('dash-cp-icon').value"), 'gem', `${width}: the pick is saved in the field`);
            // A second visit repaints the button from the saved value (enhance paints once).
            await p.evaluate("window.api = async () => ({ config: { name: 'Stars', icon: 'star' } })");
            await p.evaluate('loadDashPointsConfig()');
            await settle();
            assert.strictEqual(await p.evaluate("document.querySelectorAll('#dash-card-points-config .ovip-btn').length"), 1, `${width}: one picker button`);
            assert.strictEqual(await p.evaluate("document.querySelector('#dash-card-points-config .ovip-name').textContent"), 'star', `${width}: it shows the saved icon`);

            // The reward editor: the picker, not a select.
            await p.evaluate("document.getElementById('modal').innerHTML = addRewardModal(); OVIconPicker.enhance(document.getElementById('modal'))");
            assert.strictEqual(await p.evaluate("document.querySelector('#modal select#modal-reward-icon')"), null, `${width}: no select`);
            assert.ok(await p.evaluate("!!document.querySelector('#modal .ovip-btn')"), `${width}: the reward icon is the picker`);
            assert.strictEqual(await p.evaluate("document.getElementById('modal-reward-icon').value"), 'star');

            assert.deepStrictEqual(errors, [], `${width}: no page errors`);
            await p.close();
        }
        console.log('channel-icons-chrome: glyph names and older fa- classes draw, the dashboard and reward editor pick, the server checks');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });

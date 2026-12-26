'use strict';
// scripts/auto-title-owner-capture.js (plan 171): the owner check of the Auto title sheet on real data, saving nothing.
// A local server plays the Live API behind the real broadcast-workspace.js, in real Chrome at 390 and 1280:
//   - the owner's account with v2 passes; the token never reaches the report or the output; pictures are written;
//   - no write reaches the server, even one the page tries on load, when the sheet opens (that one fails the check) or
//     as the tab closes (a pagehide beacon);
//   - suggested titles (an AI call) are not asked for unless --with-suggestions; asked for, a failed read fails the check;
//   - a QA account ends "not-owner" (neither pass nor fail); a legacy sheet fails.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFile } = require('child_process');
const h = require('openvibe-shared/browser-harness');
const cap = require('../scripts/auto-title-owner-capture');

// The pure parts first (no Chrome needed).
assert.throws(() => cap.parseArgs([]), /--owner-id/);
assert.throws(() => cap.parseArgs(['--owner-id', '1', '--base', 'https://openvibe.live/x']), /origin/);
assert.deepStrictEqual(cap.parseArgs(['--owner-id', '4', '--slot', '7', '--with-suggestions']), { base: 'https://openvibe.live', ownerId: 4, slot: 7, out: null, withSuggestions: true });
assert.strictEqual(cap.where('https://openvibe.live/api/x?token=1', 'https://openvibe.live'), '/api/x');
assert.strictEqual(cap.verdict({ ownerId: 1, account: { id: 2 }, widths: [] }).verdict, 'not-owner');
assert.strictEqual(cap.verdict({ ownerId: 1, account: { id: 1 }, widths: [{ width: 390, slotOwner: 2 }] }).verdict, 'not-owner', 'a slot someone else owns cannot pass');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('auto-title-owner-capture: skipped (no Chrome)'); process.exit(0); }
const root = path.join(__dirname, '..');
const TOKENS = { 'owner-secret-token-1': 1, 'qa-secret-token-99': 99 };
const srv = { v2: true, settingsStatus: 200, suggestStatus: 200, writeOnLoad: true, writeOnSheet: false, hits: [] };

const page = () => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/shared/kit.css"><link rel="stylesheet" href="/css/features/broadcast.css">
<style>:root{--bg-primary:#0a0f1c;--bg-card:#131c2e;--bg-input:#0d1424;--text-primary:#e6edf7;--text-secondary:#96a7c2;--text-muted:#8192ac;--accent:#3b82f6;--accent-strong:#2563eb;--on-accent:#fff;--border:#23314b}
*{box-sizing:border-box}body{margin:0;padding:12px;background:var(--bg-primary);color:var(--text-primary);font:15px/1.5 system-ui}</style></head>
<body><div id="bc-stream-manager"><h1>Go Live</h1><p id="bc-page-subtitle"></p><nav class="bc-ws-sidebar gl-slots"><div class="bc-ws-list" id="bc-ws-list"></div></nav>
<div class="bc-workspace"><div class="bc-ws-main"><div class="bc-ws-empty" id="bc-ws-empty"></div><div class="bc-ws-panel" id="bc-ws-panel" style="display:none"></div></div></div></div>
<script>
let currentUser = null;   // as in public/js/app.js: a script-level binding, never window.currentUser
window.esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
window.channelPath = (u, s) => '/@' + u + (s ? '/' + s : '');
window.toast = () => {};
window.broadcastState = { streams: new Map(), settings: {}, stats: {} };
window._bcMyLive = [];
window.api = async (p, opts = {}) => {
  const method = String(opts.method || 'GET').toUpperCase();
  const res = await fetch('/api' + p, { method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + localStorage.getItem('token'), ...(opts.headers || {}) }, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw { status: res.status, message: data.error || 'Request failed' };
  return opts.withMeta ? { data, headers: res.headers, status: res.status } : data;
};
</script>
<script src="/js/broadcast-workspace.js"></script>
<script>
window._glPreviewWatch = () => {}; window._wsEnsureSaveBar = () => {}; window._wsPipLoad = async () => {};
window._wsLoadRestreamDests = async () => {}; window._wsLoadHistory = async () => {}; window._glBotPicks = async () => {};
window._glBotSumText = () => 'Same as your channel'; window._glSourceHTML = window._glSourceHTML || (() => ''); window._wsStartLiveStatsTimer = () => {}; window._wsRenderSidebar = () => {};
${srv.writeOnLoad ? "fetch('/api/analytics/pageview', { method: 'POST', body: '{}' }).catch(() => {});" : ''}
// As Shared's release-watch does on every Live page: a beacon when the tab goes (closing it included).
addEventListener('pagehide', () => navigator.sendBeacon('/release-metrics', JSON.stringify({ session: 'tab', ended: true })));
${srv.writeOnSheet ? "document.addEventListener('click', (e) => { if (e.target.closest('#gl-auto-how')) api('/streams/managed/7/auto-title', { method: 'PUT', body: { enabled: true } }).catch(() => {}); }, true);" : ''}
api('/auth/me').then((d) => { currentUser = d.user; return initBroadcastWorkspace(); });
</script></body></html>`;

const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const who = TOKENS[String(req.headers.authorization || '').replace(/^Bearer /, '')] || null;
    srv.hits.push({ method: req.method, path: u.pathname });
    const json = (body, headers = {}, status = 200) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
    const file = (type, rel) => { res.writeHead(200, { 'content-type': type }); res.end(fs.readFileSync(path.join(root, rel))); };
    if (u.pathname === '/shared/kit.css') return file('text/css', 'node_modules/openvibe-shared/kit.css');
    if (u.pathname === '/css/features/broadcast.css') return file('text/css', 'public/css/features/broadcast.css');
    if (u.pathname === '/js/broadcast-workspace.js') return file('application/javascript', 'public/js/broadcast-workspace.js');
    if (u.pathname === '/broadcast') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(page()); }
    if (!u.pathname.startsWith('/api/')) return json({}, {}, 404);
    if (req.method !== 'GET') return json({ error: 'a write reached the server' }, {}, 500);
    if (!who) return json({ error: 'sign in' }, {}, 401);
    const ms = { id: 7, user_id: who, username: 'alex', display_name: 'Alex', title: 'Sunday robot repair', description: '', category: 'Tech', is_nsfw: 0,
        content_labels: { labels: [], suggested: [] }, protocol: 'rtmp', streaming_method: 'rtmp', slug: 'main', stream_key: 'k'.repeat(32), browser_mode: 'camera' };
    if (u.pathname === '/api/auth/me') return json({ user: { id: who, username: 'alex', display_name: 'Alex' } });
    if (u.pathname === '/api/streams/managed') return json({ managed_streams: [ms] });
    if (u.pathname === '/api/streams/managed/7/profile') return json({ managed_stream: ms, broadcast_settings: {}, stream_key: ms.stream_key });
    if (u.pathname === '/api/streams/managed/7/auto-title') {
        if (srv.settingsStatus !== 200) return json({ error: 'Stream title settings are unavailable right now' }, {}, srv.settingsStatus);
        return srv.v2
            ? json({ enabled: false, mode: 'auto', seed_title: '', keyword: '', instructions: '', next_check_at: null, last_signal: null, history: [] }, { 'X-OpenVibe-Auto-Title': '2' })
            : json({ enabled: false, instructions: '', every_minutes: 10, history: [] });
    }
    if (u.pathname === '/api/streams/managed/7/title-suggestions') {
        if (srv.suggestStatus !== 200) return json({ error: 'Stream title settings are unavailable right now' }, {}, srv.suggestStatus);
        return json({ suggestions: Array.from({ length: 8 }, (_, i) => ({ title: `Robot repair part ${i + 1}`, why: 'Drawn from titles you used on this stream slot.', source: 'history' })) });
    }
    return json({});
});

const run = (args, token) => new Promise((ok) => execFile(process.execPath, [path.join(root, 'scripts/auto-title-owner-capture.js'), ...args],
    { env: { ...process.env, OV_CAPTURE_TOKEN: token }, timeout: 120000 }, (err, stdout, stderr) => ok({ code: err ? err.code : 0, out: stdout + stderr })));
const writesReached = () => srv.hits.filter((x) => x.method !== 'GET' && x.method !== 'HEAD');

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-owner-capture-test-'));
    try {
        // 1. The owner, v2 on: a pass, from the command line, with no AI call and nothing written.
        const out1 = path.join(tmp, 'owner');
        const r1 = await run(['--owner-id', '1', '--base', base, '--out', out1], 'owner-secret-token-1');
        const rep1 = JSON.parse(fs.readFileSync(path.join(out1, 'report.json'), 'utf8'));
        assert.strictEqual(rep1.verdict, 'pass', `the owner's v2 sheet passes (${r1.out}; ${JSON.stringify(rep1.reasons)})`);
        assert.strictEqual(r1.code, 0);
        assert.deepStrictEqual(rep1.widths.map((w) => w.width), [390, 1280]);
        for (const w of rep1.widths) {
            assert.ok(w.v2 && w.serverMarked && w.opened, `${w.width}: the v2 sheet, marked by the server, opened`);
            assert.deepStrictEqual(w.blockedOnLoad, ['POST /api/analytics/pageview'], `${w.width}: the page's own write was stopped and listed`);
            assert.deepStrictEqual(w.blockedOnLeave, ['POST /release-metrics'], `${w.width}: the beacon sent as the tab goes was stopped and listed`);
            assert.ok(fs.statSync(w.screenshot).size > 1000, `${w.width}: a picture was written`);
            assert.strictEqual(w.suggestions, null);
        }
        assert.deepStrictEqual(writesReached(), [], 'no write reached the server');
        assert.ok(!srv.hits.some((x) => x.path.endsWith('/title-suggestions')), 'suggested titles (an AI call) were not asked for');
        assert.ok(!r1.out.includes('owner-secret-token-1') && !fs.readFileSync(path.join(out1, 'report.json'), 'utf8').includes('owner-secret-token-1'), 'the token is never printed or written');

        // 2. With --with-suggestions the owner's suggestions are measured.
        srv.hits = [];
        const rep2 = await cap.capture({ base, ownerId: 1, slot: 7, out: path.join(tmp, 'sugg'), withSuggestions: true }, 'owner-secret-token-1');
        assert.strictEqual(rep2.verdict, 'pass', JSON.stringify(rep2.reasons));
        assert.deepStrictEqual(rep2.widths.map((w) => w.suggestions), [8, 8]);
        assert.deepStrictEqual(rep2.widths.map((w) => w.suggestionsStatus), [200, 200]);
        assert.ok(srv.hits.some((x) => x.path.endsWith('/title-suggestions')));
        assert.deepStrictEqual(writesReached(), []);

        // 2b. Suggestions asked for but their read failed: an empty list is not "no suggestions", it fails and says why.
        srv.suggestStatus = 503;
        const rep2b = await cap.capture({ base, ownerId: 1, slot: 7, out: path.join(tmp, 'sugg-down'), withSuggestions: true }, 'owner-secret-token-1');
        srv.suggestStatus = 200;
        assert.strictEqual(rep2b.verdict, 'fail', JSON.stringify(rep2b.reasons));
        assert.deepStrictEqual(rep2b.widths.map((w) => w.suggestionsStatus), [503, 503]);
        assert.ok(rep2b.reasons.some((x) => x.includes('suggested titles read failed (503)')), JSON.stringify(rep2b.reasons));
        assert.deepStrictEqual(rep1.widths.map((w) => w.suggestionsStatus), [null, null], 'not asked for: no status');

        // 3. A QA account cannot pass the owner check, nor fail it.
        const r3 = await run(['--owner-id', '1', '--base', base, '--out', path.join(tmp, 'qa')], 'qa-secret-token-99');
        assert.strictEqual(r3.code, 2, r3.out);
        assert.match(r3.out, /^not-owner:/);

        // 4. The legacy controls fail it.
        srv.v2 = false;
        const rep4 = await cap.capture({ base, ownerId: 1, slot: null, out: path.join(tmp, 'legacy'), withSuggestions: false }, 'owner-secret-token-1');
        assert.strictEqual(rep4.verdict, 'fail');
        assert.ok(rep4.reasons.every((x) => /legacy Auto title controls/.test(x) || /missing controls/.test(x) === false), JSON.stringify(rep4.reasons));
        assert.ok(rep4.reasons.some((x) => /legacy Auto title controls/.test(x)));

        // 4b. A settings read that answers 503 is named as such, not as an account outside the v2 pilot.
        srv.v2 = true; srv.settingsStatus = 503;
        const rep4b = await cap.capture({ base, ownerId: 1, slot: null, out: path.join(tmp, 'down'), withSuggestions: false }, 'owner-secret-token-1');
        srv.settingsStatus = 200;
        assert.strictEqual(rep4b.verdict, 'fail');
        assert.deepStrictEqual(rep4b.widths.map((w) => w.settingsStatus), [503, 503]);
        assert.ok(rep4b.reasons.some((x) => x.includes('settings read failed (503)')), JSON.stringify(rep4b.reasons));
        assert.ok(!rep4b.reasons.some((x) => /legacy Auto title controls are mounted/.test(x)), JSON.stringify(rep4b.reasons));
        assert.deepStrictEqual(rep1.widths.map((w) => w.settingsStatus), [200, 200]);

        // 5. A sheet that tries to save when it opens fails, and the write never leaves the browser.
        srv.v2 = true; srv.writeOnSheet = true; srv.hits = [];
        const rep5 = await cap.capture({ base, ownerId: 1, slot: null, out: path.join(tmp, 'write'), withSuggestions: false }, 'owner-secret-token-1');
        assert.strictEqual(rep5.verdict, 'fail');
        assert.ok(rep5.reasons.some((x) => x.includes('the sheet tried to write: PUT /api/streams/managed/7/auto-title')), JSON.stringify(rep5.reasons));
        assert.deepStrictEqual(writesReached(), [], 'the blocked write never reached the server');
    } finally {
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    console.log('auto-title-owner-capture: ok');
})().catch((e) => { console.error(e); process.exit(1); });

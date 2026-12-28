'use strict';
// public/js/restream-issue.js in real Chrome (the owner, 12-18: restream and link errors "better and cleaner and smooth
// and seamless"): every catalog issue draws as one title, one line and one button, inside the screen at 390 (touch) and
// 1280 in dark and light; the button does the real thing (relink → _wsConnectPlatform, edit → _wsEditRestreamDest,
// retry → _wsRetryRestreamDest, open → the platform's page in a new tab, then coming back re-checks at once); and the
// go-live badge line (broadcast.js restreamDetailLine) draws a failed restream's issue instead of raw text, and counts an
// automatic retry down on the server's clock (_restreamClockSkewMs), not this browser's.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const harness = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !harness.findChrome()) { console.log('restream-issue-chrome: skipped (no Chrome)'); process.exit(0); }
const issues = require('../server/streaming/restream-issues');

const ROOT = path.join(__dirname, '..');
const list = issues.CODES.map((c, i) => ({ id: i + 1, issue: issues.issue(c, ['youtube', 'twitch', 'kick', 'custom'][i % 4]) }));
// restreamDetailLine from broadcast.js, lifted out as written, with what it reads from the page.
const src = fs.readFileSync(path.join(ROOT, 'public', 'js', 'broadcast.js'), 'utf8');
const start = src.indexOf('function restreamDetailLine(st)');
const end = src.indexOf('\n}\n', start) + 3;
assert.ok(start > 0 && end > start, 'restreamDetailLine is in broadcast.js');
const detailFn = src.slice(start, end);
// The page's own declaration of the clock it reads, lifted too: the fixture supplies what restreamDetailLine depends on.
const skewDecl = src.match(/^let _restreamClockSkewMs = 0;$/m);
assert.ok(skewDecl, 'broadcast.js declares _restreamClockSkewMs');
// The server's clock runs an hour ahead of this browser's; its retry is 30 s away on the server's clock.
const SKEW_MS = 3600000;
const autoRetry = issues.forStatus(issues.issue('ingest_unreachable', 'custom'), { status: 'error', restartScheduled: true });

const page = (theme) => `<!doctype html><html lang="en" data-theme="${theme}" data-theme-mode="${theme}" class="${theme === 'light' ? 'theme-light' : ''}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/css/features/broadcast.css"><title>Issues</title>${theme === 'light' ? '<style>:root{--bg-primary:#f6f7fb;--bg-card:#fff;--text-primary:#14161c;--text-secondary:#4a5060;--text-muted:#5f6675;color-scheme:light}body{background:#f6f7fb!important;color:#14161c}</style>' : ''}</head><body style="padding:16px">
<div id="out" style="max-width:640px"></div><div id="badge"></div><div id="retry"></div>
<script>
window.calls = [];
window._wsConnectPlatform = (p) => calls.push('relink:' + p);
window._wsEditRestreamDest = (id) => calls.push('edit:' + id);
window._wsRetryRestreamDest = (id) => calls.push('retry:' + id);
window._wsLoadOAuthStatus = () => calls.push('recheck-oauth');
window.pollRestreamStatus = () => calls.push('recheck-status');
const esc = (s) => String(s);
function fmtUptime() { return '1m'; }
${skewDecl[0]}
</script>
<script src="/js/restream-issue.js"></script>
<script>${detailFn}</script>
<script>
document.getElementById('out').innerHTML = ${JSON.stringify(list)}.map((x) => ovRestreamIssue.html(x.issue, { destId: x.id })).join('');
_restreamClockSkewMs = ${SKEW_MS};
document.getElementById('retry').innerHTML = restreamDetailLine({ status: 'error', destId: 8, issue: ${JSON.stringify(autoRetry)}, nextRestartAt: Date.now() + ${SKEW_MS} + 30000, restartAttempts: 1 });
document.getElementById('badge').innerHTML = restreamDetailLine({ status: 'failed', destId: 7, lastError: 'raw ffmpeg text with live_abc123', issue: ${JSON.stringify(issues.fromFfmpeg('Error opening output rtmps://live.twitch.tv/app/live_abc123: Input/output error', 'twitch'))} });
</script></body></html>`;

const server = http.createServer((req, res) => {
    const u = req.url.split('?')[0];
    if (u.startsWith('/page-')) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(page(u.slice(6))); }
    const f = path.join(ROOT, 'public', u);
    if (f.startsWith(path.join(ROOT, 'public')) && fs.existsSync(f) && fs.statSync(f).isFile()) {
        res.writeHead(200, { 'content-type': f.endsWith('.css') ? 'text/css' : 'text/javascript' }); return res.end(fs.readFileSync(f));
    }
    res.writeHead(404); res.end();
});

const sink = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
sink.on('connect', (_req, socket) => socket.destroy());
const listen = (s) => new Promise(resolve => s.listen(0, '127.0.0.1', resolve));
(async () => {
    await Promise.all([listen(server), listen(sink)]);
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await harness.launch({ args: ['--proxy-server=http://127.0.0.1:' + sink.address().port] });
    try {
        for (const [w, theme, touch] of [[390, 'dark', true], [390, 'light', true], [1280, 'dark', false], [1280, 'light', false]]) {
            const ctx = await browser.newContext();
            const p = await harness.openPage(browser, ctx, { width: w, height: 900 });
            if (touch) await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
            await p.goto(`${base}/page-${theme}`, { maxMs: 8000 });
            const m = JSON.parse(await p.evaluate(`JSON.stringify((() => {
                const cards = [...document.querySelectorAll('#out .ovri')];
                const acts = [...document.querySelectorAll('#out .ovri-act')].map((a) => a.getBoundingClientRect());
                const ink = (el) => getComputedStyle(el).color;
                return { cards: cards.length, sw: document.documentElement.scrollWidth, minAct: Math.min(...acts.map((r) => r.height)),
                    out: cards.filter((c) => c.getBoundingClientRect().right > innerWidth + 0.5).length,
                    titleInk: ink(document.querySelector('.ovri-t')), bg: getComputedStyle(document.body).backgroundColor,
                    badge: document.querySelector('#badge').innerText, badgeCode: (document.querySelector('#badge .ovri') || {}).dataset?.code,
                    retry: (document.querySelector('#retry .ovri-auto') || {}).textContent || '' };
            })())`));
            assert.strictEqual(m.cards, issues.CODES.length, `${w}/${theme}: every issue drawn`);
            assert.ok(m.sw <= w, `${w}/${theme}: no sideways scroll (${m.sw} > ${w})`);
            assert.strictEqual(m.out, 0, `${w}/${theme}: every card inside the screen`);
            const coarse = await p.evaluate("matchMedia('(pointer: coarse)').matches");
            assert.ok(m.minAct >= (coarse ? 44 : 36) - 0.5, `${w}/${theme}: buttons ${m.minAct}px (44 on a touch screen; coarse=${coarse})`);
            assert.strictEqual(m.badgeCode, 'key_rejected', `${w}/${theme}: the go-live line draws the issue`);
            assert.ok(/Trying again in (29|30)s/.test(m.retry), `${w}/${theme}: the retry counts down on the server's clock (${m.retry})`);
            assert.ok(/didn't accept the stream key/.test(m.badge) && !/live_abc123|ffmpeg/i.test(m.badge), `${w}/${theme}: plain words, no raw text or key (${m.badge})`);
            if (w === 390 && theme === 'dark') {
                // The buttons do the real thing.
                await p.evaluate(`document.querySelector('.ovri[data-code="token_revoked"] .ovri-act').click()`);
                await p.evaluate(`document.querySelector('.ovri[data-code="host_unknown"] .ovri-act').click()`);
                await p.evaluate(`document.querySelector('.ovri[data-code="paused"] .ovri-act').click()`);
                const calls = JSON.parse(await p.evaluate('JSON.stringify(calls)'));
                const tokenPlatform = list.find((x) => x.issue.code === 'token_revoked').issue.platform;
                const hostId = list.find((x) => x.issue.code === 'host_unknown').id, pausedId = list.find((x) => x.issue.code === 'paused').id;
                assert.deepStrictEqual(calls, [tokenPlatform === 'custom' ? `edit:${list.find((x) => x.issue.code === 'token_revoked').id}` : `relink:${tokenPlatform}`, `edit:${hostId}`, `retry:${pausedId}`]);
                const open = JSON.parse(await p.evaluate(`JSON.stringify((() => { const a = document.querySelector('.ovri[data-code="youtube_live_not_enabled"] a.ovri-act'); return { href: a.href, target: a.target, rel: a.rel }; })())`));
                assert.deepStrictEqual(open, { href: 'https://www.youtube.com/features', target: '_blank', rel: 'noopener noreferrer' }, 'Turn on live streaming opens YouTube in a new tab');
                // Following an "open" button and coming back re-checks at once.
                await p.evaluate(`(() => { const a = document.querySelector('.ovri[data-code="youtube_live_not_enabled"] a.ovri-act'); a.addEventListener('click', (e) => e.preventDefault(), { once: true }); a.click(); calls.length = 0;
                    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' }); document.dispatchEvent(new Event('visibilitychange')); })()`);
                assert.deepStrictEqual(JSON.parse(await p.evaluate('JSON.stringify(calls)')), ['recheck-oauth', 'recheck-status'], 'back from YouTube: link and restream status re-checked');
            }
            await p.close();
            await ctx.dispose();
        }
        console.log(`restream-issue-chrome: ${issues.CODES.length} issues drawn at 390/1280 dark/light inside the screen, buttons act, back from the platform re-checks, the go-live line shows plain words and counts down on the server's clock`);
    } finally {
        await browser.close().catch(() => {});
        server.close();
        sink.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });

'use strict';
// Who came from where, after a stream (public/js/audience-recap.js): the card in real Chrome, with the real style.css,
// the card's CSS and a dark and a light theme's tokens, in the boxes Go live's end screen and the dashboard's Where from
// tab have. At 390 and 1280 px: no sideways scroll, the link to OpenRestream's page 44 px tall, every place and its
// numbers shown, a place without numbers said by its name, readable text on the theme. One place alone, or an
// answer of null (switched off): the box stays hidden. An older answer that comes back last is not shown.
//   node test/audience-recap-chrome.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
let h;
try { h = require('openvibe-shared/browser-harness'); } catch { h = null; }
if (process.env.OV_SKIP_BROWSER === '1' || !h || !h.findChrome()) { console.log('audience-recap-chrome: skipped'); process.exit(0); }
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, 'public', p), 'utf8');
const box = (frag, id) => {
    const m = new RegExp(`<div class="ar-section" id="${id}" hidden></div>`).exec(read(`fragments/${frag}.html`));
    assert.ok(m, `${frag}.html has the card's box #${id}`);
    return m[0];
};
const boxes = box('broadcast', 'bc-stream-audience') + box('dashboard', 'dash-wf-recap');
const features = JSON.parse(read('features.json'));
const feats = features.features || features;
for (const f of ['broadcast', 'dashboard']) assert.ok((feats[f].deps || []).includes('audienceRecap'), `${f} loads the card`);

const recap = (title, places) => ({ recap: {
    stream_id: 7, title, minutes: 90, top: 'Kick brought the most people: 16 watching on average.',
    days_url: 'https://openre.stream/streams/std_DDDDDDDDDDDDDDDDDDDDDDDDDD/audience', places,
} });
const PLACES = [
    { place: 'kick', name: 'Kick', average: 16, share: 100, text: '16 watching on average, 20 at most, about 1,440 minutes watched. 35 chat lines from 9 people, 4 of them wrote here in the 30 days before, 2 paid messages.', missing: [] },
    { place: 'openvibe', name: 'OpenVibe', average: 8, share: 50, text: '8 watching on average, 14 at most, about 720 minutes watched.', missing: [] },
    { place: 'twitch', name: 'Twitch', average: 5, share: 31, text: '5 watching on average, 6 at most, about 450 minutes watched.', missing: ['chat'] },
    { place: 'youtube', name: 'YouTube', average: null, share: null, text: '', missing: ['viewers', 'chat'] },
];
const LONG = 'A very long stream title that goes on and on without stopping to see that it wraps instead of scrolling sideways';
const answers = {
    '/api/analytics/audience-recap?stream=7': recap(LONG, PLACES),
    '/api/analytics/audience-recap?stream=8': recap('Only here', [PLACES[1]]),
    '/api/analytics/audience-recap?stream=9': { recap: null },
    '/api/analytics/audience-recap?stream=10': recap('Slow old answer', PLACES),
};

function serve(theme) {
    const tokens = Object.entries(theme.variables).map(([k, v]) => `${k}:${v}`).join(';');
    const page = `<!doctype html><html lang="en" data-theme="${theme.mode}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/ar.css"><style>:root{${tokens}}</style>
<script>window.api = async (p) => { const r = await fetch('/api' + p); if (!r.ok) throw new Error(String(r.status)); return r.json(); };</script>
<script src="/ar.js"></script></head><body style="margin:0;background:var(--bg-primary);color:var(--text-primary)"><main style="padding:0 16px">${boxes}</main></body></html>`;
    const server = http.createServer(async (req, res) => {
        if (req.url === '/style.css') { res.writeHead(200, { 'Content-Type': 'text/css' }); return res.end(read('css/style.css')); }
        if (req.url === '/ar.css') { res.writeHead(200, { 'Content-Type': 'text/css' }); return res.end(read('css/features/audience-recap.css')); }
        if (req.url === '/ar.js') { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(read('js/audience-recap.js')); }
        if (answers[req.url]) {
            // The old answer is slow in the fake itself, so a newer load for the same box comes back first.
            if (req.url.endsWith('=10')) await new Promise((ok) => setTimeout(ok, 400));
            res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(answers[req.url]));
        }
        res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(page);
    });
    return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok(server)));
}

// WCAG contrast of two computed colours (rgb/rgba, alpha laid over the second).
const CONTRAST = `((fg, bg) => {
    const p = (c) => (c.match(/[\\d.]+/g) || []).map(Number);
    const [r1, g1, b1, a1 = 1] = p(fg), [r2, g2, b2] = p(bg);
    const mix = [r1 * a1 + r2 * (1 - a1), g1 * a1 + g2 * (1 - a1), b1 * a1 + b2 * (1 - a1)];
    const lum = (c) => { const [r, g, b] = c.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
    const [x, y] = [lum(mix), lum([r2, g2, b2])].sort((a, b) => b - a);
    return (x + 0.05) / (y + 0.05);
})`;

(async () => {
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'audience-recap-')) });
    const said = [];
    try {
        for (const slug of ['vibe', 'daylight']) {
            const theme = BUILTIN_THEMES.find((t) => t.slug === slug);
            const server = await serve(theme);
            try {
                for (const width of [390, 1280]) {
                    const p = await h.openPage(browser, await browser.newContext(), { width, height: 900 });
                    await p.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 6000 });
                    const m = await p.evaluate(`(async () => {
                        const go = document.getElementById('bc-stream-audience'), dash = document.getElementById('dash-wf-recap');
                        const shown = await OVAudienceRecap.load(go, 7);
                        // The dashboard box: a slow older answer, then the newer one; only the newer stays.
                        const older = OVAudienceRecap.load(dash, 10);
                        await OVAudienceRecap.load(dash, 9);
                        await older;
                        const card = go.querySelector('.ar-card'), link = go.querySelector('.ar-link');
                        const bg = getComputedStyle(document.body).backgroundColor;
                        const low = [...go.querySelectorAll('.ar-said, .ar-missing, .ar-sub, .ar-name, .ar-fine')]
                            .map((n) => [n.textContent.slice(0, 30), ${CONTRAST}(getComputedStyle(n).color, bg)]).filter(([, c]) => c < 4.5);
                        const out = { shown, hidden: go.hidden, dashHidden: dash.hidden, dashKids: dash.childElementCount,
                            names: [...go.querySelectorAll('.ar-name')].map((n) => n.textContent),
                            missing: [...go.querySelectorAll('.ar-missing')].map((n) => n.textContent),
                            top: go.querySelector('.ar-top') && go.querySelector('.ar-top').textContent,
                            link: link && { h: link.getBoundingClientRect().height, href: link.href, rel: link.rel, text: link.textContent },
                            cardW: card.getBoundingClientRect().right, bars: [...go.querySelectorAll('.ar-fill')].map((f) => f.style.width),
                            labelled: card.getAttribute('aria-labelledby') && document.getElementById(card.getAttribute('aria-labelledby')).textContent,
                            low, doc: document.documentElement.scrollWidth, room: document.documentElement.clientWidth };
                        out.solo = await OVAudienceRecap.load(go, 8);
                        out.soloHidden = go.hidden && !go.childElementCount;
                        return out;
                    })()`);
                    const at = `${slug} ${width} px`;
                    assert.strictEqual(m.shown, true, `${at}: the card shows`);
                    assert.strictEqual(m.hidden, false);
                    assert.deepStrictEqual(m.names, ['Kick', 'OpenVibe', 'Twitch', 'YouTube'], `${at}: every place, the one that brought the most first`);
                    assert.deepStrictEqual(m.missing, ['Twitch gave no chat numbers.', 'YouTube gave no viewer numbers or chat numbers.'], `${at}: what a place did not give is said by its name`);
                    assert.strictEqual(m.top, 'Kick brought the most people: 16 watching on average.');
                    assert.deepStrictEqual(m.bars, ['100%', '50%', '31%'], `${at}: a bar for each place that gave viewers, none for YouTube`);
                    assert.strictEqual(m.labelled, 'Who came from where', `${at}: the card is named by its heading`);
                    assert.ok(m.link && m.link.h >= 44, `${at}: the link is 44 px tall (${m.link && m.link.h})`);
                    assert.strictEqual(m.link.href, answers['/api/analytics/audience-recap?stream=7'].recap.days_url);
                    assert.strictEqual(m.link.rel, 'noopener');
                    assert.strictEqual(m.link.text, 'The last 30 days on OpenRe.Stream');
                    assert.deepStrictEqual(m.low, [], `${at}: every line is readable on the theme`);
                    assert.ok(m.cardW <= width, `${at}: the card fits (${m.cardW})`);
                    assert.ok(m.doc <= m.room && m.room <= width, `${at}: no sideways scroll (${m.doc} in ${m.room})`);
                    assert.ok(m.dashHidden && m.dashKids === 0, `${at}: null (off) keeps the box hidden, and the slow older answer is not shown`);
                    assert.strictEqual(m.solo, false, `${at}: one place alone: no card`);
                    assert.ok(m.soloHidden, `${at}: the box is hidden again`);
                    said.push(at);
                }
            } finally { server.close(); }
        }
        console.log(`audience-recap-chrome: ${said.join(', ')}: every place, missing numbers named, 44 px link, no sideways scroll`);
    } finally {
        await browser.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });

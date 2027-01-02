'use strict';
// Who came from where, after a stream (public/js/audience-recap.js): the card in real Chrome, with the real style.css,
// the card's CSS and a dark and a light theme's tokens, in the boxes Go live's end screen and the dashboard's Where from
// tab have. At 390 and 1280 px: no sideways scroll, no link to openre.stream, every place and its numbers shown, a
// place without numbers said by its name, a resumed broadcast's parts said, readable text on the theme. One place
// alone, or an answer of null (switched off): the box stays hidden. An older answer that comes back last is not shown.
// Then the last 30 days (public/js/audience-days.js) in the dashboard's box: the browser's time zone is sent, a line
// per place with its bar, the week by hour inside 390 px, what brought most or how many streams are missing; null
// (off, nothing counted) keeps it hidden.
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
const features = JSON.parse(fs.readFileSync(path.join(root, 'public', 'features.json'), 'utf8'));
const feats = features.features || features;
const read = (p) => fs.readFileSync(path.join(root, 'public', p), 'utf8');
const box = (frag, id) => {
    const m = new RegExp(`<div class="ar-section" id="${id}" hidden></div>`).exec(read(`fragments/${frag}.html`));
    assert.ok(m, `${frag}.html has the card's box #${id}`);
    return m[0];
};
const boxes = box('broadcast', 'bc-stream-audience') + box('dashboard', 'dash-wf-recap') + box('dashboard', 'dash-wf-days');
assert.ok(feats.audienceRecap.js.indexOf('/js/audience-recap.js') < feats.audienceRecap.js.indexOf('/js/audience-days.js'), 'the days come after the card they build on');
for (const f of ['broadcast', 'dashboard']) assert.ok((feats[f].deps || []).includes('audienceRecap'), `${f} loads the card`);

const recap = (title, places) => ({ recap: {
    stream_id: 7, title, minutes: 90, parts: 2, top: 'Kick brought the most people: 16 watching on average.', places,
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
// The last 30 days as server/openre/audience-days.js answers them.
const week = Array.from({ length: 7 }, (_, d) => Array.from({ length: 24 }, (__, h) => (h >= 18 && h <= 22 ? 4 + d * 3 + (h - 18) : null)));
const DAYS = { days: 30, time_zone: 'Europe/Berlin', streams: 3, places: [
    { place: 'kick', name: 'Kick', streams: 2, average: 15, share: 100, part_minutes: 12, missing: [],
        text: '15 watching on average, 40 at most, about 1,800 minutes watched. 80 chat lines from 20 people, 6 of them had written there before, 3 paid messages.' },
    { place: 'openvibe', name: 'OpenVibe', streams: 3, average: 6, share: 40, part_minutes: null, missing: [], text: '6 watching on average, 11 at most, about 1,200 minutes watched.' },
    { place: 'youtube', name: 'YouTube', streams: 1, average: null, share: null, part_minutes: null, missing: ['viewers'], text: '4 chat lines from 2 people.' },
], week: { weekdays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'], hours: week, max: 26, best: 'Most watch on Sundays at 22:00: 26 on average.', counted: 35 },
brought: { given: false, streams: 3, missing: 2 } };
const GIVEN = { ...DAYS, streams: 6, brought: { given: true, titles: [{ name: 'Speedrun night', streams: 4, average: 21 }, { name: 'No title', streams: 2, average: null }],
    categories: [{ name: 'Retro', streams: 6, average: 18 }] } };
const daysAnswer = (stream) => ({ 7: { days: DAYS }, 8: { days: GIVEN }, 9: { days: null } })[stream];
const zones = [];
const pageZones = new Set();

function serve(theme) {
    const tokens = Object.entries(theme.variables).map(([k, v]) => `${k}:${v}`).join(';');
    const page = `<!doctype html><html lang="en" data-theme="${theme.mode}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/ar.css"><style>:root{${tokens}}</style>
<script>window.api = async (p) => { const r = await fetch('/api' + p); if (!r.ok) throw new Error(String(r.status)); return r.json(); };</script>
<script src="/ar.js"></script><script src="/ad.js"></script></head><body style="margin:0;background:var(--bg-primary);color:var(--text-primary)"><main style="padding:0 16px">${boxes}</main></body></html>`;
    const server = http.createServer(async (req, res) => {
        if (req.url === '/style.css') { res.writeHead(200, { 'Content-Type': 'text/css' }); return res.end(read('css/style.css')); }
        if (req.url === '/ar.css') { res.writeHead(200, { 'Content-Type': 'text/css' }); return res.end(read('css/features/audience-recap.css')); }
        if (req.url === '/ar.js') { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(read('js/audience-recap.js')); }
        if (req.url === '/ad.js') { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(read('js/audience-days.js')); }
        if (req.url.startsWith('/api/analytics/audience-days?')) {
            const q = new URL(req.url, 'http://x').searchParams;
            zones.push(q.get('tz'));
            res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(daysAnswer(q.get('stream'))));
        }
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
                        const card = go.querySelector('.ar-card');
                        const bg = getComputedStyle(document.body).backgroundColor;
                        const low = [...go.querySelectorAll('.ar-said, .ar-missing, .ar-sub, .ar-name, .ar-fine')]
                            .map((n) => [n.textContent.slice(0, 30), ${CONTRAST}(getComputedStyle(n).color, bg)]).filter(([, c]) => c < 4.5);
                        const out = { shown, hidden: go.hidden, dashHidden: dash.hidden, dashKids: dash.childElementCount,
                            names: [...go.querySelectorAll('.ar-name')].map((n) => n.textContent),
                            missing: [...go.querySelectorAll('.ar-missing')].map((n) => n.textContent),
                            top: go.querySelector('.ar-top') && go.querySelector('.ar-top').textContent,
                            links: go.querySelectorAll('a').length, sub: go.querySelector('.ar-sub').textContent,
                            cardW: card.getBoundingClientRect().right, bars: [...go.querySelectorAll('.ar-fill')].map((f) => f.style.width),
                            labelled: card.getAttribute('aria-labelledby') && document.getElementById(card.getAttribute('aria-labelledby')).textContent,
                            low, doc: document.documentElement.scrollWidth, room: document.documentElement.clientWidth };
                        out.solo = await OVAudienceRecap.load(go, 8);
                        out.soloHidden = go.hidden && !go.childElementCount;

                        // The last 30 days, in the dashboard's own box.
                        const days = document.getElementById('dash-wf-days');
                        out.days = await OVAudienceDays.load(days, 7);
                        const dcard = days.querySelector('.ar-card'), grid = days.querySelector('.ad-week');
                        const cells = [...grid.querySelectorAll('.ad-cell')];
                        const r = (n) => n.getBoundingClientRect();
                        out.d = {
                            title: days.querySelector('.ar-title').textContent, sub: days.querySelector('.ar-sub').textContent,
                            names: [...days.querySelectorAll('.ar-place .ar-name')].map((n) => n.textContent),
                            said: [...days.querySelectorAll('.ar-place .ar-said')].map((n) => n.textContent),
                            missing: [...days.querySelectorAll('.ar-missing')].map((n) => n.textContent),
                            bars: [...days.querySelectorAll('.ar-fill')].map((f) => f.style.width),
                            heads: [...days.querySelectorAll('.ad-h')].map((n) => n.textContent),
                            tip: days.querySelector('.ad-tip') && days.querySelector('.ad-tip').textContent,
                            cells: cells.length, empty: grid.querySelectorAll('.ad-none').length,
                            dayLabels: [...grid.querySelectorAll('.ad-day')].map((n) => n.textContent),
                            cellW: Math.min(...cells.map((c) => r(c).width)),
                            gridRight: r(grid).right, cardRight: r(dcard).right,
                            // Sunday 22:00 (the most) is darker than Monday 18:00.
                            darker: getComputedStyle(cells[6 * 24 + 22]).backgroundColor !== getComputedStyle(cells[18]).backgroundColor,
                            label: grid.getAttribute('aria-label'),
                            brought: days.querySelector('.ad-part:last-child .ar-said').textContent,
                            links: days.querySelectorAll('a').length,
                            low: [...days.querySelectorAll('.ar-said, .ar-missing, .ar-sub, .ar-name, .ar-fine, .ad-hours, .ad-day, .ad-tip, .ad-h')]
                                .map((n) => [n.textContent.slice(0, 30), ${CONTRAST}(getComputedStyle(n).color, bg)]).filter(([, c]) => c < 4.5),
                            doc: document.documentElement.scrollWidth,
                        };
                        out.given = await OVAudienceDays.load(days, 8);
                        out.g = { subs: [...days.querySelectorAll('.ad-sub')].map((n) => n.textContent),
                            rows: [...days.querySelectorAll('.ad-row')].map((n) => n.textContent), doc: document.documentElement.scrollWidth };
                        out.off = await OVAudienceDays.load(days, 9);
                        out.offHidden = days.hidden && !days.childElementCount;
                        out.zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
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
                    assert.strictEqual(m.links, 0, `${at}: nobody is sent to openre.stream`);
                    assert.strictEqual(m.sub, `“${LONG}” · 2 parts added up`, `${at}: a resumed broadcast says its parts`);
                    assert.deepStrictEqual(m.low, [], `${at}: every line is readable on the theme`);
                    assert.ok(m.cardW <= width, `${at}: the card fits (${m.cardW})`);
                    assert.ok(m.doc <= m.room && m.room <= width, `${at}: no sideways scroll (${m.doc} in ${m.room})`);
                    assert.ok(m.dashHidden && m.dashKids === 0, `${at}: null (off) keeps the box hidden, and the slow older answer is not shown`);
                    assert.strictEqual(m.solo, false, `${at}: one place alone: no card`);
                    assert.ok(m.soloHidden, `${at}: the box is hidden again`);
                    // The last 30 days.
                    assert.strictEqual(m.days, true, `${at}: the last 30 days show`);
                    assert.deepStrictEqual([m.d.title, m.d.sub], ['The last 30 days', '3 streams']);
                    assert.deepStrictEqual(m.d.names, ['Kick', 'OpenVibe', 'YouTube'], `${at}: a line per place`);
                    assert.strictEqual(m.d.said[0], `In 2 streams. ${DAYS.places[0].text}`);
                    assert.deepStrictEqual(m.d.bars, ['100%', '40%'], `${at}: a bar for each place that gave viewers`);
                    assert.deepStrictEqual(m.d.missing, ['Kick gave numbers for only some of its channels in 12 minutes.', 'YouTube gave no viewer numbers.'], `${at}: what a place did not give, said`);
                    assert.deepStrictEqual(m.d.heads, ['When people come', 'What brought most']);
                    assert.strictEqual(m.d.tip, DAYS.week.best);
                    assert.deepStrictEqual([m.d.cells, m.d.empty], [168, 168 - 35], `${at}: 7 × 24 hours, empty where never live`);
                    assert.deepStrictEqual(m.d.dayLabels, ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
                    assert.ok(m.d.cellW >= 8, `${at}: each hour is wide enough to see (${m.d.cellW})`);
                    assert.ok(m.d.gridRight <= m.d.cardRight + 0.5 && m.d.cardRight <= width, `${at}: the week fits the card (${m.d.gridRight} in ${m.d.cardRight})`);
                    assert.ok(m.d.darker, `${at}: more people is darker`);
                    assert.match(m.d.label, /^Most watch on Sundays at 22:00/, `${at}: the week is named in words`);
                    assert.strictEqual(m.d.brought, 'From 5 streams on, this compares your titles and categories. 2 more streams to go.');
                    assert.strictEqual(m.d.links, 0);
                    assert.deepStrictEqual(m.d.low, [], `${at}: every line of the days is readable on the theme`);
                    assert.ok(m.d.doc <= m.room && m.g.doc <= m.room, `${at}: no sideways scroll with the days (${m.d.doc}, ${m.g.doc} in ${m.room})`);
                    assert.strictEqual(m.given, true);
                    assert.deepStrictEqual(m.g.subs, ['Titles', 'Categories'], `${at}: from 5 streams on, by title and category`);
                    assert.deepStrictEqual(m.g.rows, ['Speedrun night4 streams, 21 watching on average', 'No title2 streams, no viewer numbers', 'Retro6 streams, 18 watching on average']);
                    assert.ok(m.off === false && m.offHidden, `${at}: null (off, nothing counted) keeps the box hidden`);
                    pageZones.add(m.zone);
                    if (process.env.OV_SHOTS) {
                        // OV_SHOTS=<dir> keeps a picture of the card and the last 30 days at this width and theme.
                        const tall = await p.evaluate(`(async () => { await OVAudienceRecap.load(document.getElementById('bc-stream-audience'), 7);
                            await OVAudienceDays.load(document.getElementById('dash-wf-days'), 7); return document.documentElement.scrollHeight; })()`);
                        const { data } = await p.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width, height: tall, scale: 1 } });
                        fs.mkdirSync(process.env.OV_SHOTS, { recursive: true });
                        fs.writeFileSync(path.join(process.env.OV_SHOTS, `where-from-${slug}-${width}.png`), Buffer.from(data, 'base64'));
                    }
                    said.push(at);
                }
            } finally { server.close(); }
        }
        assert.ok(zones.length && zones.every((z) => pageZones.has(z)), `the browser's time zone is sent (${zones} of ${[...pageZones]})`);
        console.log(`audience-recap-chrome: ${said.join(', ')}: every place, missing numbers named, no link out, the last 30 days, no sideways scroll`);
    } finally {
        await browser.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });

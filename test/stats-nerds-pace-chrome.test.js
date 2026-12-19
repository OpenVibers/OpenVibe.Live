'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('stats-nerds-pace-chrome: skipped (no Chrome; set CHROME_BIN)');
    process.exit(0);
}

const css = fs.readFileSync(path.join(__dirname, '../public/css/features/stats.css'));
const js = fs.readFileSync(path.join(__dirname, '../public/js/stats-nerds.js'));
const fixture = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root {color-scheme:light;--bg-primary:#f0f2f6;--bg-card:#fff;--border:#bec6d1;--text-primary:#10141d;--text-secondary:#303845;--text-muted:#485366;--accent:#134982;--bg-secondary:#e1e8f1}
:root[data-theme=dark] {color-scheme:dark;--bg-primary:#10141d;--bg-card:#151923;--border:#343947;--text-primary:#f0f2f6;--text-secondary:#b5becd;--text-muted:#9aa5b8;--accent:#68a6ff;--bg-secondary:#222838}
body {margin:0;background:var(--bg-primary);color:var(--text-primary);font:15px system-ui}
</style><link rel="stylesheet" href="/stats.css"></head>
<body><main><div id="hero-stats">
<button class="hero-stat" data-metric="users" data-tip='{"label":"People"}'>People</button>
<button class="hero-stat" data-metric="active" data-tip='{"label":"People chatting"}'>People chatting</button>
<button class="hero-stat" data-metric="viewersNow" data-tip='{"label":"Viewers"}'>Viewers</button>
</div></main>
<script>
window.__now = Date.parse('2026-12-19T12:00:00Z');
Date.now = () => window.__now;
window.__kind = 'count';
window.__todayValue = 40;
window.__points = [
    {day:'2026-12-17',value:10}, {day:'2026-12-18',value:80}, {day:'2026-12-19',value:40},
];
window.api = async (url) => {
    if (url.includes('viewersNow')) return {
        kind:'reading',bucket:'hour',avg:25,peak:31,coverage:75,
        points:[{t:'2026-12-19T11:00:00Z',value:21,peak:31},{t:'2026-12-19T12:00:00Z',value:29,peak:30}],
    };
    const pts = window.__points.map((p) => ({...p}));
    if (pts.at(-1).day === '2026-12-19') pts[pts.length - 1].value = window.__todayValue;
    return {kind:window.__kind,before:100,total:pts.reduce((a,p)=>a+(p.value || 0),0),prev_total:50,points:pts};
};
const makeUrl = URL.createObjectURL.bind(URL);
URL.createObjectURL = (blob) => { window.__csv = blob; return makeUrl(blob); };
document.addEventListener('click',e=>{if(e.target.closest('a[download]')) e.preventDefault();},true);
</script><script src="/stats.js"></script><script>
for (const b of document.querySelectorAll('.hero-stat')) b.onclick=()=>openStatsNerds(b);
</script></body></html>`;

const server = http.createServer((req, res) => {
    if (req.url === '/stats.css') { res.setHeader('content-type', 'text/css'); res.end(css); return; }
    if (req.url === '/stats.js') { res.setHeader('content-type', 'application/javascript'); res.end(js); return; }
    res.setHeader('content-type', 'text/html');
    res.end(fixture);
});

const enter = async (page, { time = '2026-12-19T12:00:00Z', metric = 'users', value = 40, points } = {}) => {
    await page.evaluate(`(() => {
        document.querySelector('.sn-close')?.click();
        window.__now=Date.parse(${JSON.stringify(time)});
        window.__todayValue=${JSON.stringify(value)};
        ${points ? 'window.__points=' + JSON.stringify(points) + ';' : ''}
        document.querySelector(${JSON.stringify(`.hero-stat[data-metric="${metric}"]`)}).click();
    })()`);
    await page.evaluate(`new Promise((resolve, reject) => {
        let checks=0;
        const check=()=>document.querySelector('.sn-overlay:not(.is-closing) .sn-svg') ? resolve(true)
            : ++checks < 120 ? requestAnimationFrame(check) : reject(new Error('chart not drawn'));
        check();
    })`);
};

const look = (page) => page.evaluate(`(() => {
    const plot=document.querySelector('.sn-overlay:not(.is-closing) .sn-plot');
    const svg=plot.querySelector('.sn-svg');
    const estimate=svg.querySelector('.sn-pace');
    const outline=estimate?.querySelector('.sn-pace-bar');
    const actual=estimate?.querySelector('.sn-bar--actual');
    const prior=svg.querySelector('.sn-bar[data-i="1"]');
    const line=estimate?.querySelector('.sn-pace-line'), dot=estimate?.querySelector('.sn-pace-dot');
    const tooltip = (() => {
        plot.dispatchEvent(new KeyboardEvent('keydown',{key:'End',bubbles:true,cancelable:true}));
        const tip=plot.parentElement.querySelector('.sn-tip');
        return {actual:tip.querySelector('.sn-tip-value').textContent,text:tip.textContent};
    })();
    return {note:plot.querySelector('.sn-pace-note')?.textContent ?? null,
        actualSize:actual?.getBBox().height ?? 0, pastSize:prior?.getBBox().height ?? 0,
        paceSize:outline?.getBBox().height ?? 0, dash:(outline || line) ? getComputedStyle(outline || line).strokeDasharray : null,
        fill:outline ? getComputedStyle(outline).fill : null, countMarks:svg.querySelectorAll('.sn-bar').length,
        solidPath:svg.querySelector('.sn-line:not(.sn-line--context)')?.getAttribute('d') ?? '',
        line:line ? ['x1','y1','x2','y2'].map(k=>Number(line.getAttribute(k))) : null,
        dot:dot ? [Number(dot.getAttribute('cx')),Number(dot.getAttribute('cy'))] : null,
        plainDot:svg.querySelector('.sn-marks > .sn-dot') != null,
        projectedIsZero:outline?.tagName === 'line', tooltip,
        scrollWidth:plot.scrollWidth,clientWidth:plot.clientWidth};
})()`);

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-stats-pace-'));
    let browser;
    try {
        browser = await h.launch({ tmpDir: tmp });
        const context = await browser.newContext();
        for (const width of [390, 1280]) {
            const page = await h.openPage(browser, context, { width, height: 900 });
            await page.send('Emulation.setTimezoneOverride', { timezoneId: 'Pacific/Honolulu' });
            await page.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 5000 });
            for (const theme of ['light', 'dark']) {
                const label = `${width}px ${theme}`;
                await page.evaluate(`document.documentElement.dataset.theme='${theme}'`);
                await enter(page);
                const noon = await look(page);
                assert.strictEqual(noon.fill, 'none', label);
                assert.notEqual(noon.dash, 'none', label);
                assert.ok(noon.actualSize > 0 && Math.abs(noon.paceSize - noon.actualSize * 2) < .1, label);
                assert.ok(Math.abs(noon.paceSize - noon.pastSize) < .1, label);
                assert.equal(noon.tooltip.actual, '40');
                assert.match(noon.tooltip.text, /so far.*On pace for 80/);
                assert.match(noon.note, /40.*80/);
                assert.ok(noon.scrollWidth <= noon.clientWidth + 1, label);

                await page.evaluate('document.querySelector(".sn-views button:last-child").click()');
                const total = await look(page);
                assert.equal(total.tooltip.actual, '230', 'yesterday total 190 + actual 40, in tooltip');
                assert.match(total.tooltip.text, /On pace for 270/);
                assert.ok(total.line && total.dot && total.plainDot && total.dash !== 'none', label);
                assert.match(total.solidPath, new RegExp('L' + total.line[0].toFixed(1) + ',' + total.line[1].toFixed(1) + '$'));
                assert.deepEqual(total.line.slice(2), total.dot);

                const exportAndTable = await page.evaluate(`(async () => {
                    document.querySelector('.sn-table-btn').click();
                    const row=[...document.querySelector('.sn-table tbody tr').cells].map(td=>td.textContent);
                    document.querySelector('.sn-csv').click();
                    return {row, csv:await window.__csv.text()};
                })()`);
                assert.deepEqual(exportAndTable.row.slice(1), ['40', '230']);
                assert.match(exportAndTable.csv, /2026-12-19,40,230\n$/);

                await enter(page, { time: '2026-12-19T05:59:59.999Z' });
                const early = await look(page);
                assert.equal(early.countMarks, 2, 'prior bars show, current quarter does not');
                assert.equal(early.dash, null);
                assert.equal(early.tooltip.actual, '40', 'actual remains available to keyboard and table');
                assert.match(early.note, /06:00 UTC/);
                await enter(page, { time: '2026-12-19T06:00:00Z' });
                const atCutoff = await look(page);
                assert.match(atCutoff.tooltip.text, /On pace for 160/);
                assert.notEqual(atCutoff.dash, 'none');

                await enter(page, { time: '2026-12-20T00:00:00Z' });
                const rollover = await look(page);
                assert.equal(rollover.dash, null, 'a cached last day is historical at UTC midnight');
                assert.equal(rollover.countMarks, 3);
                assert.doesNotMatch(rollover.tooltip.text, /so far|On pace/);
            }
            // Check zero, distinct daily and hourly gauge contracts through the same UI.
            await enter(page, { value: 0 });
            const zero = await look(page);
            assert.equal(zero.projectedIsZero, true, 'measured zero has a dashed baseline');
            assert.match(zero.tooltip.text, /On pace for 0/);
            await enter(page, { metric: 'active' });
            assert.equal(await page.evaluate('document.querySelectorAll(".sn-views button").length'), 1);
            assert.match((await look(page)).tooltip.text, /On pace for 80/, 'distinct pace is per-day only');
            await enter(page, { metric: 'viewersNow' });
            const reading = await look(page);
            assert.equal(reading.tooltip.actual, '29', 'sampled readings are not scaled to the hour');
            assert.match(reading.tooltip.text, /peak 30/);
            assert.equal(reading.dash, null);

            // The long-range daily count chart is also a line; do not bridge a missing historical day.
            const long = Array.from({ length: 121 }, (_, i) => {
                const day = new Date(Date.parse('2026-12-19T00:00:00Z') - (120 - i) * 86400000).toISOString().slice(0, 10);
                return { day, value: i === 119 ? null : 40 };
            });
            await enter(page, { points: long });
            const gap = await look(page);
            assert.ok(gap.dot && !gap.line, 'projected point does not bridge a missing previous bucket');
            assert.match(gap.tooltip.text, /On pace for 80/);
            await page.close();
        }
        console.log('stats-nerds-pace-chrome: 390/1280 light/dark, UTC quarter/midnight, daily and running totals, raw hover/table/CSV, gauges unchanged');
    } finally {
        if (browser) await browser.close();
        await new Promise((ok) => server.close(ok));
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });

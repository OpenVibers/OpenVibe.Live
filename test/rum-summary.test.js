'use strict';
// GET /api/rum/summary (11-28, plan AD.37 "Reflect via Watch"): the p75 of what real visitors felt, per page kind and
// device class, public and cacheable, for readings with at least 20 samples; numbers only (no error messages, no
// element names), so a Watch or openvibe.report can follow a page's speed after a fix.
const assert = require('assert');
const express = require('express');
const { createRum } = require('../server/web/rum');

(async () => {
    const rum = createRum({ now: () => Date.parse('2026-11-28T08:30:00Z') });
    for (let i = 1; i <= 25; i++) rum.record({ path: '/', w: 820, lcp: 100 * i, cls: i / 100, inp: 10 * i, cls_on: 'section#home-live', errs: ['TypeError: secret thing'] });
    for (let i = 1; i <= 5; i++) rum.record({ path: '/', w: 390, lcp: 1000 });   // too few to say anything
    const app = express();
    app.use('/api/rum', rum.router);
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    try {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/api/rum/summary`);
        assert.strictEqual(res.status, 200);
        assert.match(res.headers.get('cache-control'), /public, max-age=300/);
        assert.strictEqual(res.headers.get('access-control-allow-origin'), '*');
        const doc = await res.json();
        assert.strictEqual(doc.generated_at, '2026-11-28T08:30:00.000Z');
        assert.deepStrictEqual(Object.keys(doc.pages), ['home|tablet'], 'only readings with 20 or more samples');
        assert.deepStrictEqual(doc.pages['home|tablet'].lcp, { p75: 1900, n: 25 });
        assert.deepStrictEqual(doc.pages['home|tablet'].cls, { p75: 0.19, n: 25 });
        const text = JSON.stringify(doc);
        assert.ok(!text.includes('secret') && !text.includes('section#home-live'), 'numbers only: no error messages, no element names');
    } finally {
        server.close();
    }
    // ?since (11-29): only the visits after a release count, so a fix shows within a day instead of after 400 visits.
    {
        let clock = Date.parse('2026-11-29T04:00:00Z');
        const r = createRum({ now: () => clock });
        for (let i = 0; i < 30; i++) r.record({ path: '/c/x', w: 390, lcp: 9000 });   // before the fix
        clock = Date.parse('2026-11-29T06:00:00Z');
        for (let i = 0; i < 22; i++) r.record({ path: '/c/x', w: 390, lcp: 3000 });   // after it
        const key = Object.keys(r.summary().pages)[0];
        assert.deepStrictEqual(r.summary().pages[key].lcp, { p75: 9000, n: 52 }, 'the whole reservoir still reads the old visits');
        const after = r.summary({ since: Date.parse('2026-11-29T05:00:00Z') });
        assert.strictEqual(after.since, '2026-11-29T05:00:00.000Z');
        assert.deepStrictEqual(after.pages[key].lcp, { p75: 3000, n: 22 }, 'since: only the visits after the fix');
        assert.deepStrictEqual(r.summary({ since: Date.parse('2026-11-29T07:00:00Z') }).pages, {}, 'too few since then: nothing said');
        // Times survive a restart; a save from before they were kept never counts as recent.
        const r2 = createRum({ now: () => clock });
        assert.ok(r2.restore(JSON.parse(JSON.stringify(r.state()))));
        assert.deepStrictEqual(r2.summary({ since: Date.parse('2026-11-29T05:00:00Z') }).pages[key].lcp, { p75: 3000, n: 22 });
        const old = JSON.parse(JSON.stringify(r.state()));
        for (const page of Object.values(old.pages)) delete page.at;
        const r3 = createRum({ now: () => clock });
        assert.ok(r3.restore(old));
        assert.deepStrictEqual(r3.summary({ since: Date.parse('2026-11-29T05:00:00Z') }).pages, {});
        assert.strictEqual(r3.summary().pages[key].lcp.n, 52, 'and still counts in the whole reservoir');
        // Over HTTP: a bad since is refused, a good one answers.
        const app2 = express();
        app2.use('/api/rum', r.router);
        const s2 = await new Promise((ok) => { const s = app2.listen(0, '127.0.0.1', () => ok(s)); });
        try {
            const base = `http://127.0.0.1:${s2.address().port}/api/rum/summary`;
            assert.strictEqual((await fetch(`${base}?since=yesterday`)).status, 400);
            const good = await (await fetch(`${base}?since=2026-11-29T05:00:00Z`)).json();
            assert.strictEqual(good.pages[key].lcp.n, 22);
            assert.strictEqual((await (await fetch(`${base}?since=${Date.parse('2026-11-29T05:00:00Z')}`)).json()).pages[key].lcp.n, 22, 'milliseconds too');
        } finally { s2.close(); }
    }
    console.log('rum-summary: public p75s per page and device, 20 samples or more, numbers only, and since a time');
})().catch((e) => { console.error(e); process.exit(1); });

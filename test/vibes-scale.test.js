'use strict';
/**
 * One currency (D13, the owner 12-04: "$1 equals 1.00 in vibes"): Billing counts Vibes in units and from 2026-12-11 says
 * scale 2, when 500 units read 5.00 Vibes. Live reads every amount through window.ovVibes (app.js): the donate and
 * cash-out windows, the dashboard, chat's donation lines and goals. Before the scale is known, whole units as before.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
let failed = 0;
async function check(name, fn) {
    try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failed++; console.log(`  ✗ ${name}\n      ${e.message}`); }
}

function helper(answer) {
    const src = read('public/js/app.js');
    const a = src.indexOf('window.ovVibes = (function');
    const b = src.indexOf('window.ovVibes.ready();', a);
    assert.ok(a > 0 && b > a, 'app.js defines window.ovVibes');
    const asked = [];
    const sandbox = { window: {}, fetch: (u) => { asked.push(u); return answer(); } };
    new Function('window', 'fetch', src.slice(a, b))(sandbox.window, sandbox.fetch);
    return { v: sandbox.window.ovVibes, asked };
}

(async () => {
    await check('the helper runs: it is not inside a comment and sits after the error catcher', () => {
        const src = read('public/js/app.js');
        const at = src.indexOf('window.ovVibes = (function');
        assert.ok(at > src.indexOf('/* ov-errors:end */'), 'after the first-moment error catcher');
        const before = src.slice(0, at);
        assert.strictEqual((before.match(/\/\*/g) || []).length, (before.match(/\*\//g) || []).length, 'every comment before it is closed');
    });

    await check('at par 500 units read 5.00 and "5.00" typed is 500; before, whole units', async () => {
        const { v, asked } = helper(() => Promise.resolve({ ok: true, json: () => ({ scale: 2 }) }));
        assert.deepStrictEqual([v.text(500), v.units('500'), v.input(1250), v.step], ['500', 500, '1250', '1'], 'whole units until the scale answers');
        await v.ready();
        await v.ready();
        assert.deepStrictEqual(asked, ['/api/payments/vibes-scale'], 'asked once a page');
        assert.deepStrictEqual([v.scale, v.text(500), v.text(123456), v.text(-75), v.text(5)], [2, '5.00', '1,234.56', '-0.75', '0.05']);
        assert.deepStrictEqual([v.units('5.00'), v.units('2.5'), v.units('1,000.10'), v.units('0'), v.units('x')], [500, 250, 100010, null, null]);
        assert.deepStrictEqual([v.input(1250), v.step], ['12.50', '0.01']);
    });

    // 12-22 review of #1674 on dd3cfb9f: the balance said 2, then the boot question's late 0 made a typed 5 worth 5 units
    await check('a balance\'s scale is the current one: a boot answer after it changes nothing, in either order', async () => {
        let late;
        const first = helper(() => new Promise((ok) => { late = () => ok({ ok: true, json: () => ({ scale: 0 }) }); }));
        const boot = first.v.ready();
        first.v.learn(2);   // the balance answered first
        late();             // then the boot question, late, with the older 0
        assert.strictEqual(await boot, 2, 'ready() reports the scale the page uses');
        assert.deepStrictEqual([first.v.scale, first.v.units('5'), first.v.step], [2, 500, '0.01'], 'a typed 5 is still 500 units');

        const second = helper(() => Promise.resolve({ ok: true, json: () => ({ scale: 0 }) }));
        assert.strictEqual(await second.v.ready(), 0, 'the boot answer first');
        second.v.learn(2);
        assert.deepStrictEqual([second.v.scale, second.v.units('5')], [2, 500], 'then the balance\'s 2');

        // a balance with no scale in it (an older Billing) is no answer: the boot one still counts
        const third = helper(() => Promise.resolve({ ok: true, json: () => ({ scale: 2 }) }));
        third.v.learn(undefined);
        assert.strictEqual(await third.v.ready(), 2);
    });

    await check('Billing away: whole units, nothing thrown', async () => {
        const { v } = helper(() => Promise.reject(new Error('down')));
        assert.strictEqual(await v.ready(), 0);
        assert.strictEqual(v.text(500), '500');
    });

    await check('every amount Live shows goes through the helper', () => {
        const files = ['public/js/vibes.js', 'public/js/dashboard.js', 'public/js/chat.js', 'public/js/app.js'];
        for (const f of files) {
            const src = read(f);
            assert.ok(!/toLocaleString\(\)\}(<\/strong>)? Vibes/.test(src), `${f}: an amount in Vibes printed as whole units`);
            assert.ok(!/current_amount\)\.toLocaleString\(\)|target_amount\)\.toLocaleString\(\)/.test(src), `${f}: a goal printed as whole units`);
        }
        const vibes = read('public/js/vibes.js');
        assert.match(vibes, /await window\.ovVibes\.ready\(\);\n {4}const amount = vibesUnits\(document\.getElementById\('modal-donate-amount'\)\.value\);/, 'a donation waits for the scale before reading what was typed');
        assert.match(read('server/monetization/payments-routes.js'), /router\.get\('\/vibes-scale'/);
        assert.match(read('server/monetization/billing-actions.js'), /scale: Number\(b\.scale\) === 2 \? 2 : 0,/);
        const obs = read('public/obs/alerts.html');
        assert.match(obs, /fetch\('\/api\/payments\/vibes-scale'\)/, 'stream alerts read the scale too');
        assert.match(obs, /vibesScale === 2 \? \(n \/ 100\)\.toLocaleString\(undefined, \{ minimumFractionDigits: 2, maximumFractionDigits: 2 \}\)/, 'a tip of 500 units reads 5.00 Vibes on the stream');
    });

    if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
    console.log('\nall passed');
})();

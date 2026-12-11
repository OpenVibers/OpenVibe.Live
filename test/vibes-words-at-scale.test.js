'use strict';
/**
 * Live's own words about Vibes at Billing's scale (12-11 00:00 UTC display check): from par, 500 units read 5.00 Vibes.
 * server/monetization/vibes-scale.js asks Billing's rates (cached five minutes, never at load) and formats units; the
 * PowerChat checkout's item name, the minimum-purchase refusal, the media request's charge errors and the Tips chat
 * line all read through it. Nothing on the server prints a Vibes amount in raw units any more.
 *
 *   node test/vibes-words-at-scale.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

let failed = 0;
async function check(name, fn) {
    try { await fn(); console.log(`  ✓ ${name}`); } catch (err) { failed += 1; console.log(`  ✗ ${name}\n      ${String(err && err.stack || err).split('\n').slice(0, 5).join('\n      ')}`); }
}

(async () => {
    const billing = require('../server/monetization/billing-client');
    const vs = require('../server/monetization/vibes-scale');
    let answers = 0;
    let scale = 2;
    const realRates = billing.api.rates;
    billing.api.rates = async () => { answers += 1; return { vibes_scale: scale }; };
    try {
        await check('text: units at the scale, whole units before par', async () => {
            assert.strictEqual(vs.text(500, 2), '5.00');
            assert.strictEqual(vs.text(123456, 2), '1,234.56');
            assert.strictEqual(vs.text(1, 2), '0.01');
            assert.strictEqual(vs.text(500, 0), '500');
        });
        await check('current: Billing\'s scale, asked once in five minutes, the last answer kept when Billing is away', async () => {
            vs._state.at = 0;
            assert.strictEqual(await vs.current(), 2);
            assert.strictEqual(await vs.current(), 2);
            assert.strictEqual(answers, 1, 'asked once');
            billing.api.rates = async () => { throw new Error('away'); };
            vs._state.at = 0;
            assert.strictEqual(await vs.current(), 2, 'the last answer stands');
            assert.strictEqual(vs.text(250), '2.50', 'the known scale is the default');
        });
        await check('no server line prints a Vibes amount in raw units', async () => {
            const files = ['server/integrations/powerchat-checkout.js', 'server/monetization/payments-routes.js', 'server/media/media-queue.js', 'server/tips/delivery-routes.js'];
            for (const f of files) {
                const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
                assert.ok(!/\$\{[A-Za-z_.]+\.toLocaleString\(\)\} Vibes/.test(src), `${f}: an amount.toLocaleString() Vibes`);
                assert.ok(/vibes-scale/.test(src), `${f} reads through vibes-scale`);
            }
            assert.ok(!/Not enough Vibes — this costs \$\{cost\}/.test(fs.readFileSync(path.join(__dirname, '..', 'server/media/media-queue.js'), 'utf8')), 'the Vibes charge refusal reads at the scale (points and OpenCoins stay whole)');
        });
    } finally {
        billing.api.rates = realRates;
        void scale;
        if (failed) { console.log(`${failed} failed`); process.exitCode = 1; } else console.log('vibes-words-at-scale: passed');
    }
})();

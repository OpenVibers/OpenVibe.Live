'use strict';
/**
 * Founders (the owner's decision of 2026-12-07): Live names the first 100 people to go live to Billing, in the order of
 * their first stream (server/monetization/founders.js); Billing holds the seats and the year. Someone without a Network
 * link is skipped and named once linked; a founder already is not asked again; a full house stops the job.
 *
 *   node test/founders-grant.test.js
 */
process.env.NODE_ENV = 'test';
const assert = require('assert');
const quiet = console.log;
console.log = () => {};
console.warn = () => {};

const db = require('../server/db/database');
const founders = require('../server/monetization/founders');

(async () => {
    await db.initDb();
    const raw = db.getDb();
    const ids = [701, 702, 703, 704];
    for (const id of ids) {
        await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, 'x', 'streamer')`).run(id, `f${id}`, `f${id}`, `f${id}@x`);
        await db.ensureChannel(id);
    }
    const chan = async (id) => (await db.getChannelByUserId(id)).id;
    // First streams: 703 first, then 701 (twice), then 702; 704 never streamed.
    const stream = async (userId, startedAt) => raw.prepare('INSERT INTO streams (user_id, channel_id, title, protocol, started_at) VALUES (?, ?, ?, ?, ?)').run(userId, await chan(userId), 't', 'rtmp', startedAt);
    await stream(703, '2026-10-01T10:00:00.000Z');
    await stream(701, '2026-10-02T10:00:00.000Z');
    await stream(701, '2026-12-01T10:00:00.000Z');
    await stream(702, '2026-10-03T10:00:00.000Z');

    const order = (await founders.firstStreamers()).map((r) => Number(r.user_id)).filter((id) => ids.includes(id));
    assert.deepStrictEqual(order, [703, 701, 702], 'the order of their first stream; a second stream changes nothing');

    const subjects = { 703: 'usr_01JAB2C3D4E5F6G7H8J9K0F703', 701: 'usr_01JAB2C3D4E5F6G7H8J9K0F701', 702: null };
    const asked = [];
    const billing = { founder: async (subject, o) => { asked.push([subject, o.idempotencyKey]); return { founder: { subject } }; } };
    const subjectOf = async (id) => (Object.hasOwn(subjects, id) ? subjects[id] : 'usr_01JAB2C3D4E5F6G7H8J9K0OTHR');

    founders._reset();
    await founders.run({ billing, subjectOf });
    const mine = asked.filter(([s]) => Object.values(subjects).includes(s));
    assert.deepStrictEqual(mine.map(([s]) => s), [subjects[703], subjects[701]], 'named in order; 702 has no Network link yet and is skipped');
    assert.strictEqual(mine[0][1], `live-founder:${subjects[703]}`, 'one idempotency key a person');

    // Next round: the ones named are not asked again; 702 is named once linked.
    asked.length = 0;
    subjects[702] = 'usr_01JAB2C3D4E5F6G7H8J9K0F702';
    await founders.run({ billing, subjectOf });
    assert.deepStrictEqual(asked.filter(([s]) => Object.values(subjects).includes(s)).map(([s]) => s), [subjects[702]]);

    // A full house (Billing's 409) stops the job.
    founders._reset();
    let calls = 0;
    const fullBilling = { founder: async () => { calls += 1; throw Object.assign(new Error('all 100 founder seats are taken'), { status: 409, code: 'billing.founders_full' }); } };
    await founders.run({ billing: fullBilling, subjectOf });
    assert.strictEqual(calls, 1, 'stops at the first refusal');
    await founders.run({ billing: fullBilling, subjectOf });
    assert.strictEqual(calls, 1, 'and does not ask again');
    assert.strictEqual(founders.status().full, true);

    // The real client has the call the job makes, where the job looks for it (12-08: the first deploy looked in the
    // wrong place and every call failed while the stand-in above passed).
    assert.strictEqual(typeof require('../server/monetization/billing-client').api.founder, 'function', 'billing-client.api.founder exists');
    assert.ok(/billing = require\('\.\/billing-client'\)\.api/.test(require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'monetization', 'founders.js'), 'utf8')), 'and the job uses .api');

    quiet('founders-grant: all checks passed');
    process.exit(0);
})().catch((err) => { console.error = quiet; quiet(err); process.exit(1); });

'use strict';
// Actual delivery handler, with only invented test notices and inert local adapters.
// No network server, credentials, real chat, speech or payment is used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

function fixture() {
    const rows = new Map(), sent = [], sounds = [], overlays = [];
    let answer = null;
    // A minimal receipt store for ordinary first attempt/retry/replay; no live database.
    const prepare = (sql) => {
        if (sql.startsWith('INSERT INTO tips_deliveries')) return { async run(key, effect, gen) {
            if (rows.has(key)) return { changes: 0 };
            rows.set(key, { effect, claimed_at: gen, state: 'pending' });
            return { changes: 1 };
        } };
        if (sql.startsWith('SELECT * FROM tips_deliveries')) return { async get(key) { return rows.get(key); } };
        if (sql.startsWith('SELECT user_id FROM linked_accounts')) return { async get() { return { user_id: 1 }; } };
        if (sql.startsWith('SELECT idempotency_key FROM tips_deliveries')) return { async get(key) { return rows.get(key); } };
        if (sql.startsWith('UPDATE tips_deliveries SET state')) return { async run(json, key) {
            rows.set(key, { ...rows.get(key), state: 'done', response_json: json });
            return { changes: 1 };
        } };
        if (sql.startsWith('DELETE FROM tips_deliveries WHERE idempotency_key')) return { async run(key) { rows.delete(key); return { changes: 1 }; } };
        if (sql.startsWith('DELETE FROM tips_deliveries WHERE created_at')) return { async run() { return { changes: 0 }; } };
        throw Error('unexpected fixture query');
    };
    const router = { post(...args) { this.deliver = args.at(-1); } };
    const dependencies = {
        express: { Router: () => router, json: () => null },
        '../net/service-guard': { guard: () => null }, // the handler is called directly; middleware is not under test
        '../db/database': { getDb: () => ({ prepare }), getStreamByUserId: async () => null, tx: (fn) => fn() },
        '../chat/chat-delivery': { message: async () => { sent.push(answer); if (answer instanceof Error) throw answer; return answer; } },
        '../monetization/alerts': { playAlertSound: async () => { sounds.push('sound'); } },
        '../overlay/overlay-alerts': { emit: async () => { overlays.push('overlay'); } },
        '../monetization/goal-announce': { announceGoal: async () => { throw Error('test notice must not announce a goal'); } },
    };
    const mod = { exports: {} };
    vm.runInNewContext(fs.readFileSync(require.resolve('../server/tips/delivery-routes'), 'utf8'), {
        module: mod, require: (name) => {
            assert.ok(Object.hasOwn(dependencies, name), `unexpected adapter: ${name}`);
            return dependencies[name];
        }, console: { warn() {} },
    });
    assert.equal(mod.exports, router);
    async function post(effect, key, id) {
        answer = id;
        const res = new EventEmitter();
        res.statusCode = 200;
        res.status = n => { res.statusCode = n; return res; };
        res.json = out => { res.body = JSON.parse(JSON.stringify(out)); res.emit('finish'); return res; };
        await router.deliver({ get: () => key, body: {
            effect, test: true, creator: { id: 'usr_' + 'A'.repeat(26) }, supporter: { name: 'Sample' },
            interaction: { id: 'sample', message: 'Hello' }, text: 'Sample notice', tts: { text: 'Hello' },
        } }, res);
        return { status: res.statusCode, body: res.body };
    }
    return { rows, sent, sounds, overlays, post };
}

(async () => {
    for (const effect of ['chat_line','paid_message','tts']) for (const noId of [null, undefined, 0, NaN, new Error('fixture unavailable')]) {
        const f = fixture(), key = 'sample:' + effect;
        const failed = await f.post(effect, key, noId);
        assert.equal(failed.status, 503, `${effect}: absent receipt is a retryable failure`);
        assert.ok(!f.rows.has(key), `${effect}: no completed answer from a refused delivery`);
        assert.deepEqual([f.sounds.length, f.overlays.length], [0,0], `${effect}: nothing premature is shown or played`);
        const ok = await f.post(effect, key, 701);
        assert.equal(ok.status, 200, `${effect}: a real receipt succeeds`);
        assert.equal(ok.body.ref.chat_message_id, 701);
        assert.equal(f.rows.get(key).state, 'done');
        const counts = effect === 'tts' ? [0,0] : [1,1];
        assert.deepEqual([f.sounds.length, f.overlays.length], counts);
        assert.deepEqual(await f.post(effect, key, 702), ok, `${effect}: replay is the same answer`);
        assert.equal(f.sent.length, 2, `${effect}: no second acknowledged line on replay`);
        assert.deepEqual([f.sounds.length, f.overlays.length], counts, `${effect}: no second sound or overlay on replay`);
    }
    console.log('tips-chat-delivery-receipt: 15 missing receipt/error/retry/replay cases passed');
})().catch(e => { console.error(e); process.exitCode = 1; });

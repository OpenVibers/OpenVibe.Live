'use strict';

const assert = require('node:assert/strict');
const { createManagedTitleTools } = require('../server/streaming/managed-title-tools');

const SUGGEST = 'live.title.suggest';
const SET = 'live.title.set';
const owner = { user: { id: 41 }, authSource: 'network' };
const staff = { user: { id: 53, role: 'admin' }, authSource: 'network' };
const tokenRead = { user: owner.user, authSource: 'api_token', tokenScopes: ['read'] };
const tokenStream = { user: owner.user, authSource: 'api_token', tokenScopes: ['stream'] };
const suggested = { suggestions: [{ title: 'Rainy robot route', why: 'Uses your requested topic', source: 'keyword' }] };
const saved = { enabled: true, mode: 'lock', seed_title: 'Rainy robot route', keyword: null, next_check_at: null, last_signal: null, history: [] };
const rejected = (status) => Object.assign(new Error('private test detail never published'), { status });

(async () => {
    const actions = [];
    const attempts = [];
    let budgetOn = true;
    const service = {
        suggest(input) {
            attempts.push(input);
            if (input.actor.id !== owner.user.id || input.slotId !== 12) throw rejected(404);
            if (!budgetOn) throw rejected(429);
            actions.push(['suggest', input]);
            return suggested;
        },
        set(input) {
            attempts.push(input);
            if (input.actor.id !== owner.user.id || input.slotId !== 12) throw rejected(404);
            if (input.settings.mode !== 'lock') throw rejected(400);
            actions.push(['set', input]);
            return saved;
        },
    };
    assert.throws(() => createManagedTitleTools({ set() {} }), /owner service/);
    const tools = createManagedTitleTools(service);
    const status = async (expected, pending) => {
        const result = await pending;
        assert.equal(result.isError, true);
        assert.equal(result.structuredContent.status, expected);
        assert.doesNotMatch(JSON.stringify(result), /private test detail/);
    };
    assert.deepEqual(tools.list(), []);
    assert.deepEqual(tools.list(tokenRead), []);
    assert.deepEqual(tools.list(owner).map(t => t.name), [SUGGEST, SET]);
    assert.equal(tools.list(tokenStream)[0].annotations.readOnlyHint, false, 'suggestions may consume allowance');
    assert.equal(tools.list(owner)[1].annotations.destructiveHint, true, 'settings change is confirmed by the host');
    const copy = tools.list(owner);
    copy[0].inputSchema.properties.limit.default = 2;
    assert.equal(tools.list(owner)[0].inputSchema.properties.limit.default, 8, 'a consumer cannot poison the next tools/list');

    await status(401, tools.call(SUGGEST, { slot_id: 12 }));
    await status(403, tools.call(SUGGEST, { slot_id: 12 }, tokenRead));
    await status(403, tools.call(SET, { slot_id: 12, settings: { mode: 'lock' } }, tokenRead));
    await status(403, tools.call(SUGGEST, { slot_id: 12 }, { user: owner.user, authSource: 'delegated' }));
    await status(403, tools.call(SUGGEST, { slot_id: 12 }, { user: { ...owner.user, is_banned: true }, authSource: 'network' }));
    await status(404, tools.call('live.broadcast.start', { slot_id: 12 }, owner));
    for (const args of [null, ['12'], { slot_id: 0 }, { slot_id: '12/other' }, { slot_id: 12, limit: 11 }, { slot_id: 12, keyword: [] },
        { slot_id: 12, actor: owner.user }, { slot_id: 12, user_id: 41 }, { slot_id: 12, url: '/internal/title' }]) {
        await status(400, tools.call(SUGGEST, args, owner));
    }
    for (const settings of [{}, null, { owner_id: 41 }, { every_minutes: 1 }]) {
        await status(400, tools.call(SET, { slot_id: 12, settings }, owner));
    }
    assert.equal(attempts.length, 0, 'invalid context or selectors do not reach the owner service');

    await status(404, tools.call(SUGGEST, { slot_id: 12 }, staff));
    await status(404, tools.call(SET, { slot_id: 12, settings: { mode: 'lock' } }, staff));
    await status(404, tools.call(SUGGEST, { slot_id: 75 }, owner));
    assert.equal(actions.length, 0, 'non-owner and not found take the same service denial path');

    const choice = await tools.call(SUGGEST, { slot_id: 12, keyword: 'robot route' }, tokenStream);
    assert.deepEqual(choice.structuredContent, suggested);
    assert.deepEqual(JSON.parse(choice.content[0].text), suggested);
    assert.deepEqual(actions.pop(), ['suggest', { actor: owner.user, slotId: 12, keyword: 'robot route', limit: 8 }]);
    budgetOn = false;
    await status(429, tools.call(SUGGEST, { slot_id: 12, limit: 6 }, owner));
    await status(400, tools.call(SET, { slot_id: 12, settings: { mode: 'unknown' } }, owner));
    const settings = { enabled: true, mode: 'lock', seed_title: 'Rainy robot route', keyword: null };
    assert.deepEqual((await tools.call(SET, { slot_id: 12, settings }, owner)).structuredContent, saved);
    assert.deepEqual(actions.pop(), ['set', { actor: owner.user, slotId: 12, settings }]);
    assert.equal(actions.length, 0);

    const unavailable = createManagedTitleTools({ suggest() { throw rejected(418); }, set() { throw rejected(409); } });
    await status(503, unavailable.call(SUGGEST, { slot_id: 12 }, owner));
    await status(409, unavailable.call(SET, { slot_id: 12, settings: { enabled: false } }, owner));
    console.log('managed title tools: owner service delegation, privacy and scope checks passed');
})().catch(err => { console.error(err); process.exitCode = 1; });

'use strict';
// Loopback request to the real hero router and real slogan job with provider and state fixtures.
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const express = require('express');
const db = require('../server/db/database');
const ai = require('../server/ai/ai-analysis');
const aiService = require('../server/ai/ai-service');
const media = require('../server/media-client');
const lookups = require('../server/media-proxy/lookups');

function get(server) {
    return new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${server.address().port}/api/home/hero`, (res) => {
            let body = '';
            res.on('data', (value) => { body += value; });
            res.on('end', () => {
                try { assert.equal(res.statusCode, 200, body.slice(0, 150)); resolve(JSON.parse(body).slogans); } catch (error) { reject(error); }
            });
        }).on('error', reject);
    });
}

(async () => {
    let state = null, readFailed = false, writes = 0, requests = 0, outbound = 0;
    const start = Date.now();
    let clock = start;
    const realNow = Date.now;
    const realFetch = globalThis.fetch;
    Date.now = () => clock;
    globalThis.fetch = async () => { outbound++; throw new Error('unexpected external request'); };
    db.getState = async () => null; // the other hero surfaces use unversioned fixture keys
    db.get = async (sql, args) => {
        if (!sql.includes(' AS versioned')) return null;
        assert.deepEqual(args, ['home_hero_slogans_v2', 'home_hero_slogans']);
        if (readFailed) throw new Error('state unavailable');
        return { versioned: state, legacy: null };
    };
    db.run = async (sql, args) => {
        if (sql.startsWith('INSERT INTO app_state')) {
            assert.equal(args[0], 'home_hero_slogans_v2');
            if (state !== null) return { changes: 0 };
            state = args[1];
        } else {
            assert.match(sql, /^UPDATE app_state/);
            assert.equal(args[1], 'home_hero_slogans_v2');
            if (state !== args[2]) return { changes: 0 };
            state = args[0];
        }
        writes++;
        return { changes: 1 };
    };
    const sloganStore = require('../server/home/hero-slogans').createSloganStore(db);
    db.getHomeStats = async () => ({});
    db.getLiveStreams = async () => [];
    db.getViewerTrend = async () => [];
    db.all = async () => [];
    lookups.withArchiveStats = async (stats) => stats;
    require('../server/monetization/wallet-client').networkCoinStats = async () => null;
    require('../server/monetization/billing-stats').counts = async () => null;
    require('../server/chat/chat-reads').topChatters = async () => [];
    require('../server/chat/insight-client').getGlobal = async () => null;
    require('../server/pastes-client').listPastes = async () => ({ pastes: [] });
    media.listVods = async () => ({ vods: [] });
    media.listClips = async () => ({ clips: [] });

    let releaseBudget;
    let budgetGate = new Promise((r) => { releaseBudget = r; });
    ai.isEnabled = async () => true;
    ai.withinBudget = () => budgetGate;
    let result = {
        audiences: Array.from({ length: 8 }, (_, i) => `workbench coders ${i}`),
        quips: Array.from({ length: 8 }, (_, i) => `A dependable quip ${i}`),
    };
    let pauseProvider = null;
    aiService.structured = async (workflow) => {
        assert.equal(workflow, 'live.hero.slogans'); requests++;
        if (pauseProvider) await pauseProvider();
        return result;
    };
    const job = require('../server/ai/slogan-job');
    const app = express();
    app.use('/api/home', require('../server/home/routes'));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const refresh = async () => { clock += 125_000; return get(server); };
    try {
        const cold = await get(server);
        assert.ok(!cold.ai && cold.audiences.length && cold.quips.length);
        assert.equal(cold.next_at, null, 'cold start is not shown as an active AI batch');
        assert.equal(cold.copy_state, 'cold');
        assert.equal(cold.copy_revision, null);

        const poll = job.tick();
        const moments = job.tick();
        releaseBudget(true);
        await Promise.all([poll, moments]);
        budgetGate = Promise.resolve(true);
        assert.equal(requests, 1, 'concurrent start paths do not dispatch twice');
        assert.equal(writes, 1);
        const fresh = await refresh();
        assert.ok(fresh.ai && fresh.quips.includes('A dependable quip 0'));
        assert.deepEqual([fresh.copy_state, fresh.copy_revision], ['ready', 1]);
        const saved = state;

        clock += 8 * 3600_000;
        result = null; // lost/uncertain answer is not authorization to retry another provider
        await job.tick();
        await job.tick();
        assert.equal(requests, 2, 'an unknown result schedules no immediate retry');
        assert.equal(state, saved, 'provider failure never overwrites the saved batch');
        assert.equal(writes, 1);
        const stale = await refresh();
        assert.ok(stale.next_at < clock && stale.quips.includes('A dependable quip 0'));

        readFailed = true;
        const unavailable = await refresh();
        assert.ok(unavailable.ai, 'a transient state-store failure still serves the last verified batch');
        assert.deepEqual([...unavailable.quips].sort(), [...stale.quips].sort());
        assert.equal(unavailable.updated_at, stale.updated_at);

        readFailed = false;
        assert.equal(await sloganStore.reset(), 2);
        const reset = await refresh();
        assert.ok(!reset.ai && reset.quips.length, 'a successful explicit state reset uses static lines');
        assert.deepEqual([reset.copy_state, reset.copy_revision], ['reset', 2]);
        const resetState = state;

        clock += 3600_000 + 1000; // the job may attempt another scheduled batch later
        result = { audiences: Array.from({ length: 8 }, (_, i) => `new audience ${i}`), quips: [] };
        await job.tick();
        assert.equal(requests, 3);
        assert.equal(state, resetState, 'an incomplete batch cannot replace a tombstone or claim a fresh update');

        state = JSON.stringify({ state: 'ready', revision: 3, v: 4, audiences: result.audiences, quips: [7, { text: 'not a quip' }, 'free'], updated_at: clock });
        const partial = await refresh();
        assert.ok(partial.ai && partial.audiences.includes('new audience 0'));
        assert.deepEqual([...partial.quips].sort(), [...cold.quips].sort(), 'a partial batch after reset still supplies safe static lines for the missing side');
        clock += 3600_000 + 1000;
        let completeProvider, arriveAtProvider;
        const arrived = new Promise((go) => { arriveAtProvider = go; });
        pauseProvider = () => new Promise((go) => { completeProvider = go; arriveAtProvider(); });
        result = { audiences: result.audiences, quips: saved ? JSON.parse(saved).quips : [] };
        const delayed = job.tick();
        await arrived;
        assert.equal(await sloganStore.reset(), 4);
        completeProvider();
        await delayed;
        const stillReset = await refresh();
        assert.deepEqual([stillReset.copy_state, stillReset.copy_revision], ['reset', 4],
            'the real generation job captures its revision before dispatch and cannot publish through a reset');
        assert.equal(outbound, 0, 'the local hero tests used no remote requests');
        console.log('D28 hero: loopback endpoint survives failed generation and a read outage, rejects partial writes and never retries on unknown');
    } finally {
        globalThis.fetch = realFetch;
        Date.now = realNow;
        await new Promise((done) => server.close(done));
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });

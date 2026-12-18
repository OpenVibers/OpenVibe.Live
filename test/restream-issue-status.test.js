'use strict';
// Exercise the real owner status and destination routes, with a local manager, synthetic records
// and no account/provider I/O. The manager's real max-attempt branch must not claim it scheduled.
const assert = require('node:assert/strict');
const express = require('express');

process.env.NODE_ENV = 'test';
const manager = require('../server/streaming/restream-manager');
const diagnostic = 'Encoder initialization failed (synthetic diagnostic fixture)';
const dest = { id: 819, user_id: 23, managed_stream_id: 2, platform: 'twitch', name: 'Fixture destination', last_error: diagnostic };
const failures = [];
const saved = (path, exports) => {
    const id = require.resolve(path);
    require.cache[id] = { id, filename: id, loaded: true, exports };
};
saved('../server/db/database', {
    getLiveStreamsByUserId: async (id) => id === 23 ? [{ id: 901 }] : [],
    getManagedStreamById: async () => ({ id: 2, user_id: 23 }),
    getRestreamDestinationsForSlot: async () => [dest],
    restreamDestinationCooldownMs: () => 30000,
    markRestreamDestinationFailure: async (id, failure) => { failures.push([id, failure]); return { cooldownMinutes: 5 }; },
});
saved('../server/auth/auth', { requireAuth(req, _res, next) { req.user = { id: 23 }; next(); } });
saved('../server/integrations/rs-passthrough-relay', { status: () => null });
saved('../server/integrations/chat-relay-service', {});
const router = require('../server/streaming/restream-routes');
const app = express();
app.use('/api/restream', router);
const terminal = {
    streamId: 901, destId: 819, lastError: diagnostic, destination: dest,
    status: 'error', key: '901:819', restartAttempts: Number.MAX_SAFE_INTEGER, everLive: false,
    nextRestartAt: Date.now() + 60000,
};
const waiting = {
    streamId: 901, destId: 820, lastError: 'Connection reset', destination: { platform: 'twitch' },
    status: 'error', restartAttempts: 1, restartTimer: {}, nextRestartAt: Date.now() + 60000,
};
const idle = { ...waiting, destId: 821, restartTimer: null };
manager.sessions.set(terminal.key, terminal);
manager.sessions.set('901:820', waiting);
manager.sessions.set('901:821', idle);
const http = app.listen(0, '127.0.0.1');
(async () => {
    try {
        await manager._scheduleRestart(terminal);
        assert.equal(terminal.status, 'failed');
        assert.equal(terminal.restartTimer, undefined);
        assert.equal(failures.length, 1);
        assert.match(failures[0][1], /^unknown: Restream to Twitch interrupted/);
        assert.doesNotMatch(failures[0][1], /synthetic diagnostic/);
        if (!http.listening) await new Promise((resolve) => http.once('listening', resolve));
        const url = `http://127.0.0.1:${http.address().port}/api/restream`;
        const status = await fetch(url + '/status');
        assert.equal(status.status, 200);
        assert.equal(status.headers.get('cache-control'), 'no-store');
        const json = await status.json();
        const [ended, queued, unqueued] = json.statuses[901];
        assert.equal(ended.lastError, 'Restream to Twitch interrupted — The last attempt did not complete.');
        assert.deepEqual([ended.status, ended.nextRestartAt, ended.issue.retry, ended.issue.action.kind], ['failed', null, 'tap', 'retry']);
        assert.deepEqual([queued.status, queued.nextRestartAt, queued.issue.retry], ['error', waiting.nextRestartAt, 'auto']);
        assert.deepEqual([unqueued.nextRestartAt, unqueued.issue.retry], [null, 'none'], 'a stale timestamp alone is not a scheduled retry');
        assert.doesNotMatch(JSON.stringify(json), /synthetic diagnostic/);
        const list = await fetch(url + '/destinations?managed_stream_id=2');
        assert.equal(list.status, 200);
        const { destinations } = await list.json();
        assert.equal(destinations[0].last_error, ended.lastError);
        assert.deepEqual([destinations[0].issue.code, destinations[0].issue.retry, destinations[0].issue.action.kind], ['paused', 'tap', 'retry']);
        assert.doesNotMatch(JSON.stringify(destinations), /synthetic diagnostic/);
        console.log('restream-issue-status: actual owner routes return safe legacy text and lifecycle-backed issues');
    } finally {
        manager.sessions.clear();
        http.close();
    }
})().catch(e => { console.error(e); process.exitCode = 1; });

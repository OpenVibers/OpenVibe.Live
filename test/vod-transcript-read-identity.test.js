'use strict';
/**
 * Direct person reads of the batch transcript source (Media forwarding a person token to Live) must use a read-only
 * identity path: verifying an existing linked account never creates, links, backfills or updates a local Live
 * account/user row. The forwarded token still reaches Media's own ACL check. Exercised without a database boot.
 */
const assert = require('assert');
const express = require('express');
const http = require('http');
process.env.NODE_ENV = 'test';

(async () => {
    const auth = require('../server/auth/auth');
    const db = require('../server/db/database');
    const original = {
        get: db.get, getUserById: db.getUserById, run: db.run, createUser: db.createUser, tx: db.tx,
        optionalAuth: auth.optionalAuth, optionalAuthReadOnly: auth.optionalAuthReadOnly,
    };
    let writes = 0;
    const statements = [];
    try {
        const originalValidateApiToken = db.validateApiToken;
        db.validateApiToken = async () => { writes++; throw new Error('read-only identity must not touch API-token last_used_at'); };
        try {
            let nextCalled = false;
            await auth.optionalAuthReadOnly({ headers: { authorization: 'Bearer hbt_readonly_test_token' }, get: () => null }, {}, () => { nextCalled = true; });
            assert.strictEqual(nextCalled, true, 'the read-only middleware completes');
            assert.strictEqual(writes, 0, 'an API token read never updates last_used_at');
        } finally { db.validateApiToken = originalValidateApiToken; }
        // The ban middleware's read-only API-token validator never records last_used_at either.
        const originalReadOnly = db.validateApiTokenReadOnly;
        db.validateApiTokenReadOnly = async (raw) => ({ id: 7, username: 'alice', role: 'user', is_banned: 0, scopes: ['read'], token: raw });
        try {
            const apiUser = await auth.authenticateApiTokenReadOnly('hbt_readonly_test_token');
            assert.strictEqual(apiUser.id, 7, 'read-only API token lookup returns the user');
            assert.strictEqual(writes, 0, 'read-only API token lookup does not update last_used_at');
        } finally { db.validateApiTokenReadOnly = originalReadOnly; }
        db.get = async (sql) => {
            statements.push(sql);
            if (/linked_accounts/.test(sql)) return { user_id: 7, subject_id: null, ambiguous: false };
            return null;
        };
        db.getUserById = async (id) => ({ id, username: 'alice', is_banned: 0, avatar_url: '/old.png', profile_color: '#000' });
        db.run = async () => { writes++; throw new Error('read-only identity must not write'); };
        db.createUser = async () => { writes++; throw new Error('read-only identity must not create a user'); };
        db.tx = async () => { writes++; throw new Error('read-only identity must not open a write transaction'); };
        const subject = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPB';
        const user = await auth.resolveNetworkUserReadOnly({ sub: '100', subject_id: subject, avatar_url: '/new.png', role: 'admin' });
        assert.strictEqual(user.id, 7);
        assert.strictEqual(user.subject_id, subject);
        assert.strictEqual(user.avatar_url, '/old.png', 'read-only lookup does not sync profile fields');
        assert.strictEqual(writes, 0, 'no user/linked_account write happens for a direct person read');
        assert.ok(statements.every((sql) => !/^\s*(?:INSERT|UPDATE|DELETE)\b/i.test(sql)));
        // The incoming token subject is checked for a conflict even when the stored link has a null subject.
        let seen = null;
        db.get = async (sql, args) => { statements.push(sql); seen = args; return /linked_accounts/.test(sql) ? { user_id: 7, subject_id: null, ambiguous: true } : null; };
        assert.strictEqual(await auth.resolveNetworkUserReadOnly({ sub: '100', subject_id: subject }), null,
            'a subject held by another linked account is refused even for a legacy null-subject link');
        assert.deepStrictEqual(seen, [subject, '100'], 'the conflict lookup checks the incoming subject as well as the stored one');
        // A banned row is preserved for callers to enforce (/banned sets its cookie from it; optionalAuthReadOnly drops it).
        db.get = async (sql) => { statements.push(sql); return /linked_accounts/.test(sql) ? { user_id: 7, subject_id: null, ambiguous: false } : null; };
        db.getUserById = async (id) => ({ id, username: 'alice', is_banned: 1, ban_reason: 'test' });
        const banned = await auth.resolveNetworkUserReadOnly({ sub: '100', subject_id: subject });
        assert.ok(banned && banned.id === 7 && banned.is_banned === 1, 'the read-only lookup preserves a banned local row');
        db.get = async (sql) => { statements.push(sql); return null; };
        assert.strictEqual(await auth.resolveNetworkUserReadOnly({ sub: '999', subject_id: subject }), null,
            'an unlinked person is not created by a read');
        // A link read that fails is not "signed out": it throws, so the ban page answers "try again" (main's rule,
        // test/banned-page-stalled-db.test.js); optionalAuthReadOnly catches it and leaves the request anonymous.
        db.get = async () => { throw new Error('connection refused'); };
        await assert.rejects(auth.resolveNetworkUserReadOnly({ sub: '100', subject_id: subject }), /connection refused/,
            'a failed link read throws instead of answering null');
        assert.strictEqual(writes, 0);
    } finally {
        db.get = original.get; db.getUserById = original.getUserById; db.run = original.run;
        db.createUser = original.createUser; db.tx = original.tx;
    }

    // The batch transcript route is mounted with the read-only identity path, never the mutating optionalAuth.
    let optionalCalls = 0, readOnlyCalls = 0;
    auth.optionalAuth = async (_req, _res, next) => { optionalCalls++; next(); };
    auth.optionalAuthReadOnly = async (_req, _res, next) => { readOnlyCalls++; next(); };
    const media = require('../server/media-client');
    const priorAccess = media.transcriptAccess;
    const priorObject = media.getObjectV2;
    media.transcriptAccess = async () => [];
    media.getObjectV2 = async () => null;
    let server;
    try {
        delete require.cache[require.resolve('../server/ai/chat-ai-routes')];
        const routes = require('../server/ai/chat-ai-routes');
        const app = express();
        app.use('/api/chat-ai', routes);
        server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const base = `http://127.0.0.1:${server.address().port}`;
        const response = await fetch(`${base}/api/chat-ai/vod-transcripts?ids=`);
        assert.strictEqual(response.status, 200);
        assert.strictEqual(optionalCalls, 0, 'the route does not invoke the mutating optionalAuth middleware');
        assert.strictEqual(readOnlyCalls, 1, 'the route uses the read-only identity path');

        // Live storage failures/malformed stored transcript data are retryable 503, never an empty 200 that Media
        // could misread as absence/stale captions (404).
        const OID = 'med_0123456789ABCDEFGHJKMNPQRS';
        const savedDb = { all: db.all, getTimelineByVod: db.getTimelineByVod, getVodAiState: db.getVodAiState };
        const ref = `legacy:${media.MEDIA_APP_ID}:vod:5`;
        media.transcriptAccess = async () => [{ allowed: true, object_id: OID, app_id: media.MEDIA_APP_ID, kind: 'vod', legacy_ref: ref }];
        media.getObjectV2 = async () => ({ id: OID });
        try {
            db.all = async () => [];
            db.getVodAiState = async () => null;
            db.getTimelineByVod = async () => { throw new Error('timeline storage down'); };
            let rr = await fetch(`${base}/api/chat-ai/vod-transcripts?ids=5`);
            assert.strictEqual(rr.status, 503, 'a timeline storage failure is 503, not an empty success');

            db.getTimelineByVod = async () => ({ not: 'rows' });
            rr = await fetch(`${base}/api/chat-ai/vod-transcripts?ids=5`);
            assert.strictEqual(rr.status, 503, 'malformed timeline rows are 503');

            db.getTimelineByVod = async () => [null];
            rr = await fetch(`${base}/api/chat-ai/vod-transcripts?ids=5`);
            assert.strictEqual(rr.status, 503, 'a malformed timeline row is 503');

            db.getTimelineByVod = async () => [];
            db.getVodAiState = async () => { throw new Error('ai state storage down'); };
            rr = await fetch(`${base}/api/chat-ai/vod-transcripts?ids=5`);
            assert.strictEqual(rr.status, 503, 'a stored-state storage failure is 503');

            db.getVodAiState = async () => ({ ai_transcript_json: '{not-json' });
            rr = await fetch(`${base}/api/chat-ai/vod-transcripts?ids=5`);
            assert.strictEqual(rr.status, 503, 'malformed stored transcript JSON is 503');

            db.getVodAiState = async () => ({ ai_transcript_json: '[null]' });
            rr = await fetch(`${base}/api/chat-ai/vod-transcripts?ids=5`);
            assert.strictEqual(rr.status, 503, 'a malformed stored segment is 503');

            db.getVodAiState = async () => ({ ai_transcript_json: '[{"start":0,"end":1,"text":5}]' });
            rr = await fetch(`${base}/api/chat-ai/vod-transcripts?ids=5`);
            assert.strictEqual(rr.status, 503, 'a non-text stored segment is 503');

            db.getVodAiState = async () => ({ ai_transcript_json: '[{"start":0,"end":1}]' });
            rr = await fetch(`${base}/api/chat-ai/vod-transcripts?ids=5`);
            assert.strictEqual(rr.status, 503, 'a stored speech segment without string text is 503');

            db.getVodAiState = async () => ({ ai_transcript_json: '[]', ai_overview_short: null });
            db.getTimelineByVod = async () => [];
            rr = await fetch(`${base}/api/chat-ai/vod-transcripts?ids=5`);
            assert.strictEqual(rr.status, 200, 'an explicit empty stored transcript is valid silence');
            const emptyBody = await rr.json();
            assert.deepStrictEqual(emptyBody.transcripts['5'].segments, []);

            db.getVodAiState = async () => ({ ai_transcript_json: null, ai_overview_short: null });
            db.getTimelineByVod = async () => [];
            rr = await fetch(`${base}/api/chat-ai/vod-transcripts?ids=5`);
            assert.strictEqual(rr.status, 200, 'a valid empty transcript still answers 200');
            const body = await rr.json();
            assert.deepStrictEqual(Object.keys(body.transcripts), ['5']);
        } finally {
            db.all = savedDb.all; db.getTimelineByVod = savedDb.getTimelineByVod; db.getVodAiState = savedDb.getVodAiState;
            media.transcriptAccess = async () => [];
            media.getObjectV2 = async () => null;
        }
    } finally {
        if (server) await new Promise((resolve) => server.close(resolve));
        media.transcriptAccess = priorAccess;
        media.getObjectV2 = priorObject;
        auth.optionalAuth = original.optionalAuth;
        auth.optionalAuthReadOnly = original.optionalAuthReadOnly;
    }
    console.log('vod transcript read identity: read-only linked-account lookup has no account writes and the route uses it');
})().catch((err) => { console.error(err.stack || err); process.exit(1); });

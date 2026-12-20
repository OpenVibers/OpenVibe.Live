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
        db.get = async (sql) => { statements.push(sql); return null; };
        assert.strictEqual(await auth.resolveNetworkUserReadOnly({ sub: '999', subject_id: subject }), null,
            'an unlinked person is not created by a read');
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
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api/chat-ai/vod-transcripts?ids=`);
        assert.strictEqual(response.status, 200);
        assert.strictEqual(optionalCalls, 0, 'the route does not invoke the mutating optionalAuth middleware');
        assert.strictEqual(readOnlyCalls, 1, 'the route uses the read-only identity path');
    } finally {
        if (server) await new Promise((resolve) => server.close(resolve));
        media.transcriptAccess = priorAccess;
        media.getObjectV2 = priorObject;
        auth.optionalAuth = original.optionalAuth;
        auth.optionalAuthReadOnly = original.optionalAuthReadOnly;
    }
    console.log('vod transcript read identity: read-only linked-account lookup has no account writes and the route uses it');
})().catch((err) => { console.error(err.stack || err); process.exit(1); });

'use strict';
/**
 * optionalAuthReadOnly follows main's verified-token rule (auth.verifiedNetworkToken, #1708): when it signs a request
 * in from a Network person token, that one verified token is the one a route may forward to Network as the person.
 * A banned person, a bad token, an API token or a second credential in the cookie never becomes it. Recording it
 * writes nothing: the read-only path still makes no database write. Exercised without a database boot.
 *
 *   node test/readonly-auth-verified-token.test.js
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const jwt = require('jsonwebtoken');

const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-live-ro-verified-'));
fs.writeFileSync(path.join(keyDir, 'network.pem'), keys.publicKey);
process.env.OV_NETWORK_PUBLIC_KEY = path.join(keyDir, 'network.pem');
process.env.OV_NETWORK_URL = 'https://openvibe.network';
process.env.NODE_ENV = 'test';

const sign = (claims) => jwt.sign({ role: 'user', ...claims }, keys.privateKey, { algorithm: 'RS256', issuer: 'https://openvibe.network', expiresIn: 600 });

(async () => {
    const auth = require('../server/auth/auth');
    const db = require('../server/db/database');
    assert.strictEqual(typeof auth.verifiedNetworkToken, 'function', 'main\'s verifiedNetworkToken is exported beside optionalAuthReadOnly');
    const original = { get: db.get, getUserById: db.getUserById, run: db.run, createUser: db.createUser, tx: db.tx, validateApiToken: db.validateApiToken };
    let writes = 0;
    const users = { 1001: { id: 7, username: 'alice', is_banned: 0 }, 1002: { id: 8, username: 'mallory', is_banned: 1 } };
    db.get = async (sql, args) => {
        if (/linked_accounts/.test(sql)) { const u = users[args[1]]; return u ? { user_id: u.id, subject_id: null, ambiguous: false } : null; }
        return null;
    };
    db.getUserById = async (id) => { const u = Object.values(users).find((x) => x.id === id); return u ? { ...u } : null; };
    db.run = async () => { writes++; throw new Error('read-only identity must not write'); };
    db.createUser = async () => { writes++; throw new Error('read-only identity must not create a user'); };
    db.tx = async () => { writes++; throw new Error('read-only identity must not open a write transaction'); };
    db.validateApiToken = async () => { writes++; throw new Error('read-only identity must not touch API-token last_used_at'); };
    const run = async (req) => {
        req.headers = req.headers || {};
        req.get = () => null;
        let nexted = false;
        await auth.optionalAuthReadOnly(req, {}, () => { nexted = true; });
        assert.ok(nexted, 'the read-only middleware always calls next');
        return req;
    };
    try {
        const alice = sign({ sub: '1001', username: 'alice' });
        const req = await run({ headers: { authorization: `Bearer ${alice}` } });
        assert.strictEqual(req.user && req.user.id, 7, 'a linked person is signed in read-only');
        assert.strictEqual(req.authSource, 'network');
        assert.strictEqual(auth.verifiedNetworkToken(req), alice, 'the verified person token is recorded for the request');

        // A header and a cookie that disagree: only the header token, the one verified, is recorded.
        const other = sign({ sub: '1001', username: 'alice', jti: 'second' });
        const both = await run({ headers: { authorization: `Bearer ${alice}`, cookie: `ov_token=${other}` }, cookies: { ov_token: other } });
        assert.strictEqual(auth.verifiedNetworkToken(both), alice, 'the cookie\'s second credential is never the recorded token');

        const banned = await run({ headers: { authorization: `Bearer ${sign({ sub: '1002', username: 'mallory' })}` } });
        assert.strictEqual(banned.user, undefined, 'a banned person is not signed in');
        assert.strictEqual(auth.verifiedNetworkToken(banned), null, 'a banned person\'s token is not recorded');

        const unlinked = await run({ headers: { authorization: `Bearer ${sign({ sub: '1003', username: 'nobody' })}` } });
        assert.strictEqual(auth.verifiedNetworkToken(unlinked), null, 'an unlinked person\'s token is not recorded');

        const forged = jwt.sign({ sub: '1001', role: 'user' }, crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey, { algorithm: 'RS256', issuer: 'https://openvibe.network', expiresIn: 600 });
        const bad = await run({ headers: { authorization: `Bearer ${forged}` } });
        assert.strictEqual(bad.user, undefined);
        assert.strictEqual(auth.verifiedNetworkToken(bad), null, 'a token that fails verification is not recorded');

        const api = await run({ headers: { authorization: 'Bearer hbt_readonly_test_token' } });
        assert.strictEqual(auth.verifiedNetworkToken(api), null, 'an API token is never a Network token');

        assert.strictEqual(auth.verifiedNetworkToken(await run({})), null, 'an anonymous request records nothing');
        assert.strictEqual(writes, 0, 'recording the verified token makes no database write');
    } finally {
        Object.assign(db, original);
    }
    console.log('optionalAuthReadOnly: records the verified Network token, nothing else, with no writes');
    process.exit(0);
})().catch((err) => { console.error(err.stack || err); process.exit(1); });

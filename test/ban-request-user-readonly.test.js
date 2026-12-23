'use strict';
/**
 * The real Live ban middleware (server/index.js) resolves a request's person or API token read-only:
 * GET and HEAD with an ov_banned cookie never create/link/update a local account or touch an API
 * token's last_used_at. The read-only identity checks also preserve a banned row and refuse an
 * incoming token subject already held by another linked account.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/ban-request-user-readonly.test.js
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

// The booted server/index.js loads a fresh copy of server/db/database.js; only the shared test database preload
// (test/run.js) makes it see the rows seeded here. Started bare (`node test/<file>`), run again under that preload
// instead of seeding the checkout's own data/ and booting against a second, empty database.
if (!globalThis.__ovLiveTestDb && process.env.OV_BAN_RO_PRELOADED !== '1') {
    const { spawnSync } = require('child_process');
    const { pathToFileURL } = require('url');
    const preload = pathToFileURL(path.join(__dirname, 'helpers', 'pg-preload.mjs')).href;
    const r = spawnSync(process.execPath, ['--import', preload, __filename], {
        stdio: 'inherit', env: { ...process.env, OV_BAN_RO_PRELOADED: '1' },
    });
    process.exit(r.status == null ? 1 : r.status);
}
assert.ok(globalThis.__ovLiveTestDb, 'runs on the migrated Live test database (test/helpers/pg-preload.mjs)');

const db = require('../server/db/database');

function freePort() {
    return new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
}

(async () => {
    await db.initDb();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-ban-ro-'));
    const DATA_DIR = path.join(tmp, 'data');
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pemPath = path.join(tmp, 'network-public.pem');
    fs.writeFileSync(pemPath, publicKey.export({ type: 'spki', format: 'pem' }));
    const ISSUER = 'https://network.ban-readonly.test';
    const makeUser = async (username) => Number((await db.createUser({
        username, email: `${username}@example.test`, password_hash: 'x', display_name: username,
        stream_key: crypto.randomBytes(16).toString('hex'),
    })).lastInsertRowid);

    const alice = await makeUser('ban_ro_alice');
    const bob = await makeUser('ban_ro_bob');
    const bannedUser = await makeUser('ban_ro_banned');
    const subjectAlice = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
    const subjectBob = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPR';
    const subjectBanned = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPS';
    await db.run("INSERT INTO linked_accounts (user_id, service, service_user_id, service_username) VALUES (?, 'network', '1001', 'ban_ro_alice')", [alice]);
    await db.run("INSERT INTO linked_accounts (user_id, service, service_user_id, service_username, subject_id) VALUES (?, 'network', '1002', 'ban_ro_bob', ?)", [bob, subjectBob]);
    await db.run("UPDATE users SET is_banned = 1, ban_reason = 'test ban' WHERE id = ?", [bannedUser]);
    await db.run("INSERT INTO linked_accounts (user_id, service, service_user_id, service_username, subject_id) VALUES (?, 'network', '1003', 'ban_ro_banned', ?)", [bannedUser, subjectBanned]);
    const api = await db.createApiToken(alice, 'ban-ro-api', ['read']);

    const port = await freePort();
    Object.assign(process.env, {
        NODE_ENV: 'test', LIVE_DRILL: '1', DATA_DIR, HOST: '127.0.0.1', PORT: String(port),
        BASE_URL: `http://127.0.0.1:${port}`, OV_NETWORK_PUBLIC_KEY: pemPath, OV_NETWORK_URL: ISSUER,
        OV_NETWORK_INTERNAL_URL: ISSUER,
    });
    delete process.env.LISTEN_FDS;
    let app = null, booted = null;
    const realCreate = http.createServer;
    http.createServer = function (...args) {
        const handler = args.find((x) => typeof x === 'function' && typeof x.handle === 'function' && typeof x.set === 'function');
        if (handler) app = handler;
        const server = realCreate.apply(this, args);
        booted = server;
        return server;
    };
    const serverDir = path.resolve(__dirname, '../server') + path.sep;
    for (const key of Object.keys(require.cache)) if (key.startsWith(serverDir)) delete require.cache[key];
    try {
        require('../server/index.js');
    } finally {
        http.createServer = realCreate;
    }
    assert.ok(app && booted, 'server/index.js booted its HTTP app');

    const base = `http://127.0.0.1:${port}`;
    const request = (method, p, headers = {}) => new Promise((resolve, reject) => {
        const req = http.request(base + p, { method, headers }, (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', (c) => { text += c; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
        });
        req.on('error', reject);
        req.end();
    });
    let ready = null;
    for (let i = 0; i < 200; i++) {
        try { ready = await request('GET', '/api/ready'); if (ready.status === 200) break; } catch { /* not listening yet */ }
        await new Promise((r) => setTimeout(r, 100));
    }
    assert.strictEqual(ready && ready.status, 200, `drill server ready (${ready && ready.text})`);

    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
        sub: '1001', subject_id: subjectAlice, username: 'ban_ro_alice', role: 'user', iss: ISSUER, iat: now, exp: now + 600,
    })}`;
    const personToken = `${unsigned}.${crypto.sign('RSA-SHA256', Buffer.from(unsigned), privateKey).toString('base64url')}`;

    const auth = require('../server/auth/auth');
    // Point 1: a banned local row is preserved for the callers that must enforce the ban themselves.
    const bannedRow = await auth.resolveNetworkUserReadOnly({ sub: '1003', subject_id: subjectBanned });
    assert.ok(bannedRow && bannedRow.id === bannedUser && bannedRow.is_banned === 1, 'read-only lookup preserves a banned row');
    // Point 2: a null stored subject cannot let the token claim another linked account's subject.
    const conflict = await auth.resolveNetworkUserReadOnly({ sub: '1001', subject_id: subjectBob });
    assert.strictEqual(conflict, null, 'a token subject already held by another linked account is refused');

    try {
        // Through the real ban middleware: a sticky ov_banned cookie makes it resolve the caller via banRequestUser.
        for (const method of ['GET', 'HEAD']) {
            await db.run('UPDATE linked_accounts SET subject_id = NULL WHERE user_id = ?', [alice]);
            const person = await request(method, '/api/ready', { cookie: 'ov_banned=1', authorization: `Bearer ${personToken}` });
            assert.strictEqual(person.status, 403, `${method} person request passes through banRequestUser (403)`);
            const row = await db.get('SELECT subject_id FROM linked_accounts WHERE user_id = ?', [alice]);
            assert.strictEqual(row.subject_id, null, `${method} person token must not backfill/link the local account`);

            await db.run('UPDATE api_tokens SET last_used_at = NULL WHERE id = ?', [api.id]);
            const apiReq = await request(method, '/api/ready', { cookie: 'ov_banned=1', authorization: `Bearer ${api.token}` });
            assert.strictEqual(apiReq.status, 403, `${method} API token request passes through banRequestUser (403)`);
            const tokenRow = await db.get('SELECT last_used_at FROM api_tokens WHERE id = ?', [api.id]);
            assert.strictEqual(tokenRow.last_used_at, null, `${method} API token read must not update last_used_at`);
        }
    } finally {
        await new Promise((resolve) => { try { booted.close(() => resolve()); } catch { resolve(); } });
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
    }
    console.log('ban request user read-only: GET and HEAD through the ban middleware do not write accounts or last_used_at');
    process.exit(0);
})().catch((err) => { console.error(err.stack || err); process.exit(1); });

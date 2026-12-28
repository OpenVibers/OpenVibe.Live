'use strict';
/**
 * The ban page's Continue lifts only the banned person's own ban, and answers ok only when nothing bans the visitor
 * after it.
 *
 * It used to take the account named on this network's ban whenever the visitor was not a banned account, so someone
 * else on that network (signed in as another account, or signed out) lifted that person's ban everywhere. And a
 * network ban in nobody's name answered ok with nothing lifted, so the page played "the ban is lifted" and the next
 * page was the ban screen again.
 *
 * Runs the real Continue handler of the booted app on the test database; only Chat's moderation log is stubbed.
 *
 *   node test/banned-continue-own-ban.test.js
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const crawl = require('./security-crawl');

const IP = '127.0.0.1';

/** POST /banned/continue through the app's own handler (the drill instance refuses POSTs before any route). */
function continueCaller(app) {
    const layer = app._router.stack.find((l) => l.route && l.route.path === '/banned/continue' && l.route.methods.post);
    assert.ok(layer, 'POST /banned/continue is a route of the app');
    const handle = layer.route.stack[layer.route.stack.length - 1].handle;
    return ({ cookies = {}, headers = {} } = {}) => new Promise((resolve) => {
        const out = { status: 200, headers: {}, cleared: [] };
        const timer = setTimeout(() => resolve({ ...out, timedOut: true }), 8000);
        const req = { method: 'POST', path: '/banned/continue', url: '/banned/continue', originalUrl: '/banned/continue', ip: IP, headers, cookies, query: {}, get: () => undefined, header: () => undefined };
        const res = {
            headersSent: false,
            status(code) { out.status = code; return res; },
            set(h, v) { if (typeof h === 'string') out.headers[h.toLowerCase()] = String(v); else for (const [k, x] of Object.entries(h)) out.headers[k.toLowerCase()] = String(x); return res; },
            type() { return res; },
            clearCookie(name) { out.cleared.push(name); return res; },
            cookie() { return res; },
            json(body) { res.headersSent = true; clearTimeout(timer); resolve({ ...out, body }); return res; },
            send(text) { res.headersSent = true; clearTimeout(timer); resolve({ ...out, body: String(text) }); return res; },
        };
        Promise.resolve(handle(req, res, (err) => res.status(500).send(String(err)))).catch((err) => res.status(500).send(String(err)));
    });
}

async function run() {
    const temp = crawl.tempEnv('banned-continue-own-ban');
    try {
        const keys = crawl.networkKeys(temp);
        const server = await crawl.boot(temp, keys.env);
        const press = continueCaller(server.app);
        const db = require('../server/db/database');
        const config = require('../server/config');
        const logged = [];
        require('../server/chat/chat-delivery').logModeration = async (entry) => { logged.push(entry); };

        const tag = Date.now().toString(36).slice(-6);
        const ulid = require('openvibe-contracts').ids.ulid;
        const mk = async (name, role = 'user') => {
            const id = Number((await db.run("INSERT INTO users (username, display_name, password_hash, role) VALUES (?, ?, '$sso$', ?) RETURNING id", [`${name}${tag}`, name, role])).lastInsertRowid);
            await db.run("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (?, 'network', ?, ?)", [id, `n${id}${tag}`, `usr_${ulid()}`]);
            return id;
        };
        const banned = await mk('Banned'), neighbour = await mk('Neighbour'), owner = await mk('Owner', 'admin');
        const bearer = (id) => ({ authorization: `Bearer ${keys.sign({ sub: `n${id}${tag}`, id: `n${id}${tag}`, username: `u${id}` })}` });
        const uidCookie = (id) => `${id}.${crypto.createHmac('sha256', String(config.jwt && config.jwt.secret || '')).update(`ban:${id}`).digest('base64url')}`;
        const sticky = { ov_banned: '1', ov_banned_name: 'Banned' };

        const banPerson = async () => {
            await db.run("UPDATE users SET is_banned = 1, ban_reason = 'rude' WHERE id = ?", [banned]);
            await db.run('DELETE FROM bans WHERE user_id = ?', [banned]);
            await db.run("INSERT INTO bans (user_id, reason) VALUES (?, 'rude')", [banned]);
            await db.run("INSERT INTO bans (user_id, ip_address, reason) VALUES (?, ?, 'rude (IP of banned)')", [banned, IP]);
            db.invalidateIpBanCache();
        };
        const stillBanned = async (label) => {
            const u = await db.getUserById(banned);
            assert.equal(Number(u.is_banned), 1, `${label}: the banned account stays banned`);
            const rows = await db.all('SELECT id FROM bans WHERE user_id = ?', [banned]);
            assert.equal(rows.length, 2, `${label}: both of their ban rows stay`);
        };
        const freed = async (label) => {
            const u = await db.getUserById(banned);
            assert.equal(Number(u.is_banned), 0, `${label}: the account is no longer banned`);
            assert.equal((await db.all('SELECT id FROM bans WHERE user_id = ?', [banned])).length, 0, `${label}: their ban rows are gone`);
        };
        const stays = (r, label, { signIn }) => {
            assert.equal(r.status, 403, `${label}: answers 403 (got ${r.status} ${JSON.stringify(r.body)})`);
            assert.equal(r.body.ok, false, `${label}: not ok, so the page never plays "the ban is lifted"`);
            assert.equal(r.body.stays, true, `${label}: says the ban stays`);
            assert.equal(r.body.signIn, signIn, `${label}: ${signIn ? 'offers' : 'does not offer'} sign-in`);
            assert.ok(r.body.error, `${label}: says why`);
        };

        // Someone else on the banned person's network, signed in as their own account: nothing is lifted.
        await banPerson();
        stays(await press({ cookies: sticky, headers: bearer(neighbour) }), 'another account on the network', { signIn: false });
        await stillBanned('another account on the network');

        // Signed out with no sign of who they are: nothing is lifted, and they are asked to sign in.
        stays(await press({ cookies: sticky }), 'signed out on the network', { signIn: true });
        await stillBanned('signed out on the network');
        assert.equal(logged.length, 0, 'nothing was lifted, so nothing is logged');

        // The banned person, signed in: their ban is lifted everywhere, as before.
        let r = await press({ cookies: sticky, headers: bearer(banned) });
        assert.equal(r.status, 200, `the banned person signed in: ${r.status} ${JSON.stringify(r.body)}`);
        assert.deepEqual(r.body, { ok: true, name: 'Banned', lifted: 2 });
        assert.ok(r.cleared.includes('ov_banned'), 'the sticky cookie is cleared');
        await freed('the banned person signed in');

        // The banned person signed out, on the browser that saw the ban page while signed in: lifted, as before.
        await banPerson();
        r = await press({ cookies: { ...sticky, ov_banned_uid: uidCookie(banned) } });
        assert.equal(r.status, 200, `the banned person's browser: ${r.status} ${JSON.stringify(r.body)}`);
        assert.equal(r.body.ok, true);
        await freed('the banned person\'s browser');

        // A network ban in nobody's name: Continue says it stays instead of "lifted".
        await db.run("INSERT INTO bans (ip_address, reason) VALUES (?, 'network')", [IP]);
        db.invalidateIpBanCache();
        stays(await press({ cookies: sticky }), 'a network-only ban, signed out', { signIn: false });
        stays(await press({ cookies: sticky, headers: bearer(neighbour) }), 'a network-only ban, signed in', { signIn: false });

        // The banned person lifts their own ban on that network: their account is free, and the page is told the
        // network's own ban still stands.
        await banPerson();
        r = await press({ cookies: sticky, headers: bearer(banned) });
        stays(r, 'own ban lifted, network ban stays', { signIn: false });
        assert.equal(r.body.lifted, 2, 'their own rows were lifted');
        assert.equal(r.body.name, 'Banned');
        await freed('own ban lifted, network ban stays');

        // Staff who pass network bans are let through, as before.
        r = await press({ cookies: sticky, headers: bearer(owner) });
        assert.equal(r.status, 200, `staff on a banned network: ${r.status} ${JSON.stringify(r.body)}`);
        assert.equal(r.body.ok, true);

        // No ban at all: a stray cookie is still cleared with ok.
        await db.run('DELETE FROM bans WHERE ip_address = ?', [IP]);
        db.invalidateIpBanCache();
        r = await press({ cookies: sticky });
        assert.deepEqual(r.body, { ok: true, name: null, lifted: 0 });
        console.log('Continue lifts only the banned person\'s own ban: checks passed');
    } finally {
        temp.cleanup();
    }
}

run().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });

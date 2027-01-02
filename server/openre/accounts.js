'use strict';
/**
 * Your accounts, connected once (the Go live panel's Restreams part, public/js/broadcast-workspace.js _glOneDraw):
 * the person's Twitch, Kick and YouTube on OpenRestream (its GET /api/v1/accounts, switched by OPENRE_ACCOUNTS there),
 * read by Live's server in the person's name (X-OV-Subject), never a token.
 *
 * accountsOf(userId) → null when there is nothing to show: OpenRestream is not configured here, the person's restreams
 * still run on Live (restream-by.js: a connection there would change nothing for them), the person has no Network
 * subject, or OpenRestream has connected accounts switched off (it answers 404). Else one row a platform, without the
 * ones that are neither connected nor can be (that platform's sign-in is not set up there):
 *   { platform, name, state: connected | connect_again | not_connected, login, message, can, connect_url }
 * A platform Live already has a connection for (platform-oauth.js) is never asked to connect: until OpenRestream has it
 * too (its scripts/accounts-from-live.js brings Live's connections over) it reads connected, `from: 'live'`.
 * connect_url is OpenRestream's own, taken only when it is an http(s) address of /accounts/<platform>/connect: the page
 * adds ?for= and ?next= (back to this tab).
 */
const client = require('./openre-client');
const db = require('../db/database');

const PLATFORMS = ['twitch', 'kick', 'youtube'];
const NAMES = { twitch: 'Twitch', kick: 'Kick', youtube: 'YouTube' };
const STATES = ['connected', 'connect_again', 'not_connected'];
const PURPOSES = ['chat', 'read', 'video', 'moderate', 'channel'];
const text = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

function connectUrl(raw, platform) {
    try {
        const u = new URL(String(raw || ''));
        if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password) return null;
        if (u.pathname !== `/accounts/${platform}/connect`) return null;
        u.search = '';
        u.hash = '';
        return u.toString();
    } catch { return null; }
}

async function accountsOf(userId) {
    if (!client.enabled()) return null;
    if (await require('./restream-by').restreamBy(userId) !== 'openre') return null;
    const subject = await require('../auth/identity-sync').subjectOf(userId);
    if (!subject) return null;
    let answer;
    try {
        answer = await client.request('GET', '/api/v1/accounts', { subject });
    } catch (err) {
        if (err.status === 404) return null;   // OPENRE_ACCOUNTS off there: the part is absent
        throw err;
    }
    const theirs = Array.isArray(answer && answer.accounts) ? answer.accounts : [];
    const rows = [];
    for (const platform of PLATFORMS) {
        const a = theirs.find((x) => x && x.platform === platform) || {};
        const row = {
            platform, name: NAMES[platform],
            state: STATES.includes(a.state) ? a.state : 'not_connected',
            login: text(a.login, 80) || text(a.name, 80),
            message: a.state === 'connect_again' ? text(a.message, 300) : null,
            can: Array.isArray(a.can) ? a.can.filter((p) => PURPOSES.includes(p)) : [],
            connect_url: connectUrl(a.connect_url, platform),
        };
        if (row.state === 'not_connected') {
            const mine = await db.getPlatformConnection(userId, platform);
            if (mine) Object.assign(row, { state: 'connected', login: text(mine.platform_username, 80), from: 'live' });
        }
        if (row.state !== 'not_connected' || row.connect_url) rows.push(row);
    }
    return rows.length ? rows : null;
}

/**
 * A place without a key (the add form): true when this person's restreams go through OpenRestream and their account of
 * this platform is connected there with the `video` right, so its OPENRE_ACCOUNT_KEYS fills the key at go-live. A
 * connection only Live has (`from: 'live'`) gives OpenRestream no key, and OpenRestream away is not connected.
 */
async function givesKey(userId, platform) {
    if (!PLATFORMS.includes(platform)) return false;
    const rows = await accountsOf(userId).catch(() => null);
    const a = (rows || []).find((x) => x.platform === platform);
    return !!a && a.state === 'connected' && !a.from && a.can.includes('video');
}

/**
 * Disconnect (the panel's question first): OpenRestream forgets the person's account of this platform
 * (DELETE /api/v1/accounts/:platform, in their name), then the rows as they are now: { accounts, removed }. accounts is
 * null when that read fails: the account is gone all the same. A connection only Live has is not OpenRestream's to
 * forget; it stays, and reads connected (`from: 'live'`). Refused: { status: 404 } while the part is not there.
 */
async function disconnect(userId, platform) {
    const off = () => Object.assign(new Error('Your accounts are not on right now.'), { status: 404, code: 'accounts.off' });
    if (!PLATFORMS.includes(platform) || !client.enabled()) throw off();
    if (await require('./restream-by').restreamBy(userId) !== 'openre') throw off();
    const subject = await require('../auth/identity-sync').subjectOf(userId);
    if (!subject) throw off();
    try {
        await client.request('DELETE', `/api/v1/accounts/${platform}`, { subject });
    } catch (err) {
        if (err.status === 404) throw off();
        throw err;
    }
    return { accounts: await accountsOf(userId).catch(() => null), removed: true };
}

module.exports = { accountsOf, givesKey, connectUrl, disconnect, PLATFORMS, NAMES };

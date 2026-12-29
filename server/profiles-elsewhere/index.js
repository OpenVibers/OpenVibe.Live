'use strict';
/**
 * Your page on other sites. Each site is one small file here with the same interface:
 *   fields()                    what the site takes, each with its rules (length, tags, attributes, characters, hosts)
 *   check(field, value)         [{ at, words }]: the problems in plain words and where they are, or []
 *   read(connection)            the page as it is there now
 *   write(connection, changes, before)  [{ field, words }]: what the site refused, in its words, or []
 *   account(connection), pageKey(connection), connection(userId, slotId)
 * What every site shares is here:
 *  - only the slot's owner reads or writes its page;
 *  - one write at a time per account there (two slots on one RobotStreamer account write the same account);
 *  - read, change only what differs, write back, read again and compare; nothing is written when nothing differs;
 *  - a refused field is an error in the site's own words;
 *  - the last five versions of each field are kept (in memory) so a change can be taken back;
 *  - at most one save a minute per account; the title mirror is outside it (every new title reaches the robot, as before);
 *  - a field that needs a scope the link was not given is refused before any call (needsScope), so a link keeps
 *    working without it until the person switches that field on;
 *  - tokens stay on the server: answers carry the fields only, and an error never names a token.
 */
const SITES = {
    robotstreamer: require('./robotstreamer'),
    twitch: require('./twitch'), youtube: require('./youtube'), kick: require('./kick'),
};
const { hasScope } = require('./linked');
const KEEP = 5;
const GAP_MS = 60000;
const tails = new Map();      // account → the end of its queue of writes
const lastWrite = new Map();  // account → when it was last written
const kept = new Map();       // pageKey|field → the values before the last changes, newest first
let clock = () => Date.now();

class PageError extends Error {
    constructor(message, status, extra = {}) { super(message); this.status = status; Object.assign(this, extra); }
}

function siteOf(name) {
    if (!Object.hasOwn(SITES, name)) throw new PageError('We do not know that site.', 404);
    return SITES[name];
}

async function ownConnection(site, userId, slotId) {
    const db = require('../db/database');
    const id = Number(slotId);
    const slot = Number.isSafeInteger(id) && id > 0 ? await db.getManagedStreamById(id) : null;
    if (!slot || !userId || Number(slot.user_id) !== Number(userId)) throw new PageError('This is not your stream slot.', 403);
    const connection = await site.connection(slot.user_id, slot.id);
    if (!connection?.token) throw new PageError(`${site.label} is not connected on this slot.`, 409);
    return connection;
}

function oneAtATime(key, fn) {
    const run = (tails.get(key) || Promise.resolve()).then(fn);
    const tail = run.catch(() => {});
    tails.set(key, tail);
    tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
    return run;
}

const same = (site, field, a, b) => (site.same ? site.same(field, a, b) : a === b);
const shown = (site, page) => Object.fromEntries(Object.keys(site.fields()).map(k => [k, page[k] ?? '']));
const keptOf = (site, connection, field) => kept.get(`${site.pageKey(connection)}|${field}`) || [];
// Whatever a site or the network says goes out with any token in it cut.
const clean = (err, connection) => connection?.token ? String(err?.message || err).split(connection.token).join('…') : String(err?.message || err);

async function writeChanges(site, connection, changes, { source = 'owner', throttle = true, remember = true } = {}) {
    const rules = site.fields();
    const problems = [];
    for (const [field, value] of Object.entries(changes || {})) {
        if (!Object.hasOwn(rules, field)) throw new PageError(`${site.label} takes no ${field} from here.`, 400);
        if (rules[field].ownerTypedOnly && source !== 'owner') throw new PageError(`Only what you type yourself goes into your ${site.label} ${field}.`, 403);
        for (const p of site.check(field, value)) problems.push({ field, ...p });
    }
    if (problems.length) throw new PageError(problems[0].words, 400, { problems });
    const missing = Object.keys(changes).find(f => rules[f].scope && !hasScope(connection, rules[f].scope));
    if (missing) {
        throw new PageError(`${site.label} needs one more permission for your ${(rules[missing].label || missing).toLowerCase()}. Link ${site.label} again to give it.`, 403, { needsScope: rules[missing].scope });
    }
    const account = site.account(connection);
    if (!account) throw new PageError(`${site.label} is not connected on this slot.`, 409);
    return oneAtATime(account, async () => {
        try {
            const before = await site.read(connection);
            const diff = Object.fromEntries(Object.entries(changes).filter(([k, v]) => !same(site, k, v, before[k])));
            if (!Object.keys(diff).length) return { changed: false, page: shown(site, before) };
            const wait = (lastWrite.get(account) || 0) + GAP_MS - clock();
            if (throttle && wait > 0) {
                const s = Math.ceil(wait / 1000);
                throw new PageError(`One save a minute on ${site.label}. Try again in ${s} seconds.`, 429, { retryAfter: s });
            }
            if (throttle) lastWrite.set(account, clock());
            const refused = await site.write(connection, diff, before);
            if (refused.length) throw new PageError(`${site.label} refused it: ${refused[0].words}`, 422, { refused });
            const after = await site.read(connection);
            const lost = Object.keys(diff).filter(k => !same(site, k, after[k], diff[k]));
            if (lost.length) throw new PageError(`${site.label} did not keep your ${lost.join(' and ')}.`, 502, { lost });
            if (remember) {
                for (const k of Object.keys(diff)) {
                    kept.set(`${site.pageKey(connection)}|${k}`, [before[k], ...keptOf(site, connection, k)].slice(0, KEEP));
                }
            }
            return { changed: true, page: shown(site, after) };
        } catch (err) {
            if (err instanceof PageError) throw err;
            throw new PageError(clean(err, connection), Number.isInteger(err?.status) ? err.status : 502, err?.code ? { code: err.code } : {});
        }
    });
}

/** The slot's page there, for its owner: { site, fields, page, versions }. */
async function read({ site: name, userId, slotId }) {
    const site = siteOf(name);
    const connection = await ownConnection(site, userId, slotId);
    let page;
    try { page = await site.read(connection); } catch (err) { throw new PageError(clean(err, connection), err?.status || 502); }
    const versions = Object.fromEntries(Object.keys(site.fields()).map(k => [k, keptOf(site, connection, k).length]));
    return { site: site.label, fields: site.fields(), page: shown(site, page), versions };
}

/** The owner's own typing, saved: { changed, page }. */
async function save({ site: name, userId, slotId, changes }) {
    const site = siteOf(name);
    return writeChanges(site, await ownConnection(site, userId, slotId), changes);
}

/** Back to the version before the last change of one field. */
async function takeBack({ site: name, userId, slotId, field }) {
    const site = siteOf(name);
    const connection = await ownConnection(site, userId, slotId);
    const list = keptOf(site, connection, field);
    if (!list.length) throw new PageError('There is nothing to take back.', 409);
    const out = await writeChanges(site, connection, { [field]: list[0] }, { remember: false });
    kept.set(`${site.pageKey(connection)}|${field}`, list.slice(1));
    return out;
}

/** A stream title, mirrored to the page's name (never to anything drawn as HTML), as often as titles change. */
async function mirrorTitle(name, connection, title) {
    return writeChanges(siteOf(name), connection, { name: title }, { source: 'title', throttle: false });
}

/**
 * A title the streamer saved on OpenVibe, to each other site switched on for the slot (restream_destinations
 * keep_title, off to begin with). Each site alone: its result is written on its own row (page_error, null when it
 * took it), and one failing stops no other. RobotStreamer is not in this list: syncRobotName mirrors it as before.
 * → [{ platform, destination_id, error }]
 */
const titleTurn = new Map();   // slot → the newest keepTitle call: an older one still looking up its link stands down
async function keepTitle(slot, title) {
    const db = require('../db/database');
    const text = String(title || '').trim();
    if (!slot?.id || !slot.user_id || !text) return [];
    const turn = (titleTurn.get(slot.id) || 0) + 1;
    titleTurn.set(slot.id, turn);
    const rows = (await db.getRestreamDestinationsForSlot(slot.user_id, slot.id) || [])
        .filter(d => Number(d.keep_title) === 1 && d.connection_id != null && d.platform !== 'robotstreamer' && Object.hasOwn(SITES, d.platform));
    return Promise.all(rows.map(async (d) => {
        const site = SITES[d.platform];
        let error = null;
        try {
            const connection = await site.connection(slot.user_id, slot.id);
            if (!connection?.token) throw new PageError(`${site.label} is not linked on this slot any more. Link it again.`, 409);
            const max = site.fields().name.max;
            // Checked in the same turn writeChanges joins the account's queue: a newer title is always written last.
            if (titleTurn.get(slot.id) !== turn) return { platform: d.platform, destination_id: d.id, error: null, skipped: 'newer' };
            await writeChanges(site, connection, { name: max ? [...text].slice(0, max).join('').trim() : text }, { source: 'title', throttle: false });
        } catch (err) {
            // No YouTube broadcast yet is not a failure: going live makes one with the slot's title.
            if (err?.code !== 'no-broadcast') error = String(err?.message || err).slice(0, 300);
        }
        try { await db.setRestreamDestinationPageError(d.id, error); } catch { /* the row shows the last one */ }
        return { platform: d.platform, destination_id: d.id, error };
    }));
}

module.exports = { read, save, takeBack, mirrorTitle, keepTitle, PageError, GAP_MS, sites: SITES, _setClock: (fn) => { clock = fn; } };

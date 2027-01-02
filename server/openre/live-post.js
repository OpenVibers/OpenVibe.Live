'use strict';
/**
 * Post when I go live (the Go live panel's Restreams part, public/js/broadcast-workspace.js _glPostRender): the person's
 * Mastodon, Bluesky and Nostr on OpenRestream (its /api/v1/live-post, switched by OPENRE_LIVE_POST there), read and
 * changed by Live's server in the person's name (X-OV-Subject) as accounts.js does. Never a token: OpenRestream's answer
 * carries none, and only the fields below are passed on.
 *
 *   placesOf(userId)        → null while there is nothing to show (OpenRestream not configured here, the person's
 *                             restreams on Live, no subject, OPENRE_LIVE_POST off there: 404), else
 *                             { places: [{ place, name, state, handle, on, words, at_end, at_end_choices, message, connect, last }] }
 *   set(userId, place, b)   PUT /api/v1/live-post/:place { on, words?, at_end? }, then placesOf again
 *   nostr(userId, bunker)   POST /api/v1/live-post/nostr { bunker }, then placesOf again
 *   remove(userId, place)   DELETE /api/v1/live-post/:place (it forgets the place, and signs out there), then placesOf
 * When that second read fails, the change is there all the same: they answer SAVED (the route says { saved: true }), never
 * the read's "Nothing changed", and the page keeps what the person chose.
 * connect: { url, asks: 'server' | 'handle' } for Mastodon and Bluesky (OpenRestream's own /live-post/<place>/connect, the
 * page adds ?server= or ?handle= and &next=), { bunker: true } for Nostr (the page posts the address here).
 * A refusal is a LivePostError with a status and plain words.
 */
const client = require('./openre-client');

const PLACES = ['mastodon', 'bluesky', 'nostr'];
const NAMES = { mastodon: 'Mastodon', bluesky: 'Bluesky', nostr: 'Nostr' };
const AT_END = ['edit', 'delete', 'keep'];
const STATES = ['connected', 'connect_again', 'not_connected'];
const WORDS_MAX = 250;
const text = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

class LivePostError extends Error {
    constructor(status, message, code = null) { super(message); this.status = status; this.code = code; }
}

function https(raw, path) {
    try {
        const u = new URL(String(raw || ''));
        if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password) return null;
        if (path && u.pathname !== path) return null;
        if (path) { u.search = ''; u.hash = ''; }
        return u.toString();
    } catch { return null; }
}

async function subjectOf(userId) {
    if (!client.enabled()) return null;
    if (await require('./restream-by').restreamBy(userId) !== 'openre') return null;
    return (await require('../auth/identity-sync').subjectOf(userId)) || null;
}

/** OpenRestream's answer, or a LivePostError the person can read. */
async function ask(method, path, body, subject) {
    try {
        return await client.request(method, path, { body, subject });
    } catch (err) {
        if (err.status === 404) throw new LivePostError(404, 'Posting when you go live is not on right now.', 'live_post.off');
        if (err.status === 409 || (err.status === 400 && err.code === 'openre.not_connected')) {
            throw new LivePostError(409, (err.status === 400 && err.message) || 'Connect it first, then switch it on.', 'live_post.not_connected');
        }
        if (err.status === 400) throw new LivePostError(400, 'That was not saved: check what you typed.', 'live_post.invalid');
        throw new LivePostError(502, 'Your posting settings could not be reached right now. Nothing changed. Try again soon.', 'live_post.away');
    }
}

function view(p, recent) {
    const place = p.place;
    const choices = (Array.isArray(p.at_end_choices) ? p.at_end_choices : []).filter((c) => AT_END.includes(c));
    const c = p.connect || {};
    const last = (recent || []).find((r) => r && r.place === place) || null;
    return {
        place, name: NAMES[place],
        state: STATES.includes(p.state) ? p.state : 'not_connected',
        handle: text(p.handle, 120) || text(p.name, 120),
        on: p.state === 'connected' && p.on === true,
        words: text(p.words, WORDS_MAX),
        at_end: choices.includes(p.at_end) ? p.at_end : choices[0] || null,
        at_end_choices: choices,
        message: p.state === 'connect_again' ? text(p.message, 300) : null,
        connect: place === 'nostr' ? { bunker: true }
            : (https(c.url, `/live-post/${place}/connect`) ? { url: https(c.url, `/live-post/${place}/connect`), asks: place === 'mastodon' ? 'server' : 'handle' } : null),
        last: last ? { state: text(last.state, 20), url: https(last.url), message: text(last.message, 300), at: text(last.at, 40) } : null,
    };
}

async function placesOf(userId) {
    const subject = await subjectOf(userId);
    if (!subject) return null;
    let answer;
    try {
        answer = await ask('GET', '/api/v1/live-post', undefined, subject);
    } catch (err) {
        if (err.code === 'live_post.off') return null;   // OPENRE_LIVE_POST off there: no row at all
        throw err;
    }
    const theirs = Array.isArray(answer && answer.places) ? answer.places : [];
    const places = PLACES.map((place) => theirs.find((p) => p && p.place === place)).filter(Boolean)
        .map((p) => view(p, Array.isArray(answer.recent) ? answer.recent : []));
    return places.length ? { places } : null;
}

/** A change OpenRestream took whose fresh read did not come back. */
const SAVED = Object.freeze({ saved: true });

/** What the places have now, after a change OpenRestream took: SAVED when that read fails, for the change stands. */
async function after(userId) {
    try {
        return await placesOf(userId);
    } catch (err) {
        console.warn(`[OpenRe.Stream] live post saved, not read again for user ${userId}: ${err.message}`);
        return SAVED;
    }
}

async function mine(userId) {
    const subject = await subjectOf(userId);
    if (!subject) throw new LivePostError(404, 'Posting when you go live is not on right now.', 'live_post.off');
    return subject;
}

async function set(userId, place, b = {}) {
    if (!PLACES.includes(place)) throw new LivePostError(404, 'No such place.');
    if (typeof b.on !== 'boolean') throw new LivePostError(400, 'Switch it on or off.');
    const body = { on: b.on };
    if (b.words !== undefined) {
        if (b.words !== null && typeof b.words !== 'string') throw new LivePostError(400, 'Words are text.');
        if ([...String(b.words || '')].length > WORDS_MAX) throw new LivePostError(400, `At most ${WORDS_MAX} characters.`);
        body.words = b.words || '';
    }
    if (b.at_end !== undefined) {
        if (!AT_END.includes(b.at_end)) throw new LivePostError(400, 'Choose what happens at the end.');
        body.at_end = b.at_end;
    }
    await ask('PUT', `/api/v1/live-post/${place}`, body, await mine(userId));
    return await after(userId);
}

async function nostr(userId, bunker) {
    const address = typeof bunker === 'string' ? bunker.trim() : '';
    if (!/^bunker:\/\/\S+$/.test(address) || address.length > 2000) throw new LivePostError(400, 'Paste the bunker:// address from your Nostr signer.');
    await ask('POST', '/api/v1/live-post/nostr', { bunker: address }, await mine(userId));
    return await after(userId);
}

async function remove(userId, place) {
    if (!PLACES.includes(place)) throw new LivePostError(404, 'No such place.');
    await ask('DELETE', `/api/v1/live-post/${place}`, undefined, await mine(userId));
    return await after(userId);
}

module.exports = { placesOf, set, nostr, remove, LivePostError, PLACES, SAVED };

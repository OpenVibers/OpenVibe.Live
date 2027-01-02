'use strict';
/**
 * Chat places (the Go live panel's "Also in", under One chat everywhere: public/js/broadcast-workspace.js _glOnePlaces):
 * a Discord channel or a Telegram group the one chat also writes in. They live on OpenRestream (its
 * /api/v1/streams/:id/chat-places and /api/v1/chat-places/:id, server/chat/places.js there), one slot's stream each, and
 * are asked in the streamer's name (X-OV-Subject), for their own slot only, as live-post.js does.
 *
 *   placesOf(userId, slotId)        null while there is nothing to show (OpenRestream not configured here, the person's
 *                                   restreams on Live, no stream there yet, the route not there: 404, One chat off
 *                                   there: 503 openre.chat_places_off), else { places: [place] }
 *   add(userId, slotId, b)          { platform, secret, room? } → { place }
 *   change(userId, id, b)           { on?, secret?, room? } → { place }
 *   remove(userId, id)              → { removed: true }
 *   test(userId, id)                one line in the place → { ok, said (what came back, in plain words), place }
 * A place: { id, platform, name, on, room, hint (the secret's last 4 at most), state: ready | connect_again, writes, message }.
 * The secret (Discord's webhook address, the Telegram bot's token) is passed on once, as pasted: Live keeps nothing of it,
 * logs nothing of it and never answers it (OpenRestream answers only has_secret and the last 4). A refusal is a
 * ChatPlaceError with a status and plain words.
 */
const db = require('../db/database');
const client = require('./openre-client');

const PLATFORMS = ['discord', 'telegram'];
const NAMES = { discord: 'Discord', telegram: 'Telegram' };
const ID = /^chp_[0-9A-Za-z]{1,40}$/;
const text = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

class ChatPlaceError extends Error {
    constructor(status, message, code = null) { super(message); this.status = status; this.code = code; }
}
const OFF = () => new ChatPlaceError(404, 'Chat places are not on right now.', 'chat_places.off');

async function subjectOf(userId) {
    if (!client.enabled()) return null;
    if (await require('./restream-by').restreamBy(userId) !== 'openre') return null;
    return (await require('../auth/identity-sync').subjectOf(userId)) || null;
}

/** OpenRestream's answer, or a ChatPlaceError the person can read. Its words never hold the secret. */
async function ask(method, path, body, subject) {
    try {
        return await client.request(method, path, { body, subject });
    } catch (err) {
        if (err.status === 404 && /chat_place_not_found|stream_not_found/.test(err.code || '')) throw new ChatPlaceError(404, 'That chat place is gone.', 'chat_places.gone');
        if (err.status === 404 || (err.status === 503 && err.code === 'openre.chat_places_off')) throw OFF();
        if (err.status === 400 || err.status === 409) throw new ChatPlaceError(err.status, text(err.message, 300) || 'That was not saved: check what you pasted.', 'chat_places.invalid');
        throw new ChatPlaceError(502, 'Your chat places could not be reached right now. Nothing changed. Try again soon.', 'chat_places.away');
    }
}

function view(p) {
    if (!p || !ID.test(String(p.id)) || !PLATFORMS.includes(p.platform)) return null;
    return {
        id: p.id, platform: p.platform, name: text(p.name, 80) || NAMES[p.platform], on: p.on === true,
        room: p.platform === 'telegram' ? text(p.room, 80) : null,
        hint: p.has_secret ? text(String(p.hint || ''), 64)?.slice(-4) || null : null,
        state: p.state === 'connect_again' ? 'connect_again' : 'ready', writes: p.writes !== false, message: text(p.message, 300),
    };
}

/** The OpenRestream stream of this person's own slot, and their subject; null when there is none. */
async function streamOf(userId, slotId) {
    const subject = await subjectOf(userId);
    const slot = subject && Number.isInteger(slotId) ? await db.getManagedStreamById(slotId) : null;
    if (!slot || slot.user_id !== Number(userId)) return null;
    const def = await client.streamForSlot(slotId).catch(() => null);
    return def && typeof def.id === 'string' && def.id ? { subject, path: `/api/v1/streams/${encodeURIComponent(def.id)}/chat-places` } : null;
}

async function placesOf(userId, slotId) {
    const s = await streamOf(userId, slotId);
    if (!s) return null;
    try {
        const r = await ask('GET', s.path, undefined, s.subject);
        return { places: (Array.isArray(r && r.places) ? r.places : []).map(view).filter(Boolean) };
    } catch (err) {
        if (err.code === 'chat_places.off' || err.code === 'chat_places.gone') return null;   // not there, or One chat off there: no row at all
        throw err;
    }
}

const secretOf = (v) => {
    const s = typeof v === 'string' ? v.trim() : '';
    if (!s || s.length > 500 || /\s/.test(s)) throw new ChatPlaceError(400, 'Paste it as it is, with nothing else.', 'chat_places.invalid');
    return s;
};
const placeOut = (r) => ({ place: view(r && r.place) });

async function add(userId, slotId, b = {}) {
    if (!PLATFORMS.includes(b.platform)) throw new ChatPlaceError(400, 'Discord or Telegram.', 'chat_places.invalid');
    const s = await streamOf(userId, slotId);
    if (!s) throw OFF();
    const body = { platform: b.platform, secret: secretOf(b.secret) };
    if (b.platform === 'telegram') body.room = text(b.room, 80) || '';
    return placeOut(await ask('POST', s.path, body, s.subject));
}

async function mine(userId, id) {
    if (!ID.test(String(id))) throw new ChatPlaceError(404, 'That chat place is gone.', 'chat_places.gone');
    const subject = await subjectOf(userId);
    if (!subject) throw OFF();
    return { subject, path: `/api/v1/chat-places/${id}` };
}

async function change(userId, id, b = {}) {
    const body = {};
    if (b.on !== undefined) {
        if (typeof b.on !== 'boolean') throw new ChatPlaceError(400, 'Switch it on or off.', 'chat_places.invalid');
        body.on = b.on;
    }
    if (b.secret !== undefined) body.secret = secretOf(b.secret);
    if (b.room !== undefined) body.room = text(b.room, 80) || '';
    if (!Object.keys(body).length) throw new ChatPlaceError(400, 'Nothing to change.', 'chat_places.invalid');
    const m = await mine(userId, id);
    return placeOut(await ask('PATCH', m.path, body, m.subject));
}

async function remove(userId, id) {
    const m = await mine(userId, id);
    await ask('DELETE', m.path, undefined, m.subject);
    return { removed: true };
}

async function test(userId, id) {
    const m = await mine(userId, id);
    const r = await ask('POST', `${m.path}/test`, undefined, m.subject);
    return { ok: !!(r && r.ok === true), said: text(r && r.said, 600) || (r && r.ok ? 'It worked.' : 'The line was not written.'), place: view(r && r.place) };
}

module.exports = { placesOf, add, change, remove, test, ChatPlaceError, PLATFORMS };

'use strict';
/**
 * Moments from all chats (the owner's plan of 2027-01-01, "Further" idea 8: "when every chat jumps at once, that is the
 * clip"). Chat shows the lines of OpenVibe and of every outside platform in the stream's room, each with its
 * source_platform. This module reads the same lines Live already asks Chat for (chat-reads.recentStreamLines, one read
 * in the auto-clipper's own 90-second check, cached like the rest: no poller of its own) and says whether two or more
 * places jumped within the same 20 seconds:
 *
 *   - people, not lines: one person or one bot typing much is one person, and known bots, Live's AI viewers, system
 *     lines and the streamer's own lines never count;
 *   - a line counts once: the same words from the same person within 10 s (a relay copy stored twice) is one line, and
 *     our own copy of a line sent out to another place ("alex: hello" shortly after alex said "hello") is left out;
 *   - each place against its own usual: people in a 20-second window against the same place's usual 20 seconds (from
 *     the older part of the read, kept across checks), so a quiet stream's jump counts as much as a loud one's;
 *   - the same few words or emotes from many different people at once make it stronger;
 *   - one place alone is never a moment here (the chat-spike rule already covers it); two or more are.
 *
 * The moment starts LEAD_MS before the first line of the jump: people react late. Off unless LIVE_CHAT_MOMENTS=1, and for
 * each slot off until its streamer switches it on (managed_streams.chat_moments, migration 0112). Numbers only leave this
 * module: no name and no words of a line.
 */

const WINDOW_MS = 20_000;       // places that jump within the same 20 seconds
const LOOK_MS = 150_000;        // the stretch a check looks at (the auto-clipper's WINDOW_SEC)
const BASE_MAX_MS = 30 * 60_000; // the usual rate is read over at most this much before it
const LEAD_MS = 6_000;          // the moment begins this long before the first reaction
const COPY_MS = 30_000;         // a relayed copy comes back within this long
const TWIN_MS = 10_000;         // the same words from the same person within this long is one line
const MIN_PEOPLE = 2;           // a place jumps with at least this many different people…
const RATIO = 3;                // …at least this many times its usual…
const USUAL_FLOOR = 0.25;       // …which is never taken as less than this (people in 20 s)
const MIN_TOTAL = 5;            // the places that jumped have at least this many people together
const KEEP_STREAMS = 500;

const NUMBER_WORDS = ['', '', 'Two', 'Three', 'Four', 'Five', 'Six'];
const BOT_SOURCES = new Set(['ai', 'bot', 'vibe', 'vibe-voice', 'ambient', 'clone', 'system']);
const KNOWN_BOTS = /^(nightbot|streamelements|streamlabs|moobot|fossabot|wizebot|botrix(oficial)?|sery_bot|kofistreambot|soundalerts|commanderroot|blerp|pokemoncommunitygame|streamcaptainbot|botisimo|deepbot|coebot|phantombot|kickbot)$/i;
const STOP = new Set(['the', 'a', 'an', 'and', 'or', 'is', 'it', 'i', 'to', 'of', 'in', 'on', 'you', 'that', 'this', 'he', 'she', 'we', 'me', 'my', 'so', 'be', 'at', 'for', 'was']);

const usualBy = new Map();      // String(streamId) → { at, usual: { place: people in 20 s } }

function serverOn() { return process.env.LIVE_CHAT_MOMENTS === '1'; }

const ms = (t) => { const s = String(t || '').replace(' ', 'T'); return Date.parse(/(?:Z|[+-]\d\d:?\d\d)$/i.test(s) ? s : s + 'Z'); };
const norm = (text) => String(text || '').toLowerCase().replace(/(.)\1{2,}/g, '$1$1').replace(/[^\p{L}\p{N}_\s:]/gu, ' ').replace(/\s+/g, ' ').trim();
const bareName = (u) => String(u || '').replace(/^\[[^\]]{1,12}\]\s*/, '').trim().toLowerCase();

function meta(raw) { try { const m = typeof raw === 'string' ? JSON.parse(raw) : raw; return m && typeof m === 'object' ? m : null; } catch { return null; } }

/** Chat's rows → [{ t, place, who, text }], oldest first, with bots, copies and twins left out. */
function clean(rows, { ownerId = null } = {}) {
    const out = [];
    const list = (Array.isArray(rows) ? rows : []).map((r) => ({ r, t: ms(r && r.timestamp) }))
        .filter(({ r, t }) => r && Number.isFinite(t) && r.message && (r.message_type || 'chat') === 'chat' && !Number(r.is_deleted) && !Number(r.is_filtered))
        .sort((a, b) => a.t - b.t || Number(a.r.id) - Number(b.r.id));
    for (const { r, t } of list) {
        const place = String(r.source_platform || 'openvibe').toLowerCase();
        const m = meta(r.metadata);
        if (BOT_SOURCES.has(place) || (m && (m.bot || m.system))) continue;
        const name = bareName(r.username);
        if (KNOWN_BOTS.test(name)) continue;
        if (ownerId != null && r.user_id != null && Number(r.user_id) === Number(ownerId)) continue;
        const who = r.user_id != null ? `u:${r.user_id}` : r.anon_id ? `a:${r.anon_id}` : name ? `${place}:${name}` : null;
        if (!who) continue;
        const text = norm(r.message);
        if (!text) continue;
        // The same person's same words again within TWIN_MS: a relay copy stored twice, or a paste. One line.
        if (out.some((x) => x.who === who && x.text === text && t - x.t <= TWIN_MS)) continue;
        // "name: words" shortly after somebody said those words elsewhere: our own copy coming back.
        const said = /^([^:]{1,40}):\s+(.+)$/.exec(text);
        if (said && out.some((x) => x.place !== place && x.text === said[2] && t - x.t <= COPY_MS)) continue;
        out.push({ t, place, who, text });
    }
    return out;
}

/** People of each place in one stretch: { place: Set(who) }. */
function peopleBy(lines) {
    const by = {};
    for (const l of lines) (by[l.place] = by[l.place] || new Set()).add(l.who);
    return by;
}

/** Each place's usual number of people in 20 seconds over `lines` (the older part of the read), or {}. */
function usualOf(lines, from, until) {
    const span = until - from;
    if (!(span >= 3 * WINDOW_MS)) return {};
    const windows = Math.floor(span / WINDOW_MS);
    const sums = {};
    for (let i = 0; i < windows; i++) {
        const a = until - (i + 1) * WINDOW_MS;
        const by = peopleBy(lines.filter((l) => l.t > a && l.t <= a + WINDOW_MS));
        for (const [p, set] of Object.entries(by)) sums[p] = (sums[p] || 0) + set.size;
    }
    const out = {};
    for (const [p, s] of Object.entries(sums)) out[p] = s / windows;
    return out;
}

/** The word or emote most different people said in these lines: { people, share } (never the word itself), or null. */
function chorus(lines) {
    const by = new Map();
    for (const l of lines) for (const w of new Set(l.text.split(' ').slice(0, 8))) {
        if (w.length < 2 || STOP.has(w)) continue;
        (by.get(w) || by.set(w, new Set()).get(w)).add(l.who);
    }
    const all = new Set(lines.map((l) => l.who)).size;
    let best = 0;
    for (const set of by.values()) best = Math.max(best, set.size);
    return best >= 3 && all > 0 && best / all >= 0.4 ? { people: best, share: Math.round((best / all) * 100) / 100 } : null;
}

/**
 * The strongest 20 seconds of the last LOOK_MS in which two or more places jumped, or null.
 *   measure(rows, { now, ownerId, usual }) → { places, people, lines, chorus, at, startAt, words, jumped: [place] }
 * `usual`: the places' remembered usual (people in 20 s); the older part of the read is used when it knows more.
 */
function measure(rows, { now = Date.now(), ownerId = null, usual = null } = {}) {
    const lines = clean(rows, { ownerId });
    const lookFrom = now - LOOK_MS;
    const older = lines.filter((l) => l.t <= lookFrom && l.t > lookFrom - BASE_MAX_MS);
    const read = older.length ? usualOf(older, Math.max(older[0].t, lookFrom - BASE_MAX_MS), lookFrom) : {};
    const base = { ...(usual || {}) };
    for (const [p, v] of Object.entries(read)) base[p] = usual && usual[p] != null ? Math.max(usual[p], v) : v;
    const recent = lines.filter((l) => l.t > lookFrom && l.t <= now);
    let best = null;
    for (const first of recent) {
        const win = recent.filter((l) => l.t >= first.t && l.t < first.t + WINDOW_MS);
        const by = peopleBy(win);
        const jumped = Object.keys(by).filter((p) => {
            const n = by[p].size, u = Math.max(USUAL_FLOOR, base[p] || 0);
            return n >= MIN_PEOPLE && n >= RATIO * u && n >= u + 2;
        }).sort();
        if (jumped.length < 2) continue;
        const inJump = win.filter((l) => jumped.includes(l.place));
        const people = new Set(inJump.map((l) => l.who)).size;
        if (people < MIN_TOTAL) continue;
        if (best && (jumped.length < best.places || (jumped.length === best.places && people <= best.people))) continue;
        const at = inJump[0].t;
        best = { places: jumped.length, people, lines: inJump.length, chorus: chorus(inJump), at, startAt: at - LEAD_MS, jumped,
            words: `${NUMBER_WORDS[jumped.length] || 'Many'} chats jumped at once` };
    }
    return { moment: best, usual: Object.keys(read).length ? read : null };
}

/** The remembered usual of a stream, merged slowly so one raid does not become its usual at once. */
function remember(streamId, read, now = Date.now()) {
    if (!read) return;
    const key = String(streamId);
    const had = usualBy.get(key);
    const usual = { ...((had && now - had.at < BASE_MAX_MS && had.usual) || {}) };
    for (const [p, v] of Object.entries(read)) usual[p] = usual[p] == null ? v : 0.8 * usual[p] + 0.2 * v;
    usualBy.delete(key);
    usualBy.set(key, { at: now, usual });
    while (usualBy.size > KEEP_STREAMS) usualBy.delete(usualBy.keys().next().value);
}

/** The moment of a live stream now, or null: only with the server switch and the slot's own switch on. */
async function forStream(stream, { now = Date.now() } = {}) {
    if (!serverOn() || !stream || !stream.chat_moments || stream.unlisted) return null;
    let rows;
    try { rows = await require('../chat/chat-reads').recentStreamLines(stream.id, 500); } catch { return null; }
    if (!Array.isArray(rows) || !rows.length) return null;
    const had = usualBy.get(String(stream.id));
    const { moment, usual } = measure(rows, { now, ownerId: stream.user_id, usual: had && now - had.at < BASE_MAX_MS ? had.usual : null });
    remember(stream.id, usual, now);
    return moment;
}

module.exports = { serverOn, measure, forStream, clean, WINDOW_MS, LEAD_MS, _reset: () => usualBy.clear() };

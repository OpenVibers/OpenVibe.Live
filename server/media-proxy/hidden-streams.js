'use strict';
/**
 * hidden-streams.js: which of a person's streams are not everyone's any more.
 *
 * Live writes down what a stream was about while it runs: AI moments with a picture, a transcript, an overview. Those
 * rows belong to the stream, not to its recording, so when the recording was made private or deleted they stayed: on
 * 2026-12-23 a private stream's whole transcript, its moments and their pictures still answered anybody who asked with
 * its number, and the channel's AI Timeline listed the numbers. Every public reader of those rows asks here first.
 *
 *   forUser(userId, { fresh }) → { hidden: Set<stream id>, audiences: Map<stream id, audience>, pictures, complete }   complete is
 *                         false when Media did not answer: show nothing. `audiences` is what Media says each stream's recordings are
 *                         now (the strictest of its parts), for readers Live lets in by link or by name. `pictures`: recording id →
 *                         { url, audience }, the picture name Media gives each recording now (one made private has new names).
 *   overviewFor(userId) → the stored AI overview of the person, or null while it may still tell of a stream that is hidden now
 *   overviewShown(userId) → overviewFor, or null too when the streamer set their AI overview to hide (hidesOverview)
 *   isHidden(streamId)  → true when nothing of that stream may be shown to everybody (also when it cannot be known)
 *
 * Hidden: its slot is unlisted (migration 0078), live or over; the replay was taken down, or a recording Live or Media knows of is not public now (private, link, people) or
 * is gone. A stream that never had a recording is as public as it was, and one that is live now is being watched.
 * Answers are kept 60 s per person (a `fresh` ask, for a reader let in by link or by name, neither uses nor keeps one), and
 * dropped at once when Live hears that one of the person's recordings changed who may see it (forgetRecording). When Media does not answer, the person's streams tell nothing until it does: an
 * older answer is not served again, since a recording may have gone private since (2026-12-23 review).
 */
const db = require('../db/database');
const media = require('../media-client');
const { isPublic } = require('./lookups');
const visibility = require('../rundown/visibility');

// MAX_ROWS only stops a Media that never ends its list: reaching it is an incomplete answer, not a complete one, so a
// streamer with more recordings than any page count is never told that the last ones are private.
const KEEP_MS = 60_000, ASK_AGAIN_MS = 10 * 60_000, PAGE = 500, MAX_ROWS = 200_000, MAX_KEPT = 1000;
const kept = new Map();   // user id → { at, value, audiences, asking }

const idOf = (v) => { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : null; };

/** One recording row as one of the four audiences. A value Media sends that Live does not know is the strictest, never Everyone. */
function rowAudience(v) {
    if (!v) return 'private';
    if (v.audience != null && v.audience !== 'public') return visibility.mediaAudience(v.audience) || 'private';
    if (v.visibility) return visibility.mediaAudience(v.visibility) || 'private';
    return v.is_public === true || v.is_public === 1 || v.is_public === '1' ? 'public' : 'private';
}

// include_parts: a stream whose broadcaster reconnected has one recording a part, and a list shows only the first unless asked.
async function read(userId) {
    const open = new Map();   // recording id → public now
    const hidden = new Set();
    const audiences = new Map();   // stream id → the strictest audience Media gives any of its recordings (a gone one is Only me)
    const pictures = new Map();    // recording id → { url: its picture as Media names it now, audience: that recording's }
    const narrow = (sid, audience) => audiences.set(sid, visibility.stricter(audiences.get(sid) || audience, audience));
    for (let offset = 0; ; offset += PAGE) {
        if (offset >= MAX_ROWS) throw new Error('Media listed more recordings than can be read');
        const r = await media.listVods({ user_id: userId, include_private: 1, include_recording: 1, include_parts: 1, limit: PAGE, offset }, { timeoutMs: 5000 });
        const rows = r && Array.isArray(r.vods) ? r.vods : (Array.isArray(r) ? r : null);
        if (!rows) throw new Error('Media answered without a list');
        for (const v of rows) {
            const id = idOf(v && v.id), sid = idOf(v && v.stream_id);
            if (id) open.set(id, isPublic(v));
            if (id) pictures.set(id, { url: v.thumbnail_url || null, audience: rowAudience(v) });
            if (sid && !isPublic(v)) hidden.add(sid);
            if (sid) narrow(sid, rowAudience(v));
        }
        if (rows.length < PAGE) break;
    }
    const known = await db.all(`SELECT s.id, s.replay_removed_at, h.vod_id FROM streams s
        LEFT JOIN stream_history h ON h.stream_id = s.id AND h.kind = 'part' AND h.vod_id IS NOT NULL
        WHERE s.user_id = ? AND (s.replay_removed_at IS NOT NULL OR h.vod_id IS NOT NULL)`, [userId]);
    for (const row of known) {
        if (row.replay_removed_at || open.get(Number(row.vod_id)) !== true) hidden.add(Number(row.id));
        if (row.replay_removed_at || !open.has(Number(row.vod_id))) narrow(Number(row.id), 'private');
    }
    for (const row of await db.all('SELECT id FROM streams WHERE user_id = ? AND is_live = 1', [userId])) { hidden.delete(Number(row.id)); audiences.delete(Number(row.id)); }
    for (const row of await db.all(`SELECT s.id FROM streams s LEFT JOIN managed_streams ms ON ms.id = s.managed_stream_id WHERE s.user_id = ? AND (s.kept_unlisted OR COALESCE(${db.hiddenSlotSql('ms')}, false))`, [userId])) hidden.add(Number(row.id));
    return { hidden, audiences, pictures };
}

/**
 * `fresh`: Media is asked now, neither a kept answer nor one already on its way is used (that ask began before this one).
 * For a reader let in by link or by name: a kept answer is up to 60 s old, and the recording may have gone Only me in
 * between (review of a8f6c8c1, point 5). The answer it gets is its reader's alone, never kept: it may have read the slot
 * or Media before a switch that forgot the kept answer, and written into the entry made after it, it served that
 * stale "listed" to strangers for a minute (review of f14598a8, point 2).
 */
async function forUser(userId, { fresh = false } = {}) {
    const uid = idOf(userId);
    if (!uid) return { hidden: new Set(), audiences: new Map(), pictures: new Map(), complete: false };
    if (fresh) {
        let got;
        try { got = await read(uid); } catch { return { hidden: new Set(), audiences: new Map(), pictures: new Map(), complete: false }; }
        return { hidden: got.hidden, audiences: got.audiences, pictures: got.pictures, complete: true };
    }
    let entry = kept.get(uid);
    if (entry && entry.value && Date.now() - entry.at < KEEP_MS) return { hidden: entry.value, audiences: entry.audiences, pictures: entry.pictures, complete: true };
    if (!entry) {
        entry = { at: 0, value: null, audiences: null, pictures: null, asking: null };
        kept.set(uid, entry);
        if (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value);
    }
    entry.asking = entry.asking || read(uid).then((got) => { entry.value = got.hidden; entry.audiences = got.audiences; entry.pictures = got.pictures; entry.at = Date.now(); return true; }, () => false).finally(() => { entry.asking = null; });
    if (await entry.asking) return { hidden: entry.value, audiences: entry.audiences, pictures: entry.pictures, complete: true };
    return { hidden: new Set(), audiences: new Map(), pictures: new Map(), complete: false };
}

async function isHidden(streamId) {
    const sid = idOf(streamId);
    if (!sid) return true;
    const row = await db.get('SELECT user_id FROM streams WHERE id = ?', [sid]).catch(() => null);
    if (!row) return true;
    const { hidden, complete } = await forUser(row.user_id);
    return !complete || hidden.has(sid);
}

/**
 * Which of these streams may still be shown to everybody, for a site that keeps cards of ended streams (Network's feed:
 * GET /api/streams/shown). A stream Live does not have is hidden; when Media does not answer, its person's are `unknown`.
 */
async function sort(ids) {
    const out = { shown: [], hidden: [], unknown: [] };
    const want = [...new Set(ids.map(idOf).filter(Boolean))];
    if (!want.length) return out;
    const rows = await db.all(`SELECT id, user_id FROM streams WHERE id IN (${want.map(() => '?').join(',')})`, want);
    const owner = new Map(rows.map((r) => [Number(r.id), Number(r.user_id)]));
    const people = [...new Set(owner.values())], state = new Map();
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, people.length) }, async () => {
        while (next < people.length) { const uid = people[next++]; state.set(uid, await forUser(uid)); }
    }));
    for (const id of want) {
        const s = owner.has(id) ? state.get(owner.get(id)) : null;
        if (s && !s.complete) out.unknown.push(id);
        else if (!s || s.hidden.has(id)) out.hidden.push(id);
        else out.shown.push(id);
    }
    return out;
}

/**
 * The overview everybody reads is written from what everybody may watch (ai/ai-analysis.js keeps in `sources.without` which
 * streams it left out). One written before a stream was hidden is withheld and asked for again: the job takes it next.
 * So is one written from pastes before only public ones were used (`sources.public_pastes`): it may tell of a private
 * paste or of a hidden stream's AI note, and `without` lists only the memories it left out (2026-12-23 review).
 */
const askedAgain = new Map();   // user id → when
async function overviewFor(userId) {
    const row = await db.getStreamerOverview(userId);
    if (!row) return null;
    const { hidden, complete } = await forUser(userId);
    if (!complete) return null;
    let src = null;
    try { src = JSON.parse(row.sources || '{}'); } catch { /* an old row */ }
    if (!src || typeof src !== 'object') src = {};
    // Written from public pastes only, or from none (a row the floor refused keeps an older text of unknown pastes).
    if (src.public_pastes === true || (src.pastes != null && Number(src.pastes) === 0)) {
        if (!hidden.size) return row;
        const left = src.without;
        if (Array.isArray(left)) { const out = new Set(left.map(Number)); if ([...hidden].every((id) => out.has(id))) return row; }
    }
    // A refused one is not asked for again here: the floor would refuse the same input every ten minutes (its day's wait).
    if (!src.refused && Date.now() - (askedAgain.get(Number(userId)) || 0) > ASK_AGAIN_MS) {
        askedAgain.set(Number(userId), Date.now());
        if (askedAgain.size > MAX_KEPT) askedAgain.delete(askedAgain.keys().next().value);
        await db.run("UPDATE streamer_overviews SET generated_at = '2000-01-01 00:00:00' WHERE user_id = ?", [userId]).catch(() => { /* the 12 h pass takes it */ });
    }
    return null;
}

/** The streamer's channel row says their AI overview is hidden: either switch the channel settings write. */
const hidesOverview = (ch) => !!ch && (ch.ai_overview_pref === 'hide' || Number(ch.hide_ai_overview) > 0);

/**
 * The overview a public reader may show of this person: overviewFor's, and nothing when the streamer hid it. The switch
 * is read after overviewFor's wait on Media, so one flipped meanwhile still counts; a read that fails throws (never "shown").
 */
async function overviewShown(userId) {
    const row = await overviewFor(userId);
    if (!row) return null;
    const ch = await db.get('SELECT ai_overview_pref, hide_ai_overview FROM channels WHERE user_id = ?', [userId]);
    return hidesOverview(ch) ? null : row;
}

/**
 * Express: a picture under /data/ai-moments/<stream>/<file> leaves with its stream. Only the two exact names a frame
 * has pass: <offset>.jpg (older moments) and <offset>-<uuid>.jpg (ai/stream-memory-job.js names each capture so, one
 * file per capture). The static server after it decodes the path and resolves `..` inside its root, so `/71/../72/20.jpg`
 * (or `%2e%2e`, `%2f`) would be checked as stream 71 and serve stream 72's picture (2026-12-23 review); neither name
 * holds a dot, a slash or a percent sign, so nothing else is ever served here.
 */
const PICTURE = /^\/(\d+)\/\d+(?:-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?\.jpg$/;
async function pictureGate(req, res, next) {
    const m = PICTURE.exec(req.path);
    if (m && !(await isHidden(m[1]).catch(() => true))) return next();
    res.set('Cache-Control', 'no-store');
    return res.status(404).end();
}

/** A person's streams changed who may see them (the unlisted switch): the next reader asks again. */
const forget = (userId) => { kept.delete(Number(userId)); };

/**
 * A recording changed who may see it (rundown/visibility.js noteVodChange: Media's event, Live's own pages, an agent
 * stream made private): its owner's kept answer goes, so a moment's picture, transcript or overview of that stream is
 * not served for up to 60 s more on the old answer (#1655 review of c4a19b70, point 6). The owner is the stream's, else
 * the one of the stream whose part the recording is; when neither can be read, every kept answer goes (never "nobody").
 */
async function forgetRecording(vodId, streamId) {
    let uid = null;
    try {
        const sid = idOf(streamId), vid = idOf(vodId);
        const row = (sid && await db.get('SELECT user_id FROM streams WHERE id = ?', [sid]))
            || (vid && await db.get(`SELECT s.user_id FROM stream_history h JOIN streams s ON s.id = h.stream_id
                WHERE h.kind = 'part' AND h.vod_id = ? LIMIT 1`, [vid]));
        uid = row ? idOf(row.user_id) : null;
    } catch { uid = null; }
    if (uid) kept.delete(uid); else kept.clear();
}

module.exports = { forUser, isHidden, rowAudience, sort, overviewFor, overviewShown, hidesOverview, pictureGate, forget, forgetRecording, _reset: () => { kept.clear(); askedAgain.clear(); } };

'use strict';
/**
 * hidden-streams.js: which of a person's streams are not everyone's any more.
 *
 * Live writes down what a stream was about while it runs: AI moments with a picture, a transcript, an overview. Those
 * rows belong to the stream, not to its recording, so when the recording was made private or deleted they stayed: on
 * 2026-12-23 a private stream's whole transcript, its moments and their pictures still answered anybody who asked with
 * its number, and the channel's AI Timeline listed the numbers. Every public reader of those rows asks here first.
 *
 *   forUser(userId)     → { hidden: Set<stream id>, complete }   complete is false when Media did not answer: show nothing
 *   overviewFor(userId) → the stored AI overview of the person, or null while it may still tell of a stream that is hidden now
 *   isHidden(streamId)  → true when nothing of that stream may be shown to everybody (also when it cannot be known)
 *
 * Hidden: its slot is unlisted (migration 0078), live or over; the replay was taken down, or a recording Live or Media knows of is not public now (private, link, people) or
 * is gone. A stream that never had a recording is as public as it was, and one that is live now is being watched.
 * Answers are kept 60 s per person; while Media is silent the last good one serves for ten minutes.
 */
const db = require('../db/database');
const media = require('../media-client');
const { isPublic } = require('./lookups');

const KEEP_MS = 60_000, STALE_MS = 10 * 60_000, PAGE = 500, MAX_ROWS = 10_000, MAX_KEPT = 1000;
const kept = new Map();   // user id → { at, value, asking }

const idOf = (v) => { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : null; };

// include_parts: a stream whose broadcaster reconnected has one recording a part, and a list shows only the first unless asked.
async function read(userId) {
    const open = new Map();   // recording id → public now
    const hidden = new Set();
    for (let offset = 0; offset < MAX_ROWS; offset += PAGE) {
        const r = await media.listVods({ user_id: userId, include_private: 1, include_recording: 1, include_parts: 1, limit: PAGE, offset }, { timeoutMs: 5000 });
        const rows = r && Array.isArray(r.vods) ? r.vods : (Array.isArray(r) ? r : null);
        if (!rows) throw new Error('Media answered without a list');
        for (const v of rows) {
            const id = idOf(v && v.id), sid = idOf(v && v.stream_id);
            if (id) open.set(id, isPublic(v));
            if (sid && !isPublic(v)) hidden.add(sid);
        }
        if (rows.length < PAGE) break;
    }
    const known = await db.all(`SELECT s.id, s.replay_removed_at, h.vod_id FROM streams s
        LEFT JOIN stream_history h ON h.stream_id = s.id AND h.kind = 'part' AND h.vod_id IS NOT NULL
        WHERE s.user_id = ? AND (s.replay_removed_at IS NOT NULL OR h.vod_id IS NOT NULL)`, [userId]);
    for (const row of known) if (row.replay_removed_at || open.get(Number(row.vod_id)) !== true) hidden.add(Number(row.id));
    for (const row of await db.all('SELECT id FROM streams WHERE user_id = ? AND is_live = 1', [userId])) hidden.delete(Number(row.id));
    for (const row of await db.all('SELECT s.id FROM streams s LEFT JOIN managed_streams ms ON ms.id = s.managed_stream_id WHERE s.user_id = ? AND (s.kept_unlisted OR COALESCE(ms.unlisted, false))', [userId])) hidden.add(Number(row.id));
    return hidden;
}

async function forUser(userId) {
    const uid = idOf(userId);
    if (!uid) return { hidden: new Set(), complete: false };
    let entry = kept.get(uid);
    if (entry && entry.value && Date.now() - entry.at < KEEP_MS) return { hidden: entry.value, complete: true };
    if (!entry) {
        entry = { at: 0, value: null, asking: null };
        kept.set(uid, entry);
        if (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value);
    }
    entry.asking = entry.asking || read(uid).then((value) => { entry.value = value; entry.at = Date.now(); return true; }, () => false).finally(() => { entry.asking = null; });
    const ok = await entry.asking;
    if (ok || (entry.value && Date.now() - entry.at < STALE_MS)) return { hidden: entry.value, complete: true };
    return { hidden: new Set(), complete: false };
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
 * The overview everybody reads is written from what everybody may watch (ai/ai-analysis.js keeps in `sources.without` which
 * streams it left out). One written before a stream was hidden is withheld and asked for again: the job takes it next.
 */
const askedAgain = new Map();   // user id → when
async function overviewFor(userId) {
    const row = await db.getStreamerOverview(userId);
    if (!row) return null;
    const { hidden, complete } = await forUser(userId);
    if (!complete) return null;
    if (!hidden.size) return row;
    let left = null;
    try { left = JSON.parse(row.sources || '{}').without; } catch { /* an old row */ }
    if (Array.isArray(left)) { const out = new Set(left.map(Number)); if ([...hidden].every((id) => out.has(id))) return row; }
    if (Date.now() - (askedAgain.get(Number(userId)) || 0) > STALE_MS) {
        askedAgain.set(Number(userId), Date.now());
        if (askedAgain.size > MAX_KEPT) askedAgain.delete(askedAgain.keys().next().value);
        await db.run("UPDATE streamer_overviews SET generated_at = '2000-01-01 00:00:00' WHERE user_id = ?", [userId]).catch(() => { /* the 12 h pass takes it */ });
    }
    return null;
}

/** Express: a picture under /data/ai-moments/<stream>/… leaves with its stream. */
async function pictureGate(req, res, next) {
    const m = /^\/(\d+)\//.exec(req.path);
    if (m && !(await isHidden(m[1]).catch(() => true))) return next();
    res.set('Cache-Control', 'no-store');
    return res.status(404).end();
}

/** A person's streams changed who may see them (the unlisted switch): the next reader asks again. */
const forget = (userId) => { kept.delete(Number(userId)); };

module.exports = { forUser, isHidden, overviewFor, pictureGate, forget, _reset: () => { kept.clear(); askedAgain.clear(); } };

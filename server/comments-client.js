'use strict';
/**
 * Comments on VODs and clips are OpenVibe.Community threads (roadmap Wave 5: "Live and a second
 * product share one Community thread"). Live keeps no comments of its own any more — the old
 * `comments` table is read-only, kept for the import (OpenVibe.Community
 * scripts/import-live-comments.js) — and /api/comments (media-proxy/comments.js) is an adapter over
 * the thread of EntityRef { service: 'live', type: 'vod'|'clip', id }.
 *
 * Calls go to Community's /api/v1/comments through openvibe-sdk/community (12-12, plan 10r(b): every site's comment
 * threads through the one shared client), with Live's service token (audience openvibe.community):
 *   community.comment.write     resolve a thread; read, comment, edit and delete as the person
 *                               (X-OV-Subject: their usr_ id)
 *   community.comment.moderate  delete as staff (X-OV-Staff: 1) or as Live itself for the
 *                               VOD's/clip's owner; hide the thread of deleted content
 *
 * Only Live opens these threads (Community refuses browsers for live/vod and live/clip): a private
 * item is Live's call, so Live checks visibility first and hands the thread's unguessable access id
 * only to people who may see the item. Thread ids are remembered in comment_thread_refs.
 *
 * Calls made for a visitor forward their address (X-Forwarded-For, as the paste proxy does), so
 * Community's per-address API limit counts people, not Live's loopback address.
 *
 * Any failure to reach Community (or an answer ≥ 500) is a 503 CommentsError: callers must
 * say "comments are unavailable", never show an empty list that looks real.
 */
const db = require('./db/database');
const principal = require('./net/network-principal');
const { subjectForLiveUser } = require('./pastes-client');

const COMMUNITY_URL = () => (process.env.OV_COMMUNITY_INTERNAL_URL || 'http://127.0.0.1:4200').replace(/\/+$/, '');
const COMMUNITY_PUBLIC_URL = () => (process.env.OV_COMMUNITY_URL || 'https://openvibe.community').replace(/\/+$/, '');
const AUDIENCE = 'openvibe.community';
const TYPES = ['vod', 'clip'];

class CommentsError extends Error {
    constructor(status, message, code) {
        super(message);
        this.name = 'CommentsError';
        this.status = status;
        this.code = code || null;
    }
}
const unavailable = (why) => new CommentsError(503, 'Comments are unavailable right now', `comments_unavailable${why ? `:${why}` : ''}`);


// The SDK's Community client, one per Community address (tests point OV_COMMUNITY_INTERNAL_URL at a stub).
let _client = null;
function community() {
    const url = COMMUNITY_URL();
    if (!_client || _client.url !== url) {
        const { createClient } = require('openvibe-sdk/core');
        const { createCommunityClient } = require('openvibe-sdk/community');
        _client = {
            url,
            api: createCommunityClient(createClient({
                baseUrls: { community: url }, autoDiscover: false, retries: 0,
                getToken: async () => String((await principal.serviceHeaders(AUDIENCE)).Authorization || '').replace(/^Bearer\s+/i, ''),
                invalidateToken: () => principal.invalidate(AUDIENCE),
            })),
        };
    }
    return _client.api;
}

// Only an address goes in X-Forwarded-For (the SDK refuses anything else, and a proxy's odd value must not cost a call).
const ADDRESS_RE = /^[0-9A-Fa-f:.]{2,45}$/;
/** The SDK's per-call options: act { subject, staff } (none: Live itself), the visitor's address, a deadline. */
function opts({ act = {}, ip = null, timeoutMs = 5000 } = {}) {
    const o = { signal: AbortSignal.timeout(timeoutMs) };
    if (act.subject) o.actingSubject = act.subject;
    if (act.staff) o.staff = true;
    if (ip && ADDRESS_RE.test(String(ip).trim())) o.forwardedFor = String(ip).trim();
    return o;
}

/**
 * One SDK call, its failure said the way Live's callers expect: Community out of reach, a 5xx, a token refused twice
 * or a capability Live lacks is "comments are unavailable" (503); any other refusal keeps its status and words.
 */
async function call(what, fn) {
    try {
        return await fn(community());
    } catch (err) {
        const status = Number(err && err.status) || 0;
        const code = (err && (err.problem && err.problem.code)) || (err && err.code) || null;
        // A mistake in Live (a bad subject or address the SDK refuses) is not "Community is down".
        if (err instanceof TypeError && !/fetch|network|abort|timeout/i.test(String(err.message))) throw err;
        if (!status) { console.warn(`[Comments] Community unreachable (${what}): ${err && err.message}`); throw unavailable('unreachable'); }
        if (status >= 500 || status === 401) { console.warn(`[Comments] Community answered ${status} (${what})${code ? ` ${code}` : ''}`); throw unavailable(String(status)); }
        if (status === 403 && code === 'capability.denied') { console.warn(`[Comments] Community refused Live's token for ${what}: ${err.detail || err.message}`); throw unavailable('capability'); }
        throw new CommentsError(status, (err && (err.detail || err.message)) || `Community answered ${status}`, code && !/^http\.\d+$/.test(code) ? code : null);
    }
}

/**
 * The Community thread of a VOD/clip (resolved once, then remembered). → { id, access_id, ids }
 * `id` is the thread's access id (cth_…), the one id Live sends Community (compatibility register C-14: services
 * address threads as browsers do). `ids` is every id a Community answer may name this thread by: the access id, and
 * the numeric id Community handed services before C-14 (kept in comment_thread_refs.thread_id for rows made then).
 */
async function threadFor(type, id, label, { timeoutMs, ip, refresh = false } = {}) {
    if (!TYPES.includes(type)) throw new CommentsError(400, 'Invalid content type');
    const known = await db.getDb().prepare('SELECT thread_id, access_id FROM comment_thread_refs WHERE content_type = ? AND content_id = ?').get(type, Number(id));
    if (known && !refresh) return threadOf(known.access_id, known.thread_id);
    const ref = { service: 'live', type, id: String(id) };
    if (label) ref.label = String(label).slice(0, 200);
    const out = await call('resolve', (c) => c.comments.resolve(ref, opts({ timeoutMs, ip })));
    const t = out && out.thread;
    if (!t || !ACCESS_ID_RE.test(String(t.access_id || ''))) throw unavailable('resolve');
    const numeric = Number.isInteger(t.id) ? t.id : null;
    if (known && refresh) {
        // Replace only the reference we actually re-resolved, not a concurrent newer mapping.
        await db.getDb().prepare('UPDATE comment_thread_refs SET thread_id = ?, access_id = ? WHERE content_type = ? AND content_id = ? AND access_id = ?').run(numeric, t.access_id, type, Number(id), known.access_id);
    } else {
        await db.getDb().prepare('INSERT INTO comment_thread_refs (content_type, content_id, thread_id, access_id) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING').run(type, Number(id), numeric, t.access_id);
    }
    return threadOf(t.access_id, numeric);
}

const ACCESS_ID_RE = /^cth_[A-Za-z0-9_-]{22}$/;
function threadOf(accessId, numeric) {
    return { id: accessId, access_id: accessId, ids: numeric != null ? [accessId, String(numeric)] : [accessId] };
}

/** Does a Community answer's thread id (`comment.thread.id`) name this thread? */
function sameThread(thread, otherId) {
    return otherId != null && thread.ids.includes(String(otherId));
}

/** Read a thread page (as the viewer, if signed in). q: { sort, after, limit, parent } */
async function readThread(threadId, { subject = null, timeoutMs, ip, ...q } = {}) {
    const query = Object.fromEntries(Object.entries(q).filter(([, v]) => v != null && v !== '').map(([k, v]) => [k, String(v)]));
    return await call('read', (c) => c.comments.get(threadId, query, opts({ act: { subject }, timeoutMs, ip })));
}

async function addComment(threadId, subject, { message, parentId = null, attachments = [] }, { ip } = {}) {
    return await call('comment', (c) => c.comments.create(threadId, { message, ...(parentId ? { parent_id: parentId } : {}), ...(attachments.length ? { attachments } : {}) }, opts({ act: { subject }, ip })));
}

async function uploadAttachment(ref, subject, file, { ip } = {}) {
    return await call('attachment', (c) => c.comments.upload(ref, new Blob([file.buffer], { type: file.mimetype || 'application/octet-stream' }),
        { ...opts({ act: { subject }, ip, timeoutMs: 120000 }), filename: file.originalname || 'file' }));
}

/** One comment and its thread (with the ref). null when Community has no such (visible) comment. */
async function getComment(commentId, subject = null, { ip } = {}) {
    if (!/^\d{1,15}$/.test(String(commentId))) return null;
    return await call('one comment', (c) => c.comments.one(commentId, opts({ act: { subject }, ip })));
}

async function editComment(commentId, subject, message, { ip } = {}) {
    return await call('edit', (c) => c.comments.edit(commentId, { message }, opts({ act: { subject }, ip })));
}

/** as: 'author' (the person), 'staff' (the person, vouched as staff), 'owner' (Live itself, moderating for the content's owner). */
async function deleteComment(commentId, { subject = null, as = 'author', ip = null } = {}) {
    const act = as === 'owner' ? {} : { subject, staff: as === 'staff' };
    return await call('delete', (c) => c.comments.delete(commentId, opts({ act, ip })));
}

/** Undo the person's own delete, inside Community's two minutes (plan §U.2); Community checks it is theirs. */
async function restoreComment(commentId, { subject, ip = null } = {}) {
    return await call('restore', (c) => c.comments.restore(commentId, opts({ act: { subject }, ip })));
}

// Hiding threads of deleted content runs one at a time in the background, paced under Community's
// per-address API limit (bulk deletes queue hundreds, all from Live's own address).
const HIDE_GAP_MS = process.env.NODE_ENV === 'test' ? 0 : 1100;
let _hideQueue = Promise.resolve();
/** Best effort: hide the thread of a VOD/clip that was deleted. Never throws. */
function hideThreadOf(type, id) {
    if (!TYPES.includes(type) || !(Number(id) > 0)) return _hideQueue;
    _hideQueue = _hideQueue.then(async () => {
        try {
            const t = await threadFor(type, id);
            await call('hide', (c) => c.comments.visibility(t.id, 'hidden', opts()));
        } catch (err) {
            console.warn(`[Comments] could not hide the comment thread of ${type} ${id}: ${err.message}`);
        }
        if (HIDE_GAP_MS) await new Promise((r) => setTimeout(r, HIDE_GAP_MS).unref());
    });
    return _hideQueue;
}

/** Live user id for a Network subject, when that person has a Live account linked. */
async function liveUserForSubject(subject) {
    if (!subject) return null;
    try {
        const row = await db.getDb().prepare("SELECT user_id FROM linked_accounts WHERE service = 'network' AND subject_id = ? ORDER BY id LIMIT 1").get(subject);
        return row ? row.user_id : null;
    } catch { return null; }
}

const threadUrl = (accessId) => `${COMMUNITY_PUBLIC_URL()}/c/${encodeURIComponent(accessId)}`;

module.exports = {
    sameThread,
    CommentsError, TYPES, threadFor, readThread, addComment, uploadAttachment, getComment, editComment, deleteComment, restoreComment,
    hideThreadOf, liveUserForSubject, subjectForLiveUser, threadUrl,
};

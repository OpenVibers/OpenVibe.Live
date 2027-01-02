/**
 * OpenVibe.Live — /api/clips proxy (OpenVibe.Media backed)
 *
 * Preserves the SPA's /api/clips surface; clip storage/metadata now lives in
 * OpenVibe.Media. Channel-level clip *settings* and moderator logic stay local.
 */
'use strict';
const { takeViews, splitCounts, viewTotal } = require('./views-shape');
const express = require('express');
const db = require('../db/database');
const media = require('../media-client');
const { requireAuth, optionalAuth } = require('../auth/auth');
const permissions = require('../auth/permissions');
const access = require('./access');
const { isPublic } = require('./lookups');
const purge = require('./purge');
const contentLabels = require('../labels');
const { commentCount } = require('./comments');
const lineage = require('../lineage/resolver');
const cache = require('openvibe-shared/cache-policy');
const { clipPlanOf, clipObjectBinding, verifiedClipSourceRevision } = require('./source-revision');
const clipTitle = require('../ai/clip-title');
const { spreadPage } = require('./clip-spread');
const removal = require('./ai-clip-removal');

const router = express.Router();

/** The answer for a missing clip — also what anyone who may not see a private one gets. */
function clipNotFound(res) {
    return res.status(404).json({ error: 'Clip not found' });
}

/**
 * A refusal on a clip the caller may not act on: 403 when they can see it anyway, the
 * missing-clip 404 when it is private to them (a 403 would confirm that it exists). `unknown`: whose channel the clip is
 * from could not be read (Media or a record of ours is away), so neither yes nor no is known: nothing is done, and it says so.
 */
async function refuse(req, res, clip, message, unknown = false) {
    if (!await access.canView(req.user, clip)) return clipNotFound(res);
    if (unknown) return res.status(409).json({ error: 'Whose channel this clip is from could not be checked just now. Nothing was changed: try again in a moment.', code: 'channel_unknown' });
    return res.status(403).json({ error: message });
}

/**
 * The clip editor's Save, Delete and AI title assist, and its title-only prompt, name the account that pressed Clip
 * (X-OV-Expected-Account, public/js/clip-editor.js): when the request now signs in as another one (accounts switched
 * in another tab, or a token refresh brought another), it is refused before anything is read or written. A caller
 * that does not send the header (an API client) is unchanged.
 */
function otherAccount(req, res) {
    const expected = req.get('X-OV-Expected-Account');
    if (expected === undefined || String(req.user.id) === expected) return false;
    res.status(409).json({ error: 'You changed accounts since opening this clip: nothing was changed', code: 'account_changed' });
    return true;
}

/** An auto-clip: cut by Live's auto-clip job (Media's auto_generated), not by a person. */
const isAiClip = (c) => !!(c && (c.auto_generated === true || Number(c.auto_generated) === 1));

function mediaErr(res, err, fallback) {
    if (err && err.name === 'MediaApiError' && err.status) {
        return res.status(err.status).json(err.body || { error: err.message });
    }
    console.warn('[Clips proxy]', err && err.message);
    return res.status(502).json({ error: fallback || 'Media service unavailable' });
}

// Overlay Live-owned user fields onto Media clip rows: creator (username/…) and
// the clipped channel's streamer (source_streamer_* via channel_user_id).
async function withUserFields(clip) {
    if (!clip) return clip;
    if (clip.stream_id) {
        const source = await db.getStreamById(clip.stream_id).catch(() => null);
        if (source?.place_url) {
            clip.place_name = source.place_name;
            clip.place_url = source.place_url;
        }
    }
    if (clip.user_id != null) {
        const u = await db.getChannelIdentity(clip.user_id);
        if (u) {
            clip.creator_subject_id = u.subject_id;
            clip.username = u.username;
            clip.display_name = u.display_name || u.username;
            clip.avatar_url = clip.avatar_url || u.avatar_url;
            clip.profile_color = clip.profile_color || u.profile_color;
        }
    }
    if (clip.channel_user_id != null) {
        const s = await db.getChannelIdentity(clip.channel_user_id);
        if (s) {
            clip.channel_subject_id = s.subject_id;
            clip.source_streamer_id = clip.channel_user_id;
            clip.source_streamer_username = s.username;
            clip.source_streamer_display_name = s.display_name;
            clip.streamer_username = s.username;
            clip.streamer_display_name = s.display_name || s.username;
            clip.streamer_avatar_url = clip.streamer_avatar_url || s.avatar_url;
        }
    }
    // Absolutize Media-relative URLs so the SPA doesn't resolve them against Live.
    // playback_url is Media's HLS playlist when the clip has one, else the file; file_url is always the file.
    media.setPlaybackUrls(clip, 'clip');
    if (clip.thumbnail_url) clip.thumbnail_url = media.publicUrl(clip.thumbnail_url);
    // AI overview is Live-owned (clip_ai_state) — overlay short + full for the cards
    // (the expander swaps the short teaser for the full text).
    if (clip.id != null && (!clip.ai_overview_short || !clip.ai_overview)) {
        try {
            const s = await db.get('SELECT ai_overview_short, ai_overview FROM clip_ai_state WHERE clip_id = ?', [clip.id]);
            if (s && s.ai_overview_short && !clip.ai_overview_short) clip.ai_overview_short = s.ai_overview_short;
            if (s && s.ai_overview && !clip.ai_overview) clip.ai_overview = s.ai_overview;
        } catch { /* best-effort */ }
    }
    return clip;
}

/**
 * A private clip's bytes, signed: Media answers an unsigned /c/:id with the missing-clip 404 (only the owning app, the
 * owner's JWT or a signed URL may read a private clip's bytes), so the player had nothing to load.
 * → { url } signed; { gone: true } when Media says the clip is gone (its plain URL, the missing-clip answer, is then
 * the truth); else { error }: the caller answers "try again" (clipTryAgain), never the plain URL, which is the
 * missing-clip 404 for a private clip that exists.
 */
async function signClip(clip) {
    let signed = null;
    try { signed = await media.signedMediaUrl('clip', clip.id, 900); } catch (err) {
        if (err && err.name === 'MediaApiError' && err.status === 404) return { gone: true };
        return { error: err };
    }
    if (!signed || !signed.url) return { error: new Error('Media signed no URL') };
    return { url: media.publicUrl(signed.url) };
}

/**
 * "Try again" for a private clip Media would not read or sign just now: refused for now (a rate limit, down, slow) is
 * 503 + Retry-After, any other failure 502 { retry: true }. Never the missing-clip answer for a clip that may exist.
 */
function clipTryAgain(res, err) {
    if (media.isTemporaryRefusal(err)) {
        res.set('Retry-After', String(media.retryAfterSeconds(err)));
        return res.status(503).json({ error: 'Clip is busy, try again', retry: true });
    }
    return res.status(502).json({ error: 'Media could not open the clip, try again', retry: true });
}

// The clipped channel's owner (Live user id), from the canonical resolver (server/lineage): the
// clip's stream, else its VOD's lineage; null when neither answers or Media is down. Kept to those
// two links as before, so the channel Media recorded on the clip (legacy_metadata) does not decide
// here; the clipper (clip.user_id) and display names never do. `unknown`: the lookup itself failed (Media down, records that
// disagree), which is not "no channel": what only the clip of nobody's channel allows must not follow from it.
async function clipChannel(clip) {
    if (!clip || clip.id == null) return { ownerId: null, unknown: false };
    const r = await lineage.resolveOwner({ clip_id: String(clip.id) }, { records: { clip }, rules: ['stream_lookup', 'vod_parent'] });
    if (r.status !== 'resolved') await require('../lineage/unresolved').record({ clip_id: String(clip.id) }, r, 'live:clip-owner');
    return r.status === 'resolved' ? { ownerId: r.userId, unknown: false } : { ownerId: null, unknown: r.reason !== 'not_found' };
}
async function clipChannelOwnerId(clip) { return (await clipChannel(clip)).ownerId; }

/**
 * What a clip's maker may do on their own say when no stream or recording names its channel any more. A clip of nobody's
 * channel is its maker's. But the channel Media wrote on the clip when it was made still stands when its recording is
 * deleted: it gives nobody a right here, and its rule for makers goes on (clips_allow_creator_delete; never the visibility).
 */
async function recordedChannel(clip) {
    const id = parseInt(clip.channel_user_id, 10);
    return id && id !== Number(clip.user_id) ? await db.getChannelByUserId(id) : null;
}

/** Whose channel the clip is of, for what staff may not touch (an owner's): also when only Media's own record names it. */
async function channelPerson(clip, ownerId) {
    const id = ownerId || parseInt(clip.channel_user_id, 10);
    return id ? await db.getUserById(id) : null;
}

async function canActorModerateClip(actor, clip) {
    if (!actor || !clip) return false;
    if (actor.id === clip.user_id) return true;
    const ownerId = await clipChannelOwnerId(clip);
    if (ownerId && actor.id === ownerId) return true;
    if (ownerId) { const ch = await db.getChannelByUserId(ownerId); if (ch && await permissions.isChannelMod(actor, ch.id)) return true; }
    const clipOwner = clip.user_id ? await db.getUserById(clip.user_id) : null;
    const streamOwner = await channelPerson(clip, ownerId);
    return permissions.canModerateContentOwner(actor, clipOwner) &&
           permissions.canModerateContentOwner(actor, streamOwner);
}

/**
 * Whether `actor` may delete the clip, cut footage from it or cut it again: 'yes', 'no', or 'unknown' when the clip's channel
 * could not be read. A clip's maker may on a channel that lets makers delete their clips, and when the clip has no channel;
 * a failed lookup must not pass for the second (review of #1709, 12-23), nor hide from staff that it is an owner's channel.
 */
async function deleteRight(actor, clip) {
    if (!actor || !clip) return 'no';
    const { ownerId, unknown } = await clipChannel(clip);
    if (unknown && !permissions.isOwner(actor)) return 'unknown';
    return await mayDelete(actor, clip, ownerId) ? 'yes' : 'no';
}
async function canActorDeleteClip(actor, clip) { return await deleteRight(actor, clip) === 'yes'; }

async function mayDelete(actor, clip, ownerId) {
    if (ownerId && actor.id === ownerId) return true;
    if (!ownerId && actor.id === clip.user_id) { const ch = await recordedChannel(clip); if (!ch || ch.clips_allow_creator_delete) return true; }
    if (ownerId) {
        const ch = await db.getChannelByUserId(ownerId);
        if (ch && await permissions.isChannelMod(actor, ch.id)) return true;
        if (actor.id === clip.user_id && ch && ch.clips_allow_creator_delete) return true;
    }
    const clipOwner = clip.user_id ? await db.getUserById(clip.user_id) : null;
    const streamOwner = await channelPerson(clip, ownerId);
    return permissions.canModerateContentOwner(actor, clipOwner) &&
           permissions.canModerateContentOwner(actor, streamOwner);
}

/**
 * Who may set the clip's visibility: the channel's owner and mods, staff. Not the clipper: a viewer's clip inherits the
 * channel's default visibility, and whoever made it must not override the streamer's choice, unless it is of no channel.
 * 'yes', 'no', or 'unknown' like deleteRight.
 */
async function visibilityRight(actor, clip) {
    if (!actor || !clip) return 'no';
    const { ownerId, unknown } = await clipChannel(clip);
    if (unknown && !permissions.isOwner(actor)) return 'unknown';
    if (ownerId) {
        if (actor.id === ownerId) return 'yes';
        const ch = await db.getChannelByUserId(ownerId);
        if (ch && await permissions.isChannelMod(actor, ch.id)) return 'yes';
    }
    if (actor.id !== clip.user_id) return await canActorModerateClip(actor, clip) ? 'yes' : 'no';
    return !ownerId && !await recordedChannel(clip) ? 'yes' : 'no';
}

// ── My clips / my streams' clips ─────────────────────────────
router.get('/mine', requireAuth, async (req, res) => {
    try {
        // App-key call: Live already authenticated the owner, and Media only
        // honors include_private for the owning app.
        // "Clips I made" holds people's clips only (roadmap 33.7): the auto-clip job cuts in the
        // streamer's name, but the streamer did not make those. They are the AI Moments of the
        // streamer's stream (/my-stream?auto_generated=1). Checked again per row in case Media
        // ignores the filter.
        const out = await media.listClips({ ...req.query, user_id: req.user.id, include_private: 1, auto_generated: 0, real: 1 });
        const raw = (await Promise.all((out?.clips || (Array.isArray(out) ? out : [])).filter((c) => !isAiClip(c)).map(withUserFields))).map((c) => takeViews(c, { owner: true }));
        const clips = [];
        for (const c of raw) clips.push({ ...c, can_delete: await canActorDeleteClip(req.user, c) });
        res.json({ clips, total: out?.total ?? clips.length, limit: out?.limit ?? clips.length, offset: out?.offset ?? 0 });
    } catch (err) {
        mediaErr(res, err, 'Failed to list your clips');
    }
});

router.get('/my-stream', requireAuth, async (req, res) => {
    try {
        // Clips of my streams (channel_user_id filter); app-key call. ?auto_generated=0 is the
        // clips people took, =1 the AI Moments (auto-clips); without it, both.
        const q = { ...req.query, channel_user_id: req.user.id, include_private: 1, real: 1 };
        const want = q.auto_generated === '0' || q.auto_generated === '1' ? Number(q.auto_generated) : null;
        if (want === null) delete q.auto_generated; else q.auto_generated = want;
        const out = await media.listClips(q);
        const clips = (await Promise.all((out?.clips || (Array.isArray(out) ? out : []))
            .filter((c) => want === null || isAiClip(c) === (want === 1))
            .map(withUserFields))).map((c) => takeViews(c, { owner: true })).map(c => ({ ...c, can_delete: true, ai_label: isAiClip(c) ? 'AI clip' : null }));
        res.json({ clips, total: out?.total ?? clips.length, limit: out?.limit ?? clips.length, offset: out?.offset ?? 0 });
    } catch (err) {
        mediaErr(res, err, 'Failed to list stream clips');
    }
});

/**
 * "Remove what's already there" beside the AI Moments switch: the AI clips of the caller's own streams, in the background
 * (./ai-clip-removal.js). Only for a channel's owner, and only of that channel: there is no way to name another one.
 * The same run takes the AI's write-up out of the caller's after-show reports (each keeps its stats write-up).
 *   GET  → { run } (the run going on or just finished, else null); ?count=1 adds { count, recaps }: how many AI clips
 *          and AI-written reports there are now
 *   POST → 202 { run, started } (started false: the run already going on)
 */
async function ownChannel(req, res) {
    if (await db.getChannelByUserId(req.user.id)) return true;
    res.status(403).json({ error: 'Only a channel\'s owner can remove its AI clips' });
    return false;
}
router.get('/my-stream/ai-removal', requireAuth, async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
        if (!await ownChannel(req, res)) return;
        const run = removal.current(req.user.id);
        const out = { run: removal.view(run) };
        if (req.query.count === '1' && !(run && run.state === 'running')) {
            out.recaps = await removal.countRecaps(req.user.id);
            out.count = await removal.count(req.user.id);
        }
        res.json(out);
    } catch (err) {
        mediaErr(res, err, 'Could not count the AI clips just now');
    }
});
router.post('/my-stream/ai-removal', requireAuth, async (req, res) => {
    if (otherAccount(req, res)) return;
    try {
        if (!await ownChannel(req, res)) return;
        const { run, started } = removal.start(req.user.id);
        res.status(202).json({ run: removal.view(run), started });
    } catch {
        res.status(500).json({ error: 'Could not start removing the AI clips' });
    }
});

// ── Channel clip settings (Live-local) ───────────────────────
router.get('/settings/channel', requireAuth, async (req, res) => {
    try {
        const ch = await db.getChannelByUserId(req.user.id);
        res.json({ clips_allow_creator_delete: !!(ch && ch.clips_allow_creator_delete) });
    } catch {
        res.status(500).json({ error: 'Failed to load clip settings' });
    }
});

router.put('/settings/channel', requireAuth, async (req, res) => {
    try {
        const ch = await db.getChannelByUserId(req.user.id);
        if (!ch) return res.status(404).json({ error: 'Channel not found' });
        const val = req.body.clips_allow_creator_delete ? 1 : 0;
        await db.run('UPDATE channels SET clips_allow_creator_delete = ? WHERE id = ?', [val, ch.id]);
        res.json({ clips_allow_creator_delete: !!val });
    } catch {
        res.status(500).json({ error: 'Failed to save clip settings' });
    }
});

// ── List public clips ────────────────────────────────────────
router.get('/', async (req, res) => {
    try {
        // Media doesn't know usernames — translate ?username= to a user filter.
        const q = { ...req.query };
        // Public list: never pass owner-view switches through under the app key (see vods.js).
        delete q.include_private; delete q.include_unlisted; delete q.real;
        const username = String(q.username || '').trim();
        delete q.username;
        if (username) {
            const u = await db.getUserByUsername(username);
            q.channel_user_id = u ? u.id : -1;
        }
        // ?spread=recording (the home's Recent Clips): no more than two clips of one recording in the first eight (./clip-spread.js).
        const spread = q.spread === 'recording';
        delete q.spread;
        const out = spread ? await spreadPage((query) => media.listClips(query), q, q.offset, q.limit) : await media.listClips(q);
        const clips = (await Promise.all((out?.clips || (Array.isArray(out) ? out : [])).filter(isPublic).map(withUserFields))).map((c) => takeViews(c));
        await require('../auth/ai-training-lists').signalMedia(res, [['clip', clips]]);
        res.json({
            clips,
            total: out?.total ?? clips.length,
            limit: out?.limit ?? parseInt(req.query.limit || '20', 10),
            offset: out?.offset ?? parseInt(req.query.offset || '0', 10),
            hasMore: out?.hasMore ?? false,
            streamers: out?.streamers || [],
            activeFilter: String(req.query.username || '').trim() || null,
        });
    } catch (err) {
        mediaErr(res, err, 'Failed to list clips');
    }
});

// ── Clip detail ──────────────────────────────────────────────
// The player's file source: 302 to Media's clip route by id (Media applies the clip's visibility there).
router.get('/:id/file', optionalAuth, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Bad clip id' });
    res.set('Cache-Control', 'private, max-age=0');
    // A private clip's bytes are signed for whoever may see it. Media answers an unsigned /c/:id with the
    // missing-clip 404 (its private rule: only the owning app, the owner's JWT or a signed URL may read it),
    // so the clip's own player URL 404ed for its owner and for staff too.
    // The plain URL is Media's missing-clip 404 for a private clip, so it is the answer only for a clip known not to be
    // private, or one Media says is gone. A read Media refused (the same rate limit that refuses the signing) or failed
    // says nothing about the clip: "try again" (clipTryAgain), never "gone" for a clip that may exist.
    let clip = null;
    try { clip = await media.getClip(id); } catch (err) {
        if (!(err && err.name === 'MediaApiError' && err.status === 404)) return clipTryAgain(res, err);
    }
    if (clip && access.isPrivate(clip)) {
        if (!await access.canView(req.user, clip)) return clipNotFound(res);
        // Refused for now (rate limit, down, slow): 503 + Retry-After. Any other failure, a 5xx or an answer with no
        // URL: 502. Only Media's own 404 on the signing keeps the plain URL.
        const signed = await signClip(clip);
        if (signed.error) return clipTryAgain(res, signed.error);
        return res.redirect(302, signed.url || media.clipUrl(id));
    }
    res.redirect(302, media.clipUrl(id));
});

// The URL its file downloads from (OpenVibe.Video's Download menu): Media's bytes as an attachment named ?name, signed
// for a private clip (its owner, the clipped streamer, staff). See ./download-url.js.
router.get('/:id/download-url', optionalAuth, async (req, res) => {
    try {
        if (!/^\d+$/.test(req.params.id)) return clipNotFound(res);
        let clip;
        try { clip = await media.getClip(req.params.id); }
        catch (err) {
            if (err && err.name === 'MediaApiError' && err.status === 404) return clipNotFound(res);
            return mediaErr(res, err, 'Failed to get clip');
        }
        if (!clip || !await access.canView(req.user, clip)) return clipNotFound(res);
        res.set('Cache-Control', 'private, no-store');
        res.json(await require('./download-url').downloadUrl('clip', clip, req.query.name));
    } catch (err) {
        mediaErr(res, err, 'Failed to get the download link');
    }
});

/**
 * GET /api/clips/:id/descriptions.vtt — the clip's audio description (X1), the source stream's scene notes
 * inside the clip's window, in the clip's own time and in the silences between speech. Same visibility rule
 * as GET /api/clips/:id: public and link clips for anyone, a private clip for its owner or staff only.
 */
router.get('/:id/descriptions.vtt', optionalAuth, async (req, res) => {
    try {
        if (!/^\d+$/.test(String(req.params.id))) return clipNotFound(res);
        let clip;
        try { clip = await media.getClip(req.params.id); }
        catch (err) {
            if (err && err.name === 'MediaApiError' && err.status === 404) return clipNotFound(res);
            return mediaErr(res, err, 'Failed to get clip');
        }
        if (!clip || !await access.canView(req.user, clip)) return clipNotFound(res);
        if (clip.app_id && clip.app_id !== 'live') return clipNotFound(res);
        if (clip.status && clip.status !== 'ready') return clipNotFound(res);
        const vtt = await require('../ai/descriptions').clipVtt(clip);
        if (!vtt) return clipNotFound(res);
        res.set({
            'Content-Type': 'text/vtt; charset=utf-8',
            'Cache-Control': access.isPrivate(clip) ? 'private, no-store' : 'public, max-age=60',
            'X-Content-Type-Options': 'nosniff',
        });
        res.send(vtt);
    } catch (err) {
        console.error('[Clips] descriptions error:', err.message);
        if (!res.headersSent) res.status(500).json({ error: 'Failed to load the descriptions' });
    }
});

router.get('/:id', optionalAuth, async (req, res) => {
    try {
        if (!/^\d+$/.test(req.params.id)) return clipNotFound(res);
        // Fetched with the app's authority: Live applies the visibility rule (./access), so staff and
        // the clipped channel's streamer can open a private clip and everyone else gets the
        // missing-clip answer.
        let clip;
        // ?fresh=1: the authority read (see vods.js) -- bypasses the shared Media read, records no view.
        const authority = req.query && req.query.fresh === '1';
        if (authority) { res.set('Cache-Control', 'no-store'); res.set('x-ov-fresh-read', '1'); }
        try { clip = await media.getClip(req.params.id, authority ? { headers: { 'x-ov-fresh-read': '1' } } : undefined); }
        catch (err) {
            if (err && err.name === 'MediaApiError' && err.status === 404) return clipNotFound(res);
            return mediaErr(res, err, 'Failed to get clip');
        }
        if (!clip || !await access.canView(req.user, clip)) return clipNotFound(res);
        if (access.isPrivate(clip)) res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        // The presented clip snapshot (id + source + exact window + the verified clip
        // object) the stamp binds to, captured raw before Live enrichment. Only Live
        // issues source_revision.
        let presentedClipObject = null;
        try { presentedClipObject = await media.getObjectV2(`legacy:${media.MEDIA_APP_ID}:clip:${clip.id}`, { timeoutMs: 2000, fresh: true }); } catch { presentedClipObject = null; }
        const presentedClipPlan = clipPlanOf(clip, clipObjectBinding(presentedClipObject));
        delete clip.source_revision;
        // Independent lookups, run together (one after another before, Community's comment count included).
        const ip = req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || 'unknown';
        const [, inserted, stream, st, comments] = await Promise.all([
            withUserFields(clip),
            // Unique-view tracking (content_views stays in live.db); an authority read records none.
            authority ? Promise.resolve(null) : db.run('INSERT INTO content_views (content_type, content_id, ip) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', ['clip', clip.id, ip]).catch(() => null),
            clip.stream_id ? db.getStreamById(clip.stream_id).catch(() => null) : null,
            db.getClipAiState(clip.id).catch(() => null),
            // An authority read resolves no comment count: resolving can CREATE the thread in Community.
            authority ? Promise.resolve(null) : commentCount('clip', clip.id, clip.title, req.ip).catch(() => null),   // null when Community is unreachable
        ]);

        try {
            if (inserted && inserted.changes > 0) {
                const count = await db.get('SELECT COUNT(*) as c FROM content_views WHERE content_type = ? AND content_id = ?', ['clip', clip.id]);
                clip.view_count = Math.max(Number(clip.view_count) || 0, count.c);
            }
        } catch { /* */ }

        // A private clip's bytes are signed (see signClip): the plain /c/:id is a 404 for everyone, so a signing Media
        // refused or failed is "try again", like GET /:id/file, never a player pointed at the missing-clip answer.
        if (access.isPrivate(clip)) {
            const signed = await signClip(clip);
            if (signed.error) return clipTryAgain(res, signed.error);
            if (signed.url) { clip.playback_url = signed.url; clip.file_url = signed.url; }
        }

        if (clip.stream_id) {
            if (stream) {
                clip.stream_started_at = stream.started_at;
                clip.stream_ended_at = stream.ended_at;
                clip.stream_title = stream.title;
                const cat = require('../streaming/category').shownCategory(stream);   // the streamer's pick first
                clip.stream_category = cat.category;
                clip.stream_category_inferred = cat.inferred;   // shown as "inferred" (roadmap 33.4)
                clip.stream_peak_viewers = stream.peak_viewers;
                clip.stream_protocol = stream.protocol;
            }
        }

        if (clip.thumbnail_url) clip.thumbnail_url = media.publicUrl(clip.thumbnail_url);

        // Overlay Live-owned AI state (overview + transcript live in clip_ai_state).
        try {
            if (st) {
                if (st.ai_overview_short) { clip.ai_overview_short = st.ai_overview_short; clip.ai_overview = st.ai_overview || clip.ai_overview || st.ai_overview_short; }
                if (st.ai_transcript_json) {
                    clip.ai_transcript_json = st.ai_transcript_json;
                    try { clip.ai_transcript = JSON.parse(st.ai_transcript_json).map(s => s.text).join(' ').trim() || clip.ai_transcript; } catch { /* */ }
                }
                clip.transcript_status = st.transcript_status || clip.transcript_status;
            }
        } catch { /* */ }

        clip.comment_count = comments;
        // Views (Task 14): public counts for everyone; the clip's clipper or channel owner also gets views_real.
        // counts.real never leaves the server.
        const owner = !!(req.user && (Number(req.user.id) === Number(clip.user_id) || Number(req.user.id) === Number(clip.channel_user_id)));
        try {
            const c = (await media.viewCounts([{ service: 'media', kind: 'clip', id: String(clip.id) }], { real: owner }))[`media:clip:${clip.id}`] || null;
            const shaped = splitCounts(c, { owner });
            clip.counts = shaped.counts;
            if (shaped.views_real) clip.views_real = shaped.views_real; else delete clip.views_real;
        } catch { clip.counts = null; delete clip.views_real; }
        clip.can_delete = await canActorDeleteClip(req.user, clip);
        clip.can_edit = await canActorModerateClip(req.user, clip);

        clip.vod_available = false;
        if (clip.vod_id) {
            // vod_visible: false when the source VOD is gone or hidden from this viewer, which is
            // exactly when GET /api/vods/:id/context answers 404; the clip page then skips that call
            // (a 404 logged a console error on the clip page: browser check, /clip/369). Unknown
            // (Media unreachable) leaves it unset.
            try {
                const v = await media.getVod(clip.vod_id);
                const recording = v && (v.status === 'recording' || v.is_recording);
                clip.vod_visible = !!(v && await access.canView(req.user, v));
                if (clip.vod_visible && !recording) clip.vod_available = true;
            } catch (err) {
                if (err && err.status === 404) clip.vod_visible = false;
            }
        }

        // Project the Media object id (M41, as the VOD detail): consumers downstream need the
        // authoritative med_ id under the same visibility gate already applied above (the
        // read captured with the presented snapshot).
        if (presentedClipObject && typeof presentedClipObject.id === 'string' && /^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(presentedClipObject.id)) clip.object_id = presentedClipObject.id;

        // Clip snapshot stamp (#692): bound to this clip id + its exact presented
        // window + the verified clip object + the source recording's verified
        // revision, proved fresh inside a short deadline and only while this viewer
        // can still see both clip and source on the final reads. Optional proof only
        // -- slow/down Media or any change during the proof answers unstamped, never
        // a delayed or wrong-source stamp.
        try {
            const clipRevision = await verifiedClipSourceRevision(clip, presentedClipPlan, {
                readClip: (id, signal) => media.getClip(id, { headers: { 'x-ov-fresh-read': '1' }, signal }),
                readVod: (id, signal) => media.getVod(id, { headers: { 'x-ov-fresh-read': '1' }, signal }),
                readClipObject: (id, signal) => media.getObjectV2(`legacy:${media.MEDIA_APP_ID}:clip:${id}`, { signal }),
                // Final-read access: the service proof reads must never stamp a clip or
                // source this viewer can no longer see (revocation during the proof).
                stillVisible: async (clipRaw, sourceRaw) => {
                    if (!await access.canView(req.user, clipRaw)) return false;
                    if (!sourceRaw || !await access.canView(req.user, sourceRaw)) return false;
                    return true;
                },
                presentCurrent: (raw) => db.tx(async () => {
                    if (!raw.stream_id) return null;
                    const history = require('../streaming/stream-history');
                    const streamNow = await db.getStreamById(raw.stream_id);
                    if (!streamNow) return null;
                    const partNow = await history.partForVod(raw.id, { strict: true });
                    const current = { ...raw, stream_started_at: streamNow.started_at, stream_ended_at: streamNow.ended_at };
                    if (partNow) current.stream_offset_sec = partNow.at;
                    await require('./vods').presentRecordingShape(current, { strict: true });
                    return current;
                }, { isolation: 'repeatable read', readOnly: true, retries: 0 }),
            });
            if (clipRevision) clip.source_revision = clipRevision;
        } catch { /* unstamped */ }

        res.json({ clip });
    } catch {
        res.status(500).json({ error: 'Failed to get clip' });
    }
});

// ── Title / visibility / bulk / delete ───────────────────────
router.put('/:id/title', requireAuth, async (req, res) => {
    if (otherAccount(req, res)) return;
    try {
        let clip;
        try { clip = await media.getClip(req.params.id); } catch (err) { return mediaErr(res, err, 'Clip not found'); }
        if (!clip) return res.status(404).json({ error: 'Clip not found' });
        if (!(await canActorModerateClip(req.user, clip))) return await refuse(req, res, clip, 'Not authorized to edit this clip');
        const title = (req.body.title || '').trim();
        if (!title || title.length > 200) return res.status(400).json({ error: 'Title must be 1-200 characters' });
        await media.updateClip(clip.id, { title });
        // A person named it: the AI titler (server/ai/clip-title.js) leaves it alone from now on.
        try { await db.run("INSERT INTO clip_ai_state (clip_id, title_status) VALUES (?, 'kept') ON CONFLICT (clip_id) DO UPDATE SET title_status = 'kept'", [clip.id]); } catch { /* */ }
        // If the clip's chat announcement is still pending, fire it now with this title.
        try { await require('./clip-notify').bumpClipNotifyNow(clip.id); } catch { /* */ }
        res.json({ message: 'Clip title updated', title });
    } catch (err) {
        mediaErr(res, err, 'Failed to update clip title');
    }
});

// L1: the creator (or a channel moderator) labels the clip. Media stores `{ labels, suggested }`; a suggestion the
// creator confirms leaves the suggested list. A label never hides the clip from anyone by itself.
router.put('/:id/labels', requireAuth, async (req, res) => {
    try {
        let clip;
        try { clip = await media.getClip(req.params.id); } catch (err) { return mediaErr(res, err, 'Clip not found'); }
        if (!clip) return res.status(404).json({ error: 'Clip not found' });
        if (!(await canActorModerateClip(req.user, clip))) return await refuse(req, res, clip, 'Not authorized to edit this clip');
        const nextLabels = contentLabels.parseLabels((req.body || {}).labels);
        if (nextLabels === null) return res.status(400).json({ error: 'labels must be a list of known labels' });
        const out = await media.updateClip(clip.id, { labels: nextLabels });
        res.json({ message: 'Clip labels updated', content_labels: (out && out.clip && out.clip.content_labels) || { labels: nextLabels, suggested: [] } });
    } catch (err) {
        mediaErr(res, err, 'Failed to update clip labels');
    }
});

router.put('/:id/visibility', requireAuth, async (req, res) => {
    try {
        let clip;
        try { clip = await media.getClip(req.params.id); } catch (err) { return mediaErr(res, err, 'Clip not found'); }
        if (!clip) return res.status(404).json({ error: 'Clip not found' });
        const right = await visibilityRight(req.user, clip);
        if (right !== 'yes') return await refuse(req, res, clip, 'Only the streamer can change clip visibility', right === 'unknown');
        if (req.body.visibility !== undefined) {
            await media.updateClip(clip.id, { visibility: req.body.visibility });
            return res.json({ message: `Clip is now ${req.body.visibility}`, visibility: req.body.visibility, is_public: req.body.visibility === 'public' ? 1 : 0 });
        }
        const isPublic = req.body.is_public ? 1 : 0;
        await media.updateClip(clip.id, { visibility: isPublic ? 'public' : 'unlisted', is_public: isPublic });
        res.json({ message: isPublic ? 'Clip is now public' : 'Clip is now unlisted', is_public: isPublic });
    } catch (err) {
        mediaErr(res, err, 'Failed to update clip visibility');
    }
});

router.post('/bulk', requireAuth, async (req, res) => {
    try {
        const { ids, action } = req.body || {};
        if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'No ids provided' });
        if (!['delete', 'public', 'unlisted', 'private'].includes(action)) return res.status(400).json({ error: 'Invalid action' });
        let done = 0, skipped = 0;
        for (const rawId of ids.slice(0, 500)) {
            const id = parseInt(rawId, 10);
            if (!id) { skipped++; continue; }
            let clip = null;
            try { clip = await media.getClip(id); } catch { /* */ }
            const allowed = clip && await (action === 'delete' ? deleteRight : visibilityRight)(req.user, clip) === 'yes';
            if (!allowed) { skipped++; continue; }
            try {
                if (action === 'delete') { await media.deleteClip(id); await purge.afterDelete('clip', id); }
                else await media.updateClip(id, { visibility: action });
                done++;
            } catch { skipped++; }
        }
        res.json({ done, skipped });
    } catch {
        res.status(500).json({ error: 'Bulk action failed' });
    }
});

router.delete('/:id', requireAuth, async (req, res) => {
    if (otherAccount(req, res)) return;
    try {
        let clip;
        try { clip = await media.getClip(req.params.id); } catch (err) { return mediaErr(res, err, 'Clip not found'); }
        if (!clip) return res.status(404).json({ error: 'Clip not found' });
        const right = await deleteRight(req.user, clip);
        if (right !== 'yes') return await refuse(req, res, clip, 'Not authorized to delete this clip', right === 'unknown');
        await media.deleteClip(clip.id);
        await purge.afterDelete('clip', clip.id);
        res.json({ message: 'Clip deleted' });
    } catch (err) {
        mediaErr(res, err, 'Failed to delete clip');
    }
});

/**
 * The clip editor's Save (trim & name a clip just made): when the kept part is not the whole clip, Media narrows the clip
 * in place and cuts it again from its source (Media's POST /clips/:id/trim): the same id, so its links, comments and chat
 * announcement stay. Then the title: a trim Media refuses leaves the clip as it was, title included, and one it took is
 * answered as taken even when the title could not be written (title_saved: false, or null when that is not known). Saving the title (the whole clip kept) is the title's rule: whoever
 * made the clip, the channel's streamer and mods, staff. Cutting footage away is the delete rule: a clip's maker on a
 * channel that does not let makers delete their clips (clips_allow_creator_delete) cannot trim it down to a second
 * either, and is refused before anything is written.
 *   body { start, end, title? }, seconds into the clip → { id, title, title_saved, unchanged, status, job_id }; a job_id is the cut
 *   the editor follows (GET /api/clips/:id/job).
 */
/** The trim dialog's sparkle button: improve (or propose) this clip's title from its context, through
 *  OpenVibe.AI's live.clip.title. Maker or channel owner only, rate-limited per person; the result is a
 *  suggestion the dialog shows editable — nothing is saved here. */
router.post('/:id/title-assist', requireAuth, async (req, res) => {
    if (otherAccount(req, res)) return;
    const id = req.params.id;
    if (!/^\d+$/.test(String(id))) return clipNotFound(res);
    let clip;
    try { clip = await media.getClip(id); } catch (err) { return mediaErr(res, err, 'Media service unavailable'); }
    if (!clip) return clipNotFound(res);
    const channelOwnerId = clipTitle.canAssist(req.user.id, clip) ? null : await clipChannelOwnerId(clip).catch(() => null);
    if (!clipTitle.canAssist(req.user.id, clip, channelOwnerId)) return await refuse(req, res, clip, 'Only the clip maker or the channel owner can improve this title');
    const body = req.body || {};
    const draft = body.title == null ? '' : String(body.title);
    if (draft.length > 200) return res.status(422).json({ error: 'That title is too long to improve.' });
    const dur = Number(clip.duration_seconds ?? clip.duration) || 0;
    const clampT = (v, dflt) => { const n = Number(v); return Number.isFinite(n) ? Math.max(0, dur > 0 ? Math.min(n, dur) : n) : dflt; };
    let a = clampT(body.start, 0);
    let b = clampT(body.end, dur);
    if (b < a) [a, b] = [b, a];
    try {
        const out = await clipTitle.assistTitle({ clip, userId: req.user.id, draft, a, b, channelOwnerId, mayReadVod: (vod) => access.canView(req.user, vod) });
        if (!out) return res.status(503).json({ error: 'The AI is resting right now — try again in a moment.', code: 'ai.resting' });
        return res.json(out);
    } catch (err) {
        if (err && err.code === 'clip.title_assist_rate') return res.status(429).json({ error: 'Slow down a little — many titles improved this hour already.', code: err.code });
        if (err && err.code === 'clip.title_assist_forbidden') return await refuse(req, res, clip, 'Only the clip maker or the channel owner can improve this title');
        console.warn('[Clips proxy] title-assist', err && err.message);
        return res.status(502).json({ error: 'The AI could not improve the title just now.' });
    }
});

router.post('/:id/trim', requireAuth, async (req, res) => {
    if (otherAccount(req, res)) return;
    try {
        if (!/^\d+$/.test(req.params.id)) return clipNotFound(res);
        let clip;
        try { clip = await media.getClip(req.params.id); } catch (err) { return mediaErr(res, err, 'Clip not found'); }
        if (!clip) return clipNotFound(res);
        if (!(await canActorModerateClip(req.user, clip))) return await refuse(req, res, clip, 'Not authorized to edit this clip');
        const start = Number(req.body?.start), end = Number(req.body?.end);
        if (!Number.isFinite(start) || !Number.isFinite(end)) return res.status(400).json({ error: 'start and end are required' });
        const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
        if (title.length > 200) return res.status(400).json({ error: 'Title must be 1-200 characters' });
        // The whole clip, as Media decides it (within 0.05 s of both ends): only the title is saved.
        const len = Number(clip.duration_seconds ?? clip.duration) || 0;
        const whole = start < 0.05 && Math.min(end, len) > len - 0.05;
        if (!whole) {
            const right = await deleteRight(req.user, clip);
            if (right !== 'yes') return await refuse(req, res, clip, 'This channel does not let clip makers cut footage from their clips', right === 'unknown');
            // A clip older than clip_ai_state.ai_window gets its current window recorded now, so the trimmed clip's
            // clip.ready is told apart from it and its old overview and transcript go (outcomes.js).
            try { await db.setClipAiWindow(clip.id, db.clipAiWindow(clip), { seedOnly: true }); } catch { /* best effort */ }
        }
        const out = await media.trimClip(clip.id, { start_s: start, end_s: end });
        let named = true;
        if (title && title !== clip.title) {
            try { await media.updateClip(clip.id, { title }); }
            catch (err) {
                if (whole) throw err;
                // The answer may be what was lost, not the title: Media is asked what the clip is called now (null: nobody knows).
                try { named = (await media.getClip(clip.id)).title === title; } catch { named = null; }
            }
        }
        // A pending chat announcement goes out now with the title (after the cut, when there is one).
        if (title && named) { try { await require('./clip-notify').bumpClipNotifyNow(clip.id); } catch { /* */ } }
        res.json({ id: clip.id, title: (named && title) || clip.title, title_saved: named, unchanged: !!out?.unchanged, status: out?.status || 'ready', job_id: out?.job_id || null });
    } catch (err) {
        mediaErr(res, err, 'Failed to save clip');
    }
});

/**
 * Retry a failed clip cut. Same permission rule as deleting one: whoever may remove a
 * clip may also ask for it to be re-rendered. Nothing here is destructive — the row and
 * its timestamps are untouched, only the media is rebuilt.
 */
router.post('/:id/recut', requireAuth, async (req, res) => {
    try {
        let clip;
        try { clip = await media.getClip(req.params.id); } catch (err) { return mediaErr(res, err, 'Clip not found'); }
        if (!clip) return res.status(404).json({ error: 'Clip not found' });
        const right = await deleteRight(req.user, clip);
        if (right !== 'yes') return await refuse(req, res, clip, 'Not authorized to re-cut this clip', right === 'unknown');
        const out = await media.recutClip(clip.id);
        res.json({ message: 'Re-cutting clip', status: out?.status || 'processing', job_id: out?.job_id || null });
    } catch (err) {
        mediaErr(res, err, 'Failed to re-cut clip');
    }
});

/**
 * The cut of a clip the server makes (Media's clip.cut job, WS-G task 3): what the clip UI follows and
 * reattaches to after a reload (public/js/ov-clip-jobs.js). Whoever made the clip, or may manage it, sees
 * its job, and only a clip.cut job of that very clip; anything else is 404.
 *   GET /api/clips/:id/job?job=<mjob_…>  → { outcome, job: { id, status, attempts, max_attempts, error, run_after },
 *                                            clip: { id, status, title, duration_seconds, will_retry } }
 * `outcome` is what the page may say, from the job and then the clip as Media has it now (read after the job, past
 * Live's 10 s shared reads, so a cut that finished is seen with the clip it made): 'ready' only when the job succeeded
 * and the clip itself is ready; 'plays' when the cut failed but the clip still plays (an instant clip over the stream's
 * recording, or the cut it had before a trim); 'failed' when it does not (will_retry: Media tries it again later);
 * 'pending' otherwise, a succeeded job over a clip not ready yet included. A clip Media no longer has is 404 with code
 * 'clip_deleted' only to the account its cut was made for (the job's owner_user_id); to anyone else, and when the job
 * cannot be read, it is what it was before (the missing-clip 404, or Media's error).
 */
const CUT_ENDED = new Set(['failed', 'cancelled']);
function cutOutcome(job, clip) {
    if (job.status === 'succeeded') return clip.status === 'ready' ? 'ready' : clip.status === 'failed' ? 'failed' : 'pending';
    if (CUT_ENDED.has(job.status)) return clip.status === 'ready' ? 'plays' : 'failed';
    return 'pending';
}
const isMedia404 = (err) => !!(err && err.name === 'MediaApiError' && err.status === 404);
router.get('/:id/job', requireAuth, async (req, res) => {
    try {
        const jobId = String(req.query.job || '');
        if (!/^mjob_[0-9A-Za-z]{10,40}$/.test(jobId)) return res.status(400).json({ error: 'job is required' });
        if (!/^\d+$/.test(req.params.id)) return clipNotFound(res);
        // The job first, then the clip: the clip read is never older than the job it is judged with.
        let out = null, jobErr = null;
        try { out = await media.getJob(jobId); } catch (err) { jobErr = err; }
        let clip;
        try { clip = await media.getClip(req.params.id, { headers: { 'x-ov-fresh-read': '1' } }); } catch (err) {
            if (!isMedia404(err)) return mediaErr(res, err, 'Clip not found');
            // A job that could not be read proves nothing: not "deleted", and the page asks again.
            if (jobErr && !isMedia404(jobErr)) return mediaErr(res, jobErr, 'Job not found');
            const made = out && out.job;
            if (made && made.type === 'clip.cut' && Number(made.params && made.params.clip_id) === Number(req.params.id)
                && made.owner_user_id != null && String(made.owner_user_id) === String(req.user.id)) {
                return res.set('Cache-Control', cache.htmlHeaders({ private: true })).status(404).json({ error: 'This clip was deleted', code: 'clip_deleted' });
            }
            return clipNotFound(res);
        }
        if (!clip) return clipNotFound(res);
        const mine = clip.user_id != null && String(clip.user_id) === String(req.user.id);
        if (!mine && !(await canActorDeleteClip(req.user, clip))) return clipNotFound(res);
        if (jobErr) return mediaErr(res, jobErr, 'Job not found');
        const job = out && out.job;
        if (!job || job.type !== 'clip.cut' || Number(job.params && job.params.clip_id) !== Number(clip.id)) return res.status(404).json({ error: 'Job not found' });
        res.set('Cache-Control', cache.htmlHeaders({ private: true })).json({
            outcome: cutOutcome(job, clip),
            job: { id: job.id, status: job.status, attempts: job.attempts, max_attempts: job.max_attempts, error: CUT_ENDED.has(job.status) ? job.error || null : null, run_after: job.run_after || null },
            clip: { id: clip.id, status: clip.status, title: clip.title, duration_seconds: clip.duration_seconds, will_retry: !!clip.will_retry },
        });
    } catch (err) {
        mediaErr(res, err, 'Failed to read the clip job');
    }
});

module.exports = router;
module.exports._internals = { clipChannelOwnerId, clipChannel, isAiClip };
module.exports.rights = { deleteRight, visibilityRight };   // the bulk routes of a person's own media (vods.js) ask the same

'use strict';
/**
 * Creator analytics read from OpenVibe.Network (roadmap WS-E task 6). Network builds them from Live's
 * live.stream.ended events (Contracts 0.68.0 `stats`: counts only) at GET /api/v1/creators/:subject/analytics;
 * Live reads them with its service token (network.analytics.creator.read, the full figures) when
 * ANALYTICS_SOURCE=network, and merges what only Live knows per stream (coins earned, new followers, clips).
 *
 *   summaryFor(userId, days) → the shape of db.getChannelAnalyticsSummary (plus source: 'network'), or null when
 *   Network is not the source, the channel has no Network subject, or Network did not answer (the caller then
 *   uses Live's own tables). all_time stays Live's (every stream it ever ran).
 *   `listedOnly`: the public read. Network's figures only when every stream they cover is a listed one of this channel
 *   in Live now (a slot can be made unlisted after its streams ended); else null, and the caller reads Live's listed rows.
 */
const db = require('../db/database');

const NETWORK_INTERNAL_URL = (process.env.OV_NETWORK_INTERNAL_URL || 'http://127.0.0.1:4000').replace(/\/+$/, '');
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const stats = { network: 0, fallback: 0 };

const enabled = () => process.env.ANALYTICS_SOURCE === 'network';
/** The larger of Network's figure and Live's stored one (Chat's), or null when neither knows. */
const most = (a, b) => (a == null && b == null ? null : Math.max(Number(a) || 0, Number(b) || 0));

async function summaryFor(userId, days, { fetchImpl = globalThis.fetch, listedOnly = false } = {}) {
    if (!enabled()) return null;
    const r0 = await db.getDb().prepare("SELECT subject_id FROM linked_accounts WHERE service = 'network' AND user_id = ?").get(userId);
    const subject = r0 && SUBJECT_RE.test(String(r0.subject_id || '')) ? r0.subject_id : null;
    if (!subject) { stats.fallback++; return null; }
    let body;
    try {
        const principal = require('../net/network-principal');
        const res = await fetchImpl(`${NETWORK_INTERNAL_URL}/api/v1/creators/${subject}/analytics?days=${Math.min(Math.max(parseInt(days, 10) || 30, 1), 365)}`, {
            headers: { Accept: 'application/json', ...(await principal.serviceHeaders('openvibe.network')) }, signal: AbortSignal.timeout(4000),
        });
        if (res.status !== 200) { stats.fallback++; return null; }
        body = await res.json();
    } catch { stats.fallback++; return null; }
    if (!body || !body.full || !Array.isArray(body.streams)) { stats.fallback++; return null; }
    if (listedOnly) {
        const ids = [...new Set(body.streams.map((s) => Number(s.stream_id)))];
        if (!ids.every((id) => Number.isSafeInteger(id) && id > 0)) { stats.fallback++; return null; }
        const shown = ids.length ? await db.all(`SELECT s.id FROM streams s WHERE s.user_id = ? AND s.id = ANY(?) AND ${db.listedSql('s')}`, [userId, ids]) : [];
        if (shown.length !== ids.length) { stats.fallback++; return null; }
    }
    const local = new Map();
    // 12-13: the chat figures too. Network's come from live.stream.ended, sent before Chat's totals are back (Live writes
    // them a moment later, setStreamAnalyticsChatTotals), so every stream there had 0 messages; Live's stored ones are Chat's.
    const q = db.getDb().prepare('SELECT stream_id, new_followers, clips_created, coins_earned, unique_chatters, total_messages FROM stream_analytics WHERE stream_id = ?');
    for (const s of body.streams) { const row = await q.get(s.stream_id); if (row) local.set(s.stream_id, row); }
    const streams = body.streams.map((s) => {
        const l = local.get(s.stream_id) || {};
        return {
            id: s.stream_id, title: s.title, category: s.category, started_at: s.started_at, ended_at: s.ended_at, duration_seconds: s.duration_seconds,
            peak_viewers: s.peak_viewers ?? null, viewer_count: null, avg_viewers: s.avg_viewers ?? null, unique_chatters: most(s.unique_chatters, l.unique_chatters),
            total_messages: most(s.messages, l.total_messages), total_watch_minutes: s.watch_minutes ?? null,
            new_followers: l.new_followers ?? null, clips_created: l.clips_created ?? null, coins_earned: l.coins_earned ?? null,
        };
    });
    const sum = (k) => streams.reduce((n, s) => n + (Number(s[k]) || 0), 0);
    const t = body.totals || {};
    const base = await db.getChannelAnalyticsSummary(userId, days, { listedOnly });   // all_time and follower count stay Live's
    stats.network++;
    return {
        ...base,
        source: 'network',
        streams,
        summary: {
            total_streams: t.streams || 0,
            total_duration_seconds: t.stream_seconds || 0,
            peak_viewers: t.peak_viewers || 0,
            avg_viewers_per_stream: t.avg_viewers || 0,
            total_messages: Math.max(t.messages || 0, sum('total_messages')),
            total_unique_chatters: Math.max(t.unique_chatters || 0, sum('unique_chatters')),
            total_watch_minutes: t.watch_minutes || 0,
            total_new_followers: sum('new_followers'),
            total_clips: sum('clips_created'),
        },
    };
}

module.exports = { summaryFor, enabled, stats };

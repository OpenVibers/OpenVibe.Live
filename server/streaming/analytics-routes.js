/**
 * OpenVibe.Live — Stream Analytics API Routes
 *
 * Public endpoints:
 * GET /api/analytics/channel/:username         - Channel summary stats (public)
 * GET /api/analytics/channel/:username/streams  - Recent stream history with stats (public)
 * GET /api/analytics/stream/:id                - Single stream analytics + viewer chart (public)
 *
 * Streamer-only:
 * GET /api/analytics/channel/:username/dashboard - Detailed dashboard (owner only)
 * GET /api/analytics/where-from?stream=&tzo=     - Who came from where: the signed-in streamer's own streams only
 * GET /api/analytics/audience-recap?stream=      - Each place's totals after a stream (OpenRestream, LIVE_AUDIENCE_RECAP)
 * GET /api/analytics/audience-days?stream=&tz=  - The last 30 days of the stream's slot, asked of OpenRestream (same switch)
 */
'use strict';

const express = require('express');
const db = require('../db/database');
const chatReads = require('../chat/chat-reads');
const { can, isStaff } = require('../auth/permissions');
const { optionalAuth, requireAuth } = require('../auth/auth');

const router = express.Router();

// Unlisted streams (migration 0078) are on no public list, so not on these either: the channel's summary, history and
// counts leave them out (db.listedSql) for everybody but the streamer and staff, and one stream's figures and chart
// open to them, or to a read that names its slot (?slot=<name>). Stricter than
// the stream routes' unlistedStreamClosed: a stream's number alone opens none of these, named slot or not.
const seesAll = (req, userId) => !!(req.user && (Number(req.user.id) === Number(userId) || isStaff(req.user)));
// A private or unlisted agent stream's session (getStreamById's agent_hidden) opens to its streamer and staff only.
function unlistedClosed(req, stream) {
    if (seesAll(req, stream.user_id)) return false;
    if (stream.agent_hidden) return true;
    if (!stream.unlisted) return false;
    if (!stream.managed_stream_id) return true;
    return !db.unlistedSlotOpens({ id: stream.managed_stream_id, slug: stream.managed_stream_slug }, String(req.query.slot || '').slice(0, 80));
}

// ── Public: Channel summary stats ────────────────────────────
// Anyone can see aggregate stats for a channel
router.get('/channel/:username', optionalAuth, async (req, res) => {
    try {
        const channel = await db.getChannelByUsername(req.params.username);
        if (!channel) return res.status(404).json({ error: 'Channel not found' });

        const days = Math.min(parseInt(req.query.days) || 30, 365);
        const listedOnly = !seesAll(req, channel.user_id);
        // WS-E task 6: from Network's creator analytics when ANALYTICS_SOURCE=network, else (or on any failure) Live's tables.
        const data = (await require('../analytics/network-analytics').summaryFor(channel.user_id, days, { listedOnly }))
            || await db.getChannelAnalyticsSummary(channel.user_id, days, { listedOnly });

        // Public view — return summary + stream list (no revenue data)
        res.json({
            username: channel.username,
            display_name: channel.display_name || channel.username,
            avatar_url: channel.avatar_url,
            summary: data.summary,
            all_time: data.all_time,
            streams: data.streams.map(s => ({
                id: s.id,
                title: s.title,
                category: s.category,
                started_at: s.started_at,
                ended_at: s.ended_at,
                duration_seconds: s.duration_seconds,
                peak_viewers: s.peak_viewers,
                ai_peak_viewers: s.ai_peak_viewers || 0,
                avg_viewers: s.avg_viewers ? Math.round(s.avg_viewers * 10) / 10 : null,
                ai_avg_viewers: s.ai_avg_viewers ? Math.round(s.ai_avg_viewers * 10) / 10 : 0,
                unique_chatters: s.unique_chatters,
                total_messages: s.total_messages,
            })),
        });
    } catch (err) {
        console.error('[Analytics] Channel summary error:', err.message);
        res.status(500).json({ error: 'Failed to load analytics' });
    }
});

// ── Public: Stream history with stats ────────────────────────
router.get('/channel/:username/streams', optionalAuth, async (req, res) => {
    try {
        const channel = await db.getChannelByUsername(req.params.username);
        if (!channel) return res.status(404).json({ error: 'Channel not found' });

        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 20));
        const offset = (page - 1) * limit;
        const listed = seesAll(req, channel.user_id) ? '' : ` AND ${db.listedSql('s')}`;

        const streams = await db.all(`
            SELECT s.id, s.title, s.category, s.started_at, s.ended_at, s.duration_seconds,
                   s.peak_viewers, s.ai_peak_viewers, s.viewer_count, s.thumbnail_url,
                   sa.avg_viewers, sa.ai_avg_viewers, sa.unique_chatters, sa.total_messages, sa.clips_created
            FROM streams s
            LEFT JOIN stream_analytics sa ON sa.stream_id = s.id
            WHERE s.user_id = ? AND s.duration_seconds > 0${listed}
            ORDER BY s.started_at DESC
            LIMIT ? OFFSET ?
        `, [channel.user_id, limit, offset]);

        const countRow = await db.get(
            `SELECT COUNT(*) as cnt FROM streams s WHERE s.user_id = ? AND s.duration_seconds > 0${listed}`,
            [channel.user_id]
        );

        res.json({
            streams,
            page,
            limit,
            total: countRow?.cnt || 0,
            total_pages: Math.ceil((countRow?.cnt || 0) / limit),
        });
    } catch (err) {
        console.error('[Analytics] Stream history error:', err.message);
        res.status(500).json({ error: 'Failed to load stream history' });
    }
});

// ── Streamer-only: who came from where (server/analytics/where-from.js) ──
// Only the streamer's own streams: another's stream number answers 404 as if it had none. tz is the browser's
// time zone by name, so "by hour" is the streamer's own clock on the day of each stream.
router.get('/where-from', requireAuth, async (req, res) => {
    try {
        const stream = req.query.stream != null ? parseInt(req.query.stream, 10) : null;
        if (stream != null && !(stream > 0)) return res.status(400).json({ error: 'Invalid stream' });
        const data = await require('../analytics/where-from').report(req.user.id, stream, { timeZone: typeof req.query.tz === 'string' ? req.query.tz : 'UTC' });
        if (!data) return res.status(404).json({ error: 'Stream not found' });
        res.set('Cache-Control', 'private, no-store');
        res.json(data);
    } catch (err) {
        console.error('[Analytics] where-from error:', err.message);
        res.status(500).json({ error: 'Failed to load who came from where' });
    }
});

// ── Streamer-only: each place's totals after a stream, from OpenRestream (server/openre/audience-recap.js) ──
// The card on Go live's end screen and the Where from tab. Off (LIVE_AUDIENCE_RECAP): { recap: null }. Another
// streamer's stream answers 404; without ?stream= it is the caller's newest stream that has a card.
router.get('/audience-recap', requireAuth, async (req, res) => {
    try {
        const stream = req.query.stream != null && req.query.stream !== '' ? parseInt(req.query.stream, 10) : null;
        if (stream != null && !(stream > 0)) return res.status(400).json({ error: 'Invalid stream' });
        const data = await require('../openre/audience-recap').forStream(req.user.id, stream);
        if (!data) return res.status(404).json({ error: 'Stream not found' });
        res.set('Cache-Control', 'private, no-store');
        res.json(data);
    } catch (err) {
        console.error('[Analytics] audience-recap error:', err.message);
        res.status(500).json({ error: 'Failed to load who came from where' });
    }
});

// ── Streamer-only: the last 30 days of the stream's slot, from OpenRestream (server/openre/audience-days.js) ──
// In the Where from tab itself: nobody is sent to openre.stream. tz is the browser's time zone by name, checked here.
// Nothing to show: { days: null } and the box stays hidden. Another streamer's stream answers 404.
router.get('/audience-days', requireAuth, async (req, res) => {
    try {
        const days = require('../openre/audience-days');
        const stream = req.query.stream != null && req.query.stream !== '' ? parseInt(req.query.stream, 10) : null;
        if (stream != null && !(stream > 0)) return res.status(400).json({ error: 'Invalid stream' });
        const tz = days.zoneOf(req.query.tz);
        if (!tz) return res.status(400).json({ error: 'Invalid time zone' });
        const data = await days.forStream(req.user.id, stream, tz);
        if (!data) return res.status(404).json({ error: 'Stream not found' });
        res.set('Cache-Control', 'private, no-store');
        res.json(data);
    } catch (err) {
        console.error('[Analytics] audience-days error:', err.message);
        res.status(500).json({ error: 'Failed to load the last 30 days' });
    }
});

// ── Public: Single stream analytics with viewer chart ────────
router.get('/stream/:id', optionalAuth, async (req, res) => {
    try {
        const streamId = parseInt(req.params.id);
        if (!streamId) return res.status(400).json({ error: 'Invalid stream ID' });

        const stream = await db.getStreamById(streamId);
        if (!stream || unlistedClosed(req, stream)) return res.status(404).json({ error: 'Stream not found' });
        const agentSession = stream.managed_stream_kind === 'agent';

        // Get or compute analytics
        let analytics = await db.getStreamAnalytics(streamId);
        if (!analytics && !stream.is_live) {
            // Compute on demand for old streams without cached analytics
            analytics = await db.computeAndCacheStreamAnalytics(streamId);
        }

        // Get viewer snapshots for the chart
        const snapshots = await db.getViewerSnapshots(streamId);

        // Get the user info for display
        const user = await db.getUserById(stream.user_id);
        // Made unlisted while these were read: the answer follows the switch as it is now.
        if (!seesAll(req, stream.user_id) && unlistedClosed(req, (await db.getStreamById(streamId)) || { unlisted: true })) {
            return res.status(404).json({ error: 'Stream not found' });
        }
        // An agent session's answer is this reader's only: it may be made private in the next second.
        if (agentSession) res.set('Cache-Control', 'private, no-store');

        res.json({
            stream: {
                id: stream.id,
                title: stream.title,
                category: stream.category,
                started_at: stream.started_at,
                ended_at: stream.ended_at,
                duration_seconds: stream.duration_seconds,
                peak_viewers: stream.peak_viewers,
                ai_peak_viewers: stream.ai_peak_viewers || 0,
                is_live: !!stream.is_live,
            },
            streamer: {
                username: user?.username,
                display_name: user?.display_name || user?.username,
                avatar_url: user?.avatar_url,
            },
            analytics: analytics ? {
                avg_viewers: Math.round((analytics.avg_viewers || 0) * 10) / 10,
                peak_viewers: analytics.peak_viewers,
                ai_avg_viewers: Math.round((analytics.ai_avg_viewers || 0) * 10) / 10,
                ai_peak_viewers: analytics.ai_peak_viewers || 0,
                unique_chatters: analytics.unique_chatters,
                total_messages: analytics.total_messages,
                total_watch_minutes: analytics.total_watch_minutes,
                new_followers: analytics.new_followers,
                clips_created: analytics.clips_created,
            } : null,
            viewer_chart: snapshots.map(s => ({
                t: s.recorded_at,
                v: s.viewer_count,
                ai: s.ai_viewer_count || 0,
                c: s.chat_messages_5m,
            })),
        });
    } catch (err) {
        console.error('[Analytics] Stream detail error:', err.message);
        res.status(500).json({ error: 'Failed to load stream analytics' });
    }
});

// ── Streamer-only: Detailed dashboard ────────────────────────
// Shows extra data like watch minutes, coins, followers over time
router.get('/channel/:username/dashboard', optionalAuth, async (req, res) => {
    try {
        const channel = await db.getChannelByUsername(req.params.username);
        if (!channel) return res.status(404).json({ error: 'Channel not found' });

        // Only the channel owner (or admin) can see the dashboard
        const isOwner = req.user && (req.user.id === channel.user_id || can(req.user, 'staff.streams.manage'));
        if (!isOwner) return res.status(403).json({ error: 'Access denied' });

        const days = Math.min(parseInt(req.query.days) || 30, 365);
        // WS-E task 6: from Network's creator analytics when ANALYTICS_SOURCE=network, else (or on any failure) Live's tables.
        const data = (await require('../analytics/network-analytics').summaryFor(channel.user_id, days)) || await db.getChannelAnalyticsSummary(channel.user_id, days);

        // Add streamer-only data: watch minutes, coins earned, follower growth
        const streams = data.streams.map(s => ({
            ...s,
            total_watch_minutes: s.total_watch_minutes,
            coins_earned: s.coins_earned,
            new_followers: s.new_followers,
        }));

        // Top chatters for the period, from OpenVibe.Chat (Live's own tables when Live runs chat).
        // Chat groups by user/anon/relay; the dashboard wants registered chatters, hence the filter.
        const cutoff = new Date(Date.now() - days * 86400000).toISOString();
        const topChatters = ((await chatReads.topChatters({ channelUserId: channel.user_id, since: Date.parse(cutoff), limit: 20 })) || [])
            .filter(r => r.user_id != null)
            .slice(0, 20)
            .map(r => ({ user_id: r.user_id, username: r.username, message_count: Number(r.count) }));

        // Top watchers by watch time
        const topWatchers = await db.all(`
            SELECT wt.user_id, u.username, u.display_name, COALESCE(SUM(wt.minutes_watched), 0)::bigint AS total_minutes
            FROM watch_time wt
            JOIN users u ON u.id = wt.user_id
            JOIN streams s ON wt.stream_id = s.id
            WHERE s.user_id = ? AND s.started_at >= ?
            GROUP BY wt.user_id, u.username, u.display_name
            ORDER BY total_minutes DESC
            LIMIT 20
        `, [channel.user_id, cutoff]);

        res.json({
            ...data,
            streams,
            top_chatters: topChatters,
            top_watchers: topWatchers,
        });
    } catch (err) {
        console.error('[Analytics] Dashboard error:', err.message);
        res.status(500).json({ error: 'Failed to load dashboard' });
    }
});

module.exports = router;

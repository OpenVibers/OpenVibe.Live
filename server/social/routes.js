'use strict';
/**
 * /api/social — channel social links (server/social/links.js) and their rich previews (server/social/preview.js).
 *
 *   GET /api/social/catalog                        the platforms a link can be (name, icon, color, handle input)
 *   GET /api/social/preview/:username/:index       the preview of one link a channel saved or is connected to
 *
 * Previews fetch only links a channel shows (addressed by channel and position), never a URL from the query, so
 * this cannot be used to make the server fetch arbitrary addresses. Answers are cached on the server and for
 * five minutes in browsers and at the edge — except OpenVibe profile previews, which are no-store
 * everywhere (review #1624 (2)): a profile can go private at any moment and its inventory must stop
 * showing at once (Network's authoritative route is no-store too).
 */
const express = require('express');
const db = require('../db/database');
const { channelSocialLinks, catalog } = require('./links');
const { preview, forPage, kickFallbackThumbnail } = require('./preview');
const cache = require('openvibe-shared/cache-policy');

const router = express.Router();

// The Kick cover's one read (preview.js kickFallbackThumbnail): each live stream of the owner with what the live cards
// gate on, joined to each enabled Kick destination of that stream's own slot (NULL slot to NULL slot, as the restream
// manager picks them, db.getRestreamDestinationsForSlot), and whether anyone may see its pictures (unlisted and slot kind,
// as db.getStreamPictureGate reads them for the thumbnail route). The stream key is compared with the running session's
// snapshot by its SHA-256 only: this public route never holds the key itself, and neither leaves the process.
const KICK_COVER_SQL = `SELECT s.id, s.user_id, s.managed_stream_id, s.is_live, s.is_nsfw, s.content_labels, s.thumbnail_url,
        m.is_nsfw AS managed_nsfw, m.content_labels AS managed_labels,
        (s.kept_unlisted OR COALESCE(m.unlisted, false)) AS unlisted, COALESCE(m.kind, 'normal') AS slot_kind,
        u.is_banned AS owner_banned, c.force_nsfw AS channel_force_nsfw,
        a.visibility AS agent_visibility, a.curtain_up AS agent_curtain_up,
        d.id AS dest_id, d.platform AS dest_platform, d.enabled AS dest_enabled, d.user_id AS dest_user_id,
        d.channel_url AS dest_channel_url, d.server_url AS dest_server_url,
        encode(sha256(convert_to(d.stream_key, 'UTF8')), 'hex') AS dest_key_sha256
    FROM streams s
    JOIN users u ON u.id = s.user_id
    LEFT JOIN channels c ON c.id = s.channel_id
    LEFT JOIN managed_streams m ON m.id = s.managed_stream_id
    LEFT JOIN agent_streams a ON a.managed_stream_id = s.managed_stream_id
    JOIN restream_destinations d ON d.user_id = s.user_id AND d.platform = 'kick' AND d.enabled = 1
        AND d.managed_stream_id IS NOT DISTINCT FROM s.managed_stream_id
    WHERE s.user_id = ? AND s.is_live = 1
    ORDER BY s.started_at DESC, d.id`;

router.get('/catalog', (req, res) => {
    res.set('Cache-Control', 'public, max-age=3600');
    res.json({ platforms: catalog() });
});

router.get('/preview/:username/:index', async (req, res) => {
    try {
        const channel = await db.getChannelByUsername(String(req.params.username || ''));
        if (!channel) return res.status(404).json({ error: 'Channel not found' });
        const i = Number.parseInt(req.params.index, 10);
        const { links } = await channelSocialLinks(channel, db);
        const link = Number.isInteger(i) && i >= 0 ? links[i] : null;
        if (!link) return res.status(404).json({ error: 'No such link' });
        if (link.preview === false) return res.json({ kind: link.kind, url: link.url, items: [], disabled: true });
        const p = await preview(link);
        const page = forPage(p);
        // Kick restream fallback (M3-1220-A): after forPage on purpose - our own live capture is a same-origin
        // short-lived URL and must never go through the 24h image proxy. The cover binds to the live-acked restream
        // session of that very stream to that very enabled Kick destination of its own slot, running that row as it
        // stands (preview.js kickFallbackThumbnail). The stream and destination rows come from ONE statement and the
        // manager's sessions are read after it with no await in between, so a stop, edit, reassignment or ban that
        // landed during the lookup wins, and a frame that rotated meanwhile is simply the current one (review, 12-21).
        let fallbackApplied = false;
        const kickLive = link.kind === 'kick' && page.live && page.live.live;
        if (kickLive && !page.live.thumbnail) {
            try {
                const rows = await db.all(KICK_COVER_SQL, [channel.user_id]);
                const manager = require('../streaming/restream-manager');
                const thumb = kickFallbackThumbnail({ url: link.url, rows, sessions: manager.sessions });
                if (thumb) { page.live.thumbnail = thumb; fallbackApplied = true; }
            } catch { /* the card still renders live without a picture */ }
        }
        // An ended or rotated cover must not linger: fallback answers are private and short-lived, never the five-minute
        // public preview cache. A live Kick card still without a picture is kept 30 s too, so an open card that asks
        // again (channel-socials.js) gets the cover once the restream is up, not five minutes later.
        // OpenVibe profile previews are no-store (review #1624 (2)): a profile can go private at any moment.
        res.set('Cache-Control', link.kind === 'openvibe' ? 'no-store' : fallbackApplied ? 'private, max-age=30' : kickLive && !page.live.thumbnail ? 'public, max-age=30' : 'public, max-age=300');
        res.json(page);
    } catch (err) {
        console.error('[Social] preview error:', err.message);
        res.status(500).json({ error: 'Preview failed' });
    }
});

/**
 * X's own timeline embed, alone in a page of ours so X's script never runs on the channel page: the channel page
 * frames this only after the viewer asks for it. Its CSP allows X's widget script and frames and nothing else.
 */
function xTimelinePage(req, res) {
    const h = String(req.query.h || '');
    if (!/^[A-Za-z0-9_]{1,15}$/.test(h)) return res.status(400).type('text/plain').send('bad handle');
    res.set('Content-Security-Policy', "default-src 'none'; script-src https://platform.twitter.com; frame-src https://platform.twitter.com https://syndication.twitter.com; img-src https: data:; style-src 'unsafe-inline' https://platform.twitter.com; frame-ancestors 'self'");
    res.set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 }));
    res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"><meta name="robots" content="noindex"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>html,body{margin:0;background:transparent;color:#e7e9ea;font:14px system-ui,sans-serif}a{color:#1d9bf0}</style></head>
<body><a class="twitter-timeline" data-theme="dark" data-chrome="noheader nofooter noborders transparent" data-height="520" href="https://twitter.com/${h}">Posts by @${h}</a>
<script async src="https://platform.twitter.com/widgets.js" charset="utf-8"></script></body></html>`);
}

module.exports = { router, xTimelinePage };

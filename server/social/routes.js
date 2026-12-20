'use strict';
/**
 * /api/social — channel social links (server/social/links.js) and their rich previews (server/social/preview.js).
 *
 *   GET /api/social/catalog                        the platforms a link can be (name, icon, color, handle input)
 *   GET /api/social/preview/:username/:index       the preview of one link a channel saved or is connected to
 *
 * Previews fetch only links a channel shows (addressed by channel and position), never a URL from the query, so
 * this cannot be used to make the server fetch arbitrary addresses. Answers are cached on the server and for
 * five minutes in browsers and at the edge.
 */
const express = require('express');
const db = require('../db/database');
const { channelSocialLinks, catalog } = require('./links');
const { preview, forPage, kickFallbackThumbnail } = require('./preview');
const cache = require('openvibe-shared/cache-policy');

const router = express.Router();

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
        // Kick restream fallback (M3-1220-A): after forPage on purpose - our own live thumbnail is a
        // same-origin short-lived capture URL and must never go through the 24h image proxy. The cover
        // binds to VERIFIED Kick output for that stream (review, 12-20): a live-acked local restream
        // session (its at-start destination snapshot is the output actually running) or an OpenRestream
        // active destination sampled inside this broadcast. Merely having an enabled destination row -
        // different slot, unstarted, failed, stopped, or since edited - proves no output.
        let fallbackApplied = false;
        if (link.kind === 'kick' && page.live && page.live.live && !page.live.thumbnail) {
            try {
                const streams = await db.all(`SELECT s.id, s.user_id, s.managed_stream_id, s.is_live, s.is_nsfw, s.content_labels, s.thumbnail_url, s.started_at,
                               m.is_nsfw AS managed_nsfw, m.content_labels AS managed_labels,
                               u.is_banned AS owner_banned, c.force_nsfw AS channel_force_nsfw,
                               a.visibility AS agent_visibility, a.curtain_up AS agent_curtain_up
                        FROM streams s
                        JOIN users u ON u.id = s.user_id
                        LEFT JOIN channels c ON c.id = s.channel_id
                        LEFT JOIN managed_streams m ON m.id = s.managed_stream_id
                        LEFT JOIN agent_streams a ON a.managed_stream_id = s.managed_stream_id
                        WHERE s.user_id = ? AND s.is_live = 1 ORDER BY s.started_at DESC`, [channel.user_id]);
                const outputs = [];
                try {
                    const manager = require('../streaming/restream-manager');
                    for (const sess of manager.sessions.values()) {
                        if (sess && sess.status === 'live' && sess.destination && String(sess.destination.platform || '').toLowerCase() === 'kick') {
                            outputs.push({ streamId: sess.streamId, url: sess.destination.channel_url, userId: sess.destination.user_id });
                        }
                    }
                } catch { /* no local manager readable: OpenRestream proof below still stands */ }
                try {
                    const dv = require('../openre/destination-viewers');
                    for (const st of streams) {
                        if (!st.managed_stream_id) continue;
                        const { destinations } = await dv.destinationsForSlot(st.managed_stream_id, { streamId: st.id, startedAt: st.started_at });
                        for (const d of destinations || []) {
                            if (d && String(d.platform || '').toLowerCase() === 'kick' && d.channel_ref) {
                                outputs.push({ streamId: st.id, url: `https://kick.com/${encodeURIComponent(String(d.channel_ref))}`, userId: st.user_id });
                            }
                        }
                    }
                } catch { /* OpenRestream unreadable: the local session proof above still stands */ }
                const thumb = kickFallbackThumbnail({ url: link.url, streams, outputs });
                if (thumb) { page.live.thumbnail = thumb; fallbackApplied = true; }
            } catch { /* the card still renders live without a picture */ }
        }
        // An ended or rotated cover must not linger: fallback answers are private and short-lived, never
        // the five-minute public preview cache (the client also drops a cover image that fails to load).
        res.set('Cache-Control', fallbackApplied ? 'private, max-age=30' : 'public, max-age=300');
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

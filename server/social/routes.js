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
        // binds to VERIFIED Kick output for that stream (dot review rounds 1-2, 12-20): a local restream
        // session the manager has live-acked whose at-start snapshot AND current destination row agree
        // on this channel (edited or re-keyed mid-session disagrees and yields no cover; restart
        // refreshes the snapshot in the manager), or - only when no local proof covers it - an
        // OpenRestream active destination: identity from the owner's enabled Kick destination rows for
        // the slot (viewer rows carry no channel field and prove nothing alone), activity from a viewer
        // row sampled strictly inside this broadcast. Output and visibility are rechecked after the
        // awaited reads, so a normal stop during the lookup cannot return the old cover.
        let fallbackApplied = false;
        if (link.kind === 'kick' && page.live && page.live.live && !page.live.thumbnail) {
            const streamSql = `SELECT s.id, s.user_id, s.managed_stream_id, s.is_live, s.is_nsfw, s.content_labels, s.thumbnail_url, s.started_at,
                               m.is_nsfw AS managed_nsfw, m.content_labels AS managed_labels,
                               u.is_banned AS owner_banned, c.force_nsfw AS channel_force_nsfw,
                               a.visibility AS agent_visibility, a.curtain_up AS agent_curtain_up
                        FROM streams s
                        JOIN users u ON u.id = s.user_id
                        LEFT JOIN channels c ON c.id = s.channel_id
                        LEFT JOIN managed_streams m ON m.id = s.managed_stream_id
                        LEFT JOIN agent_streams a ON a.managed_stream_id = s.managed_stream_id
                        WHERE s.user_id = ? AND s.is_live = 1 ORDER BY s.started_at DESC`;
            const localOutputs = (destRows) => {
                const out = [];
                try {
                    const manager = require('../streaming/restream-manager');
                    const byId = new Map((destRows || []).map((d) => [Number(d.id), d]));
                    for (const sess of manager.sessions.values()) {
                        if (!sess || sess.status !== 'live' || !sess.destination || String(sess.destination.platform || '').toLowerCase() !== 'kick') continue;
                        const row = byId.get(Number(sess.destId));
                        if (!row || !Number(row.enabled)) continue;
                        if (kickUrlKey(row.channel_url) !== kickUrlKey(sess.destination.channel_url)) continue;
                        out.push({ streamId: sess.streamId, url: sess.destination.channel_url, userId: sess.destination.user_id });
                    }
                } catch { /* no local manager readable: OpenRestream proof below still stands */ }
                return out;
            };
            const openreOutputs = async (streams, destRows) => {
                const out = [];
                try {
                    const dv = require('../openre/destination-viewers');
                    const mine = (streams || []).filter((st) => st.managed_stream_id);
                    const settled = await Promise.allSettled(mine.map((st) => dv.destinationsForSlot(st.managed_stream_id, { streamId: st.id, startedAt: st.started_at })));
                    settled.forEach((r, i) => {
                        if (r.status !== 'fulfilled') return;
                        const st = mine[i];
                        const from = dv._atMs(st.started_at);
                        const active = (r.value.destinations || []).some((d) => {
                            if (!d || String(d.platform || '').toLowerCase() !== 'kick') return false;
                            const at = dv._atMs(d.at);
                            return at != null && (from == null || at >= from);
                        });
                        if (!active) return;
                        for (const row of destRows || []) {
                            if (row.managed_stream_id != null && Number(row.managed_stream_id) !== Number(st.managed_stream_id)) continue;
                            out.push({ streamId: st.id, url: row.channel_url, userId: st.user_id });
                        }
                    });
                } catch { /* OpenRestream unreadable: the local session proof above still stands */ }
                return out;
            };
            const { kickUrlKey } = require('./preview');
            try {
                const destRows = await db.all("SELECT id, platform, channel_url, enabled, user_id, managed_stream_id FROM restream_destinations WHERE user_id = ? AND platform = 'kick'", [channel.user_id]);
                let streams = await db.all(streamSql, [channel.user_id]);
                let outputs = localOutputs(destRows);
                let thumb = kickFallbackThumbnail({ url: link.url, streams, outputs });
                if (!thumb) {
                    const extra = await openreOutputs(streams, destRows);
                    if (extra.length) { outputs = outputs.concat(extra); thumb = kickFallbackThumbnail({ url: link.url, streams, outputs }); }
                }
                if (thumb) {
                    // Recheck after the awaits: a stop, edit or ban that landed during the lookup wins.
                    const fresh = await db.all(streamSql, [channel.user_id]);
                    const still = new Set(fresh.map((s) => Number(s.id)));
                    const rechecked = outputs.filter((o) => still.has(Number(o.streamId)));
                    const localNow = localOutputs(destRows).filter((o) => still.has(Number(o.streamId)));
                    const merged = localNow.concat(rechecked.filter((o) => !localNow.some((l) => Number(l.streamId) === Number(o.streamId) && kickUrlKey(l.url) === kickUrlKey(o.url))));
                    if (kickFallbackThumbnail({ url: link.url, streams: fresh, outputs: merged }) === thumb) {
                        page.live.thumbnail = thumb;
                        fallbackApplied = true;
                    }
                }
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

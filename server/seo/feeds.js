'use strict';
/**
 * RSS and Atom feeds for Live's public listings (plan seo-agents-1216: feeds on every listing), built with
 * openvibe-shared/seo.feedXml:
 *
 *   /feed.xml, /feed.atom                  newest public Content: VODs, people's clips and people's pastes
 *   /vods/feed.xml, /vods/feed.atom        newest public VODs
 *   /clips/feed.xml, /clips/feed.atom      newest public clips people took
 *   /pastes/feed.xml, /pastes/feed.atom    newest public pastes (canonically on OpenVibe.Community)
 *   /@<username>/feed.xml, .atom           a channel's videos, or ?section=clips|clips-taken|pastes
 *
 * Public, finished items only; AI clips/moments stay out of these people-first listings (they have /moments).
 * Each response is public, max-age=300, with an ETag (If-None-Match → 304). The matching <link rel="alternate">
 * tags are emitted on the listing pages by server/seo/pages.js.
 */
const crypto = require('node:crypto');
const seo = require('openvibe-shared/seo');
const media = require('../media-client');
const pastesClient = require('../pastes-client');
const lookups = require('../media-proxy/lookups');
const { videoUrl } = require('../web/video-url');
const { SITE_NAME, baseUrl, _channelAccount, _pub, pasteHref, isAiClip } = require('./pages');

const MAX_ITEMS = 30;
const SECTIONS = new Set(['videos', 'clips', 'clips-taken', 'pastes']);
const SECTION_LABEL = { videos: 'Videos', clips: 'Clips', 'clips-taken': 'Clips taken', pastes: 'Pastes' };
const clean = (s, n) => { const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return n && t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t; };
const iso = (v) => { if (!v) return undefined; const d = new Date(String(v).includes('T') ? v : `${String(v).replace(' ', 'T')}Z`); return Number.isNaN(d.getTime()) ? undefined : d.toISOString(); };
const duration = (s) => {
    const sec = Math.max(0, Math.round(Number(s) || 0));
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
    return h ? `${h}h ${String(m).padStart(2, '0')}m` : (sec ? `${m}m` : '');
};
const itemOf = (fields) => {
    const out = { title: clean(fields.title, 200) || 'OpenVibe.Live', link: fields.link, guid: fields.guid, description: clean(fields.description || '', 500) };
    const at = iso(fields.at);
    if (at) { out.published = at; out.updated = at; }
    return out;
};

async function contentItems() {
    const out = await require('../content/feed').page('content', { limit: MAX_ITEMS, sort: 'new' });
    return (out && out.items || []).slice(0, MAX_ITEMS).map((it) => {
        const link = it.kind === 'paste' ? pasteHref(it.id) : seo.absolute(it.href, baseUrl());
        return itemOf({ title: it.title || (it.kind === 'paste' ? 'Paste' : 'Stream recording'), link, guid: `urn:openvibe.live:${it.kind}:${it.id}`,
            description: it.excerpt || (it.channel && it.channel.display_name ? `By ${it.channel.display_name}` : ''), at: it.created_at });
    }).filter((x) => x.link);
}

async function vodItems(filter = null) {
    const q = filter || {};
    const r = await media.listVods({ limit: MAX_ITEMS, offset: 0, order: 'newest', ...q }, { timeoutMs: 5000, whole: true });
    return ((r && r.vods) || []).filter((v) => _pub(v) && !v.is_recording && v.status !== 'failed' && v.status !== 'recording').slice(0, MAX_ITEMS).map((v) => itemOf({
        title: v.title || 'Stream recording', link: videoUrl('vod', v.id, null, v.watch_id), guid: `urn:openvibe.live:vod:${v.id}`,
        description: [v.display_name || v.username, duration(v.duration_seconds ?? v.duration), v.description].filter(Boolean).join(' · '), at: v.created_at,
    })).filter((x) => x.link);
}

async function clipItems(filter = null) {
    const q = filter || {};
    const r = await media.listClips({ limit: MAX_ITEMS, offset: 0, auto_generated: 0, ...q }, { timeoutMs: 5000 });
    return ((r && r.clips) || []).filter((c) => _pub(c) && (!c.status || c.status === 'ready') && !isAiClip(c)).slice(0, MAX_ITEMS).map((c) => itemOf({
        title: c.title || 'Clip', link: videoUrl('clip', c.id, null, c.watch_id), guid: `urn:openvibe.live:clip:${c.id}`,
        description: [c.display_name || c.username || c.streamer_username, duration(c.duration_seconds ?? c.duration), c.description].filter(Boolean).join(' · '), at: c.created_at,
    })).filter((x) => x.link);
}

async function pasteItems(filter = null) {
    const q = filter || {};
    const r = await pastesClient.listPastes({ limit: MAX_ITEMS, offset: 0, visibility: 'public', origin: 'user', ...q });
    return ((r && r.pastes) || []).filter((p) => p && p.visibility === 'public' && !p.burn_after_read && p.slug).slice(0, MAX_ITEMS).map((p) => itemOf({
        title: p.title || 'Paste', link: pasteHref(p.slug), guid: `urn:openvibe.live:paste:${p.slug}`,
        description: [p.username || p.author, p.language, p.type === 'screenshot' ? 'image paste' : clean(p.content || '', 260)].filter(Boolean).join(' · '), at: p.created_at,
    })).filter((x) => x.link);
}

async function channelFeed(username, sectionName) {
    const acct = await _channelAccount(username, null);
    if (!acct || acct.banned) return null;
    const section = SECTIONS.has(sectionName) ? sectionName : 'videos';
    let items;
    if (section === 'videos') items = await vodItems({ user_id: acct.userId });
    else if (section === 'clips') items = await clipItems({ channel_user_id: acct.userId });
    else if (section === 'clips-taken') items = await clipItems({ user_id: acct.userId });
    else {
        const r = await lookups.userPastes({ id: acct.userId, username: acct.username }, { limit: MAX_ITEMS, offset: 0 });
        items = ((r && r.pastes) || []).filter((p) => p && _pub(p) && p.slug).slice(0, MAX_ITEMS).map((p) => itemOf({
            title: p.title || 'Paste', link: pasteHref(p.slug), guid: `urn:openvibe.live:paste:${p.slug}`,
            description: [p.language, clean(p.content || '', 260)].filter(Boolean).join(' · '), at: p.created_at,
        })).filter((x) => x.link);
    }
    const b = baseUrl();
    const query = section === 'videos' ? '' : `?section=${section}`;
    return {
        title: `${acct.displayName} — ${SECTION_LABEL[section]} on ${SITE_NAME}`,
        link: `${b}/@${encodeURIComponent(acct.username)}${query}`,
        description: `New ${SECTION_LABEL[section].toLowerCase()} from ${acct.displayName} (@${acct.username}) on ${SITE_NAME}.`,
        selfBase: `${b}/@${encodeURIComponent(acct.username)}/feed`,
        selfQuery: query,
        items,
    };
}

const LISTINGS = {
    content: () => ({ title: `${SITE_NAME} — new content`, link: `${baseUrl()}/content`, description: 'New recordings, clips and pastes from the people of OpenVibe.Live.', selfBase: `${baseUrl()}/feed`, selfQuery: '', items: contentItems }),
    vods: () => ({ title: `${SITE_NAME} — new VODs`, link: `${baseUrl()}/vods`, description: 'New recorded live streams (VODs) on OpenVibe.Live.', selfBase: `${baseUrl()}/vods/feed`, selfQuery: '', items: vodItems }),
    clips: () => ({ title: `${SITE_NAME} — new clips`, link: `${baseUrl()}/clips`, description: 'New clips people took from live streams on OpenVibe.Live.', selfBase: `${baseUrl()}/clips/feed`, selfQuery: '', items: clipItems }),
    pastes: () => ({ title: `${SITE_NAME} — new pastes`, link: `${baseUrl()}/pastes`, description: 'New public pastes shared by the people of OpenVibe.Live.', selfBase: `${baseUrl()}/pastes/feed`, selfQuery: '', items: pasteItems }),
};

async function feedXmlFor(kind, format, req) {
    let spec = null;
    if (kind === 'channel') {
        const username = String(req.params && req.params.username || '');
        const section = req.query && typeof req.query.section === 'string' ? req.query.section : 'videos';
        if (!/^[A-Za-z0-9_]{3,24}$/.test(username)) return null;
        spec = await channelFeed(username, section);
    } else {
        const make = LISTINGS[kind];
        if (!make) return null;
        const base = make();
        spec = { ...base, items: await base.items() };
    }
    if (!spec) return null;
    const items = (await spec.items).filter((x) => x && x.link).slice(0, MAX_ITEMS);
    return {
        xml: seo.feedXml({
            title: spec.title, link: spec.link, description: spec.description, language: 'en',
            selfUrl: `${spec.selfBase}.${format === 'atom' ? 'atom' : 'xml'}${spec.selfQuery || ''}`,
            publisher: { name: SITE_NAME, url: baseUrl() }, items,
        }, { format }),
        format,
    };
}

function handler(kind, format) {
    return async (req, res) => {
        try {
            const out = await feedXmlFor(kind, format, req);
            if (!out) return res.status(404).type('text/plain').send('Not found');
            const etag = `"${crypto.createHash('sha256').update(out.xml).digest('hex').slice(0, 32)}"`;
            res.type(format === 'atom' ? 'application/atom+xml; charset=utf-8' : 'application/rss+xml; charset=utf-8');
            res.set('Cache-Control', 'public, max-age=300');
            res.set('ETag', etag);
            const inm = req.headers && req.headers['if-none-match'];
            if (inm && String(inm).split(',').some((t) => t.trim() === etag || t.trim() === `W/${etag}`)) return res.status(304).end();
            return res.send(out.xml);
        } catch (err) {
            console.warn('[SEO] feed failed:', err && err.message);
            return res.status(503).type('text/plain').send('Feeds are unavailable right now.');
        }
    };
}

function register(app) {
    app.get('/feed.xml', handler('content', 'rss'));
    app.get('/feed.atom', handler('content', 'atom'));
    app.get('/vods/feed.xml', handler('vods', 'rss'));
    app.get('/vods/feed.atom', handler('vods', 'atom'));
    app.get('/clips/feed.xml', handler('clips', 'rss'));
    app.get('/clips/feed.atom', handler('clips', 'atom'));
    app.get('/pastes/feed.xml', handler('pastes', 'rss'));
    app.get('/pastes/feed.atom', handler('pastes', 'atom'));
    app.get('/@:username/feed.xml', handler('channel', 'rss'));
    app.get('/@:username/feed.atom', handler('channel', 'atom'));
}

module.exports = { register, handler, feedXmlFor };

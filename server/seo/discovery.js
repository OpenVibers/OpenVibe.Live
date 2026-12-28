/**
 * Discovery files: /sitemap.xml, /robots.txt, /llms.txt and /llms-full.txt, built with
 * openvibe-shared/seo from what Live knows (the VODs and clips Media holds, the docs folder).
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const seo = require('openvibe-shared/seo');
const cache = require('openvibe-shared/cache-policy');
const db = require('../db/database');
const media = require('../media-client');
const { SITE_NAME, baseUrl, isAiClip } = require('./pages');

const DOCS_DIR = process.env.OV_APP_ROOT ? path.join(process.env.OV_APP_ROOT, 'docs') : path.join(__dirname, '../../docs');
const DISCOVERY_MAX_AGE = 3600;   // seconds, for every file here

// ── Dynamic sitemap.xml (cached ~1h) ────────────────────────────────────────────────────────
let _sitemap = null, _sitemapAt = 0, _sitemapLiveSignature = '';
let _sitemapChannels = [];
// Every availability/name/ban eviction bumps the epoch and drops the cache. A rebuild only publishes into the
// epoch it started in, so an older rebuild finishing late can never replace a newer answer.
let _sitemapEpoch = 0, _sitemapCachedEpoch = -1, _sitemapBuildSeq = 0, _sitemapPublishedSeq = 0;
const SITEMAP_TTL_MS = 60 * 60 * 1000;
const SITEMAP_CAP = 5000; // per content type
const SITEMAP_REBUILD_TRIES = 8;
async function buildSitemapDetailed(liveStreams = []) {
    const b = baseUrl();
    const urls = [];
    const entry = (loc, lastmod, changefreq, priority) => urls.push({ loc: b + loc, lastmod: lastmod || undefined, changefreq, priority });
    const seenChannels = new Set();
    // Media rows carry Live user ids, not names: a channel is named from Live's current account and only while
    // it is available (not banned, not deleted); a stale username Media once carried is never trusted.
    const names = new Map();
    const usernames = new Map();
    const available = (u) => !!(u && !(u.is_banned === 1 || u.is_banned === true) && !u.deleted_at);
    const channelOf = async (row, id) => {
        if (id != null) {
            if (!names.has(id)) {
                let u = null;
                try { u = await db.getUserById(Number(id)); } catch { u = null; }
                names.set(id, available(u) ? u.username : null);
            }
            return names.get(id);
        }
        const asked = row && typeof row.username === 'string' ? row.username : '';
        if (!asked) return null;
        if (!usernames.has(asked)) {
            let u = null;
            try { u = await db.getUserByUsername(asked); } catch { u = null; }
            usernames.set(asked, available(u) ? u.username : null);
        }
        return usernames.get(asked);
    };
    // 12-15 (the owner: "anything not offered to search engines is offered"): the Rundown's topic list, Go live and the
    // site's own policy and update pages were indexable but in no sitemap.
    const statics = [['/', 'daily', 1.0], ['/content', 'hourly', 0.9], ['/moments', 'hourly', 0.7], ['/vods', 'hourly', 0.8], ['/clips', 'hourly', 0.8], ['/pastes', 'hourly', 0.7], ['/chat', 'daily', 0.5], ['/rundown', 'hourly', 0.7],
        ['/rundown/topics', 'daily', 0.6], ['/glossary', 'weekly', 0.5], ['/broadcast', 'weekly', 0.7], ['/updates', 'daily', 0.4], ['/terms', 'monthly', 0.2], ['/privacy', 'monthly', 0.2], ['/dmca', 'monthly', 0.2]];
    // Rendered docs (server/docs/routes.js): /docs is the index (README.md), the rest by file name.
    try {
        for (const f of fs.readdirSync(DOCS_DIR)) {
            if (!f.endsWith('.md')) continue;
            statics.push([f === 'README.md' ? '/docs' : `/docs/${f.slice(0, -3)}`, 'weekly', 0.5]);
        }
    } catch { /* docs folder absent in some deploys */ }
    // Every entry carries an honest lastmod: a list page its newest item, a channel its newest recording or clip,
    // the rest the release's commit time (setReleasedAt; none when the release has no commit time).
    const newest = { vod: null, clip: null };
    const channelNewest = new Map();
    const later = (a, b) => (!a ? b : !b ? a : (a > b ? a : b));
    const seen = (kind, row, ch) => {
        const t = isoTime(row.created_at);
        if (!t) return;
        newest[kind] = later(newest[kind], t);
        if (ch) channelNewest.set(ch, later(channelNewest.get(ch), t));
    };
    const page = async (fetch, per, cap, emit) => {
        let off = 0;
        while (off < cap) {
            let rows = [];
            try { rows = (await fetch(per, off)) || []; } catch { break; }
            for (const r of rows) await emit(r);
            if (rows.length < per) break;
            off += per;
        }
    };
    // Recordings and clips are not listed: their canonical pages are on OpenVibe.Video, whose sitemap lists them
    // (web/video-url.js). The walk still finds the channels that have them.
    await page((l, o) => media.listVods({ limit: l, offset: o }).then(r => r?.vods || []), 200, SITEMAP_CAP, async (v) => {
        const ch = await channelOf(v, v.user_id);
        if (ch) seenChannels.add(ch);
        seen('vod', v, ch);
    });
    // People's clips only: AI Moments are noindex and never listed (the /moments
    // collection above is their indexable form). The filter is checked again per row, so an
    // upstream that ignores it still cannot put an AI item here.
    await page((l, o) => media.listClips({ limit: l, offset: o, auto_generated: 0 }).then(r => r?.clips || []), 200, SITEMAP_CAP, async (c) => {
        if (isAiClip(c)) return;
        const ch = await channelOf({}, c.channel_user_id != null ? c.channel_user_id : c.user_id);
        if (ch) seenChannels.add(ch);
        seen('clip', c, ch);
    });
    // No /p/ here: pastes are OpenVibe.Community's, and its sitemap lists them under their canonical URL.
    const lists = { '/': later(newest.vod, newest.clip), '/content': later(newest.vod, newest.clip), '/vods': newest.vod, '/clips': newest.clip };
    for (const [u, cf, pr] of statics) entry(u, lists[u] || releasedAt, cf, pr);
    const onAir = new Map();
    for (const stream of liveStreams) {
        if (!stream || !stream.is_live || stream.is_nsfw || !stream.username || !stream.started_at) continue;
        const thumb = stream.thumbnail_url && (String(stream.thumbnail_url).startsWith('http') ? stream.thumbnail_url : `${b}${stream.thumbnail_url}`);
        if (!thumb) continue;
        const ch = await channelOf(stream, stream.user_id);
        if (!ch) continue;
        seenChannels.add(ch);
        onAir.set(ch, {
            thumbnail_loc: thumb, title: stream.title || `${stream.display_name || ch} is live`,
            description: `${stream.display_name || ch} is live on ${SITE_NAME}.`,
            player_loc: `${b}/@${ch}`, publication_date: isoTime(stream.started_at),
            uploader: stream.display_name || ch, uploader_info: `${b}/@${ch}`, live: true,
        });
    }
    for (const u of seenChannels) if (u) {
        const row = { loc: `${b}/@${u}`, lastmod: channelNewest.get(u) || null, changefreq: 'daily', priority: 0.6 };
        if (onAir.has(u)) row.videos = [onAir.get(u)];
        urls.push(row);
    }
    // The Rundown's topic pages (index,follow, server/seo/pages.js): every topic with a take everyone may see, newest
    // first. Episode pages stay out (AI write-ups of a stream, noindex until reviewed); streamer pages follow.
    try {
        const read = require('../rundown/read');
        await page((per, off) => read.topics({ sort: 'recent', limit: per, offset: off }).then((x) => x.topics), 100, 1000, (t) => {
            if (t && t.slug && /^[a-z0-9-]{1,80}$/.test(t.slug)) entry(`/rundown/t/${t.slug}`, isoTime(t.last_seen_at), 'daily', 0.5);
        });
    } catch { /* the Rundown unavailable never takes the sitemap down */ }
    // Agent streams are not channels and are never in the on-air list above. A public one gets its own page while it
    // is live, and keeps it afterwards when its recording exists (the design's "with its VOD after"). A private or
    // unlisted stream is never listed, whatever else is true of it.
    try {
        // A public stream is listed while live and kept afterwards when its recording exists (the design's "with its
        // VOD after"); one that ended without a recording leaves the sitemap.
        const agents = await require('../agent-streams/service').listPublic({ limit: 100 });
        for (const a of agents) {
            if (!a.username || !a.public_id) continue;
            if (a.state !== 'live' && !a.vod_id) continue;
            entry(`/@${encodeURIComponent(a.username)}/agents/${a.public_id}`, (a.state === 'ended' ? isoTime(a.ended_at) : isoTime(a.started_at)) || releasedAt, 'hourly', 0.5);
        }
    } catch { /* an agent list failure never takes the sitemap down */ }
    return { xml: seo.sitemapXml(urls), channels: [...seenChannels].filter(Boolean) };
}
async function buildSitemap(liveStreams = []) {
    return (await buildSitemapDetailed(liveStreams)).xml;
}
// A warm sitemap is served only while every channel it names is still a current, available Live account.
// A rename releases the old name, and a ban or account deletion withdraws it; otherwise a cache entry can
// outlive the account for up to its TTL.
async function channelsStillAvailable(channels) {
    if (!channels.length) return true;
    const wanted = channels.map((name) => String(name).toLowerCase());
    const found = new Set();
    for (let i = 0; i < wanted.length; i += 200) {
        const chunk = wanted.slice(i, i + 200);
        const rows = await db.all(`SELECT lower(username) AS name FROM users
            WHERE lower(username) IN (${chunk.map(() => '?').join(',')})
              AND COALESCE(is_banned, 0) = 0 AND deleted_at IS NULL`, chunk);
        for (const row of rows) found.add(String(row.name).toLowerCase());
    }
    return wanted.every((name) => found.has(name));
}
function sendSitemap(res, xml) {
    res.set('Content-Type', 'application/xml; charset=utf-8');
    res.set('Cache-Control', cache.htmlHeaders({ maxAge: DISCOVERY_MAX_AGE }));
    res.send(xml);
}
async function sitemapHandler(req, res) {
    for (let attempt = 0; attempt < SITEMAP_REBUILD_TRIES; attempt++) {
        const liveStreams = await db.getListedStreams();
        const liveSignature = liveStreams.filter(s => s && s.is_live && !s.is_nsfw).map(s => `${s.id}:${s.started_at}`).sort().join('|');
        const epoch = _sitemapEpoch;
        const cached = _sitemap && _sitemapCachedEpoch === epoch ? _sitemap : null;
        const liveChanged = liveSignature !== _sitemapLiveSignature;
        if (cached && (Date.now() - _sitemapAt) <= SITEMAP_TTL_MS && !liveChanged) {
            let current = false;
            try { current = await channelsStillAvailable(_sitemapChannels); } catch { current = false; }
            if (epoch !== _sitemapEpoch || _sitemap !== cached) continue;
            if (current) return sendSitemap(res, cached);
            if (_sitemap === cached && _sitemapCachedEpoch === epoch) {
                invalidateChannels();
                require('./pages').invalidateChannels();
            }
            continue;
        }
        const seq = ++_sitemapBuildSeq;
        try {
            const built = await buildSitemapDetailed(liveStreams);
            if (epoch !== _sitemapEpoch) continue;
            if (_sitemap && _sitemapCachedEpoch === epoch && _sitemapPublishedSeq > seq) {
                return sendSitemap(res, _sitemap);
            }
            _sitemap = built.xml;
            _sitemapChannels = built.channels;
            _sitemapAt = Date.now();
            _sitemapLiveSignature = liveSignature;
            _sitemapCachedEpoch = epoch;
            _sitemapPublishedSeq = seq;
            return sendSitemap(res, built.xml);
        } catch (e) {
            console.warn('[SEO] sitemap build failed:', e.message);
            if (epoch !== _sitemapEpoch) continue;
            if (_sitemap && _sitemapCachedEpoch === epoch && _sitemapPublishedSeq > seq) {
                return sendSitemap(res, _sitemap);
            }
            if (_sitemap && _sitemapCachedEpoch === epoch && !liveChanged) {
                let current = false;
                try { current = await channelsStillAvailable(_sitemapChannels); } catch { current = false; }
                if (epoch === _sitemapEpoch && current) return sendSitemap(res, _sitemap);
                if (epoch !== _sitemapEpoch) continue;
            }
            return res.status(500).end();
        }
    }
    console.warn('[SEO] sitemap did not settle after repeated availability changes');
    return res.status(500).end();
}

// ── /robots.txt: every crawler welcome, search and AI alike, pointed at the sitemap ────────
function robotsTxt() {
    return seo.robotsTxt({ sitemaps: [`${baseUrl()}/sitemap.xml`] })
        + `# Agent manifest: ${baseUrl()}/.well-known/agent.json\n`;
}

// ── /llms.txt: what this site is, for language models and other automated readers ─────────
// (llmstxt.org). It names the public pages, the JSON behind them, the API docs, and how people's
// work is kept apart from what the AI derived from it (roadmap 32.4, 33.8).
const LLMS_DOCS = [
    ['go-live-in-your-browser', 'Go live from a browser: no OBS, no downloads, no follower minimum (how, devices, questions)'],
    ['whip', 'WHIP ingest API: publish to a channel from a browser or any WHIP client'],
    ['broadcasting', 'Going live: WebRTC, WHIP, RTMP (OBS) and the JSMPEG/CLI path'],
    ['api-tokens', 'Bot and integration tokens (hbt_...) for the API'],
    ['chat-system', 'Chat features and moderation'],
    ['vods-and-clips', 'How VODs and clips are recorded and cut'],
    ['architecture', 'System design and how Live fits the OpenVibe network'],
];
const LLMS_SUMMARY = 'Open-source, community-run live streaming. Anyone can go live straight from a web browser, with no OBS, no downloads and no follower, subscriber or equipment requirement: press Go Live, allow camera and microphone, and the stream is live (WebRTC, under a second of delay; Chromebooks, laptops and phones). OBS (RTMP), WHIP and command-line ingest are there for produced shows. Every stream can be recorded as a VOD, clipped and discussed. Free RTMP streaming for OBS/Studio and phone streaming from the browser work alongside WebRTC, with or without OBS. Part of the OpenVibe network: one account across openvibe.network, openvibe.media, openvibe.community, openvibe.tools and the other OpenVibe sites.';
const _docsPresent = () => LLMS_DOCS.filter(([name]) => { try { return fs.existsSync(path.join(DOCS_DIR, `${name}.md`)); } catch { return false; } });
const commandLine = () => {
    const b = baseUrl();
    return `## Command line

Public live streams, tags, API paths and Markdown with curl and jq:

\`\`\`sh
curl -fsS "${b}/api/streams" | jq '.streams | map({id, title})'
curl -fsS "${b}/api/streams/tags" | jq '.tags | map(.tag)'
curl -fsS "${b}/openapi.json" | jq '.paths | keys | length'
curl -fsS -H "Accept: text/markdown" "${b}/" | head -20
\`\`\``;
};

// Each of Live's own pages is linked at its Markdown twin (AGT-5; openvibe-shared 4.108.0 leaves files and other sites'
// links as they are). The broadcaster is an app with no twin, so it is linked as HTML.
async function llmsTxt() {
    const b = baseUrl();
    // The owner's own channel is the example: a fixed name became a 404 when that account was renamed (2026-11-29).
    const example = (process.env.OWNER_USERNAME || 'alex').toLowerCase();
    // Agent streams while they are live: their own page, never described as a person's stream. A failure here leaves
    // the rest of llms.txt intact.
    let agents = [];
    try { agents = await require('../agent-streams/service').listPublic({ liveOnly: true, limit: 20 }); } catch { agents = []; }
    const llms = seo.llmsTxt({
        name: SITE_NAME,
        markdown: true,
        base: b,
        summary: LLMS_SUMMARY,
        details: 'Anons can watch public streams. Sign in to go live. Playback also works where H.264 cannot: the JSMPEG path decodes MPEG-1 in JavaScript on a canvas, so a stream plays in browsers without the proprietary codecs (including CEF in-game browsers), older browsers and headless devices. People\'s work and AI-made material are kept apart everywhere on this site. The Content pages list what people made; AI Moments list what the platform\'s AI derived from streams. Every AI item is labelled AI-generated, credited to no person, marked noindex,follow and made canonical to the source recording at the moment it came from, on OpenVibe.Video (https://openvibe.video/watch?v=<watch_id>&t=<seconds>). In the JSON feeds, AI items carry "ai": true and an "ai_label".',
        sections: [
            { title: 'Going live from a browser (no OBS)', links: [
                { title: 'How to go live in your browser', url: `${b}/docs/go-live-in-your-browser`, note: `open ${b}, sign in, press Go Live, allow camera and microphone, start. No software, no follower minimum.` },
                { title: 'The broadcaster', url: `${b}/broadcast`, html: true, note: 'camera switching, screen/window/tab sharing with a camera picture-in-picture, live stats, chat beside the stream.' },
                { title: 'Browser publishing for other sites', url: `${b}/docs/whip#publishing-from-a-browser`, note: 'any web page can publish to a channel over WHIP.' },
            ] },
            { title: 'What people made', links: [
                { title: 'Home', url: `${b}/`, note: 'who is live now, recent VODs and clips' },
                { title: 'Content', url: `${b}/content`, note: `VODs, the clips people took, and pastes people wrote. JSON: ${b}/api/content/feed (cursor paging; ?type=vods|clips|pastes, ?sort=new|top)` },
                // A real page, not a template (SEO-34: /@<username> as a link answered 404): every channel is at the same shape.
                { title: `Channel pages (for example @${example})`, url: `${b}/@${example}`, note: `every channel is at ${b}/@<username>, its videos in pages (?page=2)` },
                { title: 'Recording pages', url: 'https://openvibe.video/watch?v=<watch_id>', note: 'the canonical watch page on OpenVibe.Video, with chapters, captions and chat replay; a moment: https://openvibe.video/watch?v=<watch_id>&t=<seconds> (the numbered /v/<id> and Live\'s /vod/<id> answer 301 there)' },
                { title: 'Clip pages', url: 'https://openvibe.video/watch?v=<watch_id>', note: 'on OpenVibe.Video (the numbered /c/<id> and Live\'s /clip/<id> answer 301 there)' },
                { title: 'Pastes', url: 'https://openvibe.community/p/<slug>', note: 'pastes live on OpenVibe.Community (Live\'s /p/<slug> redirects there)' },
                { title: 'Chat', url: `${b}/chat` },
                { title: 'The Rundown', url: `${b}/rundown`, note: `what streamers talked about, written up: topics, takes, episodes, and the UTC day summary and timeline at ${b}/api/rundown/day/:date (or /today)` },
            ] },
            { title: 'What the AI made (AI Moments)', links: [
                { title: 'AI Moments', url: `${b}/moments`, note: `auto-clips cut when chat reacted, frames the AI picked from streams, and AI-written after-show recaps. JSON: ${b}/api/content/moments. AI Moments pages are noindex; the /moments collection is their indexable form. They are never listed in the sitemap. An AI clip says "AI clip · from <streamer>'s stream"; it is never presented as something the streamer or a viewer clipped. A streamer can turn AI Moments off for their channel; the AI then makes no new ones from their streams.` },
            ] },
            ...(agents.length ? [{ title: 'AI agents live now', links: agents.filter((a) => a.username).map((a) => ({
                title: `${a.title} — an AI agent's screen`,
                url: `${b}/@${encodeURIComponent(a.username)}/agents/${a.public_id}`,
                note: `${a.task && a.task.title ? a.task.title : 'a task'} · labelled AI agent · people chat beside it`,
            })) }] : []),
            { title: 'Elsewhere on OpenVibe', links: [
                { title: 'Watch recordings and upload video free on OpenVibe.Video', url: 'https://openvibe.video/', note: 'the canonical watch pages for VODs and clips, plus free video uploads with AI captions and chapters; record in the browser or upload MP4, MOV, WebM or MKV' },
                { title: 'Free chat rooms and group chat on OpenVibe.Chat', url: 'https://openvibe.chat/', note: 'the global chat room, public servers with voice channels, group chats and calls; one free account across the network' },
                { title: 'Public media library on OpenVibe.Media', url: 'https://openvibe.media/', note: 'every public video, clip, image and file on the network, browsable and playable without an account' },
                { title: 'One free account for every OpenVibe site', url: 'https://openvibe.network/', note: 'go live, chat, upload and watch with a single sign-in; open source and community run' },
            ] },
            { title: 'API and docs', links: [
                { title: 'API docs', url: `${b}/documentation`, note: 'every feature has an open API (chat, streams, clips, overlays, robots, sound commands)' },
                { title: 'Glossary', url: `${b}/glossary`, note: 'the OpenVibe terms linked across Live: sites, tools and streaming pages, with DefinedTerm structured data' },
                { title: 'Docs index', url: `${b}/docs` },
                ..._docsPresent().map(([name, what]) => ({ title: name, url: `${b}/docs/${name}`, note: what })),
                { title: 'Source code', url: 'https://github.com/OpenVibers/OpenVibe.Live' },
            ] },
            { title: 'API and agents', links: [
                { title: 'OpenAPI 3.1 document', url: `${b}/openapi.json`, note: 'the public Live API' },
                { title: 'Agent descriptor', url: `${b}/.well-known/agent.json`, note: 'API, OpenAPI, docs and policy' },
                { title: 'MCP servers', url: `${b}/.well-known/mcp.json`, note: 'the OpenVibe network MCP server' },
                { title: 'The OpenVibe network for agents', url: 'https://openvibe.network/agents', note: 'every site and tool, MCP tools and CLI recipes' },
            ] },
        ],
        // llmstxt.org's "## Optional": what an agent may skip when it needs a shorter context.
        optional: [
            { title: 'Feeds', url: `${b}/feed.xml`, note: `RSS and Atom (${b}/feed.atom) for new VODs, clips and pastes; also /vods/feed.xml, /clips/feed.xml and /@<username>/feed.xml` },
            { title: 'Sitemap', url: `${b}/sitemap.xml`, note: 'people\'s work only' },
            { title: 'robots.txt', url: `${b}/robots.txt` },
            { title: 'llms-full.txt', url: `${b}/llms-full.txt`, note: 'the docs above in full, as plain text' },
            { title: 'Updates', url: `${b}/updates`, note: 'every change deployed to Live, newest first' },
            { title: 'OpenVibe platform descriptor', url: 'https://openvibe.network/.well-known/openvibe', note: 'the OpenVibe network\'s descriptor' },
        ],
    });
    return llms.includes('\n## Optional\n')
        ? llms.replace('\n## Optional\n', `\n${commandLine()}\n\n## Optional\n`)
        : `${llms}\n${commandLine()}`;
}

// ── /llms-full.txt: the same header, then the docs themselves ──────────────────────────────
const LLMS_FULL_DOC_CHARS = 40_000;
const LLMS_FULL_TOTAL_CHARS = 400_000;
let _llmsFull = null, _llmsFullAt = 0;
function llmsFullTxt() {
    if (_llmsFull && Date.now() - _llmsFullAt < DISCOVERY_MAX_AGE * 1000) return _llmsFull;
    // Recipes first so the character cap drops docs, never the command line.
    const sections = [{ title: 'Command line', url: `${baseUrl()}/llms.txt`, body: commandLine().replace(/^## Command line\n\n/, '') }];
    for (const [name, what] of _docsPresent()) {
        let body = '';
        try { body = fs.readFileSync(path.join(DOCS_DIR, `${name}.md`), 'utf8'); } catch { continue; }
        sections.push({ title: what, url: `/docs/${name}`, body });
    }
    _llmsFull = seo.llmsFull({ site: { name: SITE_NAME, url: baseUrl() }, summary: LLMS_SUMMARY, sections, maxChars: LLMS_FULL_DOC_CHARS, maxTotal: LLMS_FULL_TOTAL_CHARS });
    _llmsFullAt = Date.now();
    return _llmsFull;
}

const textHandler = (build) => async (req, res) => {
    try {
        const body = await build();
        res.set('Content-Type', 'text/plain; charset=utf-8');
        res.set('Cache-Control', cache.htmlHeaders({ maxAge: DISCOVERY_MAX_AGE }));
        res.send(body);
    } catch (err) {
        console.warn('[SEO] discovery file failed:', err.message);
        res.status(500).type('text/plain').send('The file could not be built');
    }
};

/** Mounted before express.static, so /robots.txt here wins over any file in public/. */
function register(app) {
    app.get('/sitemap.xml', sitemapHandler);
    app.get('/robots.txt', textHandler(robotsTxt));
    app.get('/llms.txt', textHandler(llmsTxt));
    app.get('/llms-full.txt', textHandler(llmsFullTxt));
}

/** The release's commit time (server/index.js, from openvibe-shared/release), for static pages' lastmod. */
let releasedAt = null;
function setReleasedAt(iso) { releasedAt = isoTime(iso); }
function isoTime(v) {
    if (!v) return null;
    const d = new Date(String(v).includes('T') ? v : `${String(v).replace(' ', 'T')}Z`);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function invalidateChannels() {
    _sitemap = null;
    _sitemapChannels = [];
    _sitemapAt = 0;
    _sitemapCachedEpoch = -1;
    _sitemapEpoch++;
}
module.exports = { invalidateChannels, register, sitemapHandler, buildSitemap, robotsTxt, llmsTxt, llmsFullTxt, setReleasedAt };

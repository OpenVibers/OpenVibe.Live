'use strict';
// The public pages the agent layer serves as Markdown twins (openvibe-shared/agent-layer), rendered by the
// same SEO middleware builder the HTML routes use, so a twin cannot drift from its page. A twin is English
// because the page itself is (the SPA translates in place in the browser); Japanese titles, bios and stream
// facts stay in Japanese in the Markdown, exactly as they are in the HTML.
//
// Every page the SEO renderer serves has a twin, since its Link header names one (11-03: /content, /moments, /rundown,
// /chat, /documentation and /updates named a twin that answered 404). Recordings, clips and pastes are not twinned
// here: /vod/:id, /clip/:id and /p/:slug 301 to OpenVibe.Video and OpenVibe.Community (mounted before this).
// The docs (/docs/<name>.md) are their own Markdown files, served by server/docs/routes.js sendTwin.
const pages = require('./seo/pages');
const aiTraining = require('./auth/ai-training');
const { setRobotsHeader } = require('./web/robots-header');

const HANDED_OVER_RE = /^\/(?:vod|clip|p)\//;
// A page whose one read hung or failed (pages._pageMeta's `unavailable`, OPS-06) has no twin yet: its twin is a 503 to
// ask again soon, never a 200 "could not load" kept 300 s, and never the "Not found" that drops it from an index.
const UNAVAILABLE = Symbol('twin unavailable');

function createAgentPages(parseQuery = require('express')().get('query parser fn')) {
    async function renderPublicPage(path, { query } = {}) {
        const p = String(path || '/').replace(/\/+$/, '') || '/';
        // The Chat page's shell carries a live room and hidden modals: give the Markdown twin only the no-JS
        // explanation and real navigation, never transient status or form controls (UI note #2348).
        if (p === '/chat') {
            return { title: 'Chat and voice channels | OpenVibe.Live', html: '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Chat and voice channels | OpenVibe.Live</title><link rel="canonical" href="https://openvibe.live/chat"></head><body><main><h1>Chat and voice channels</h1><p>The chat room and its voice channels arrive live over a WebSocket. Anyone can read along without an account; sign in free to join the conversation. Without JavaScript you can still browse what is on:</p><p><a href="/">live channels</a> · <a href="/vods">recordings</a> · <a href="/clips">clips</a> · <a href="/moments">moments</a> · <a href="/documentation">API documentation</a> · <a href="https://openvibe.chat">OpenVibe.Chat</a>.</p></main></body></html>' };
        }
        if (!pages.SEO_ROUTE_RE.test(p) || HANDED_OVER_RE.test(p)) return null;
        const rundown = p === '/rundown' || p.startsWith('/rundown/');
        const params = rundown ? parseQuery(query?.toString() || '') : { page: query?.get('page'), section: query?.get('section') };
        const page = pages._pageParam(p, params);
        const meta = await pages._pageMeta(p, { page, query: rundown || p.startsWith('/@') ? params : null });
        if (!meta) return null;
        if (meta.unavailable) throw Object.assign(new Error('page read unavailable'), { [UNAVAILABLE]: { meta, path: p } });
        // A channel or stream report whose owner said no to AI training: the twin says ai-train=no (as its page does).
        const train = pages._train(meta);
        const html = pages.render(train === undefined ? meta : { ...meta, train }, p);
        return html ? { html, title: meta.title, updated: null, ...(train === undefined ? {} : { train, authors: Array.isArray(meta.trainSubjects) ? meta.trainSubjects : [meta.trainSubject ?? null] }) } : null;
    }

    return { renderPublicPage };
}

function mount(app) {
    const parseQuery = app.get('query parser fn');
    app.use((req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') return next();
        const url = new URL(req.url, 'https://agent.invalid');
        const twin = url.pathname.endsWith('.md') || url.searchParams.get('format') === 'markdown' || req.accepts(['html', 'text/markdown']) === 'text/markdown';
        const pathname = url.pathname.replace(/\.md$/, '').replace(/\/+$/, '');
        const listing = /^\/(?:content|moments|vods|clips|pastes)$/.test(pathname)
            || (/^\/@[A-Za-z0-9_]{3,24}$/.test(pathname) && ['videos', 'clips', 'clips-taken', 'pastes'].includes(url.searchParams.get('section')));
        if (twin && listing && aiTraining.enabled()) {
            const writeHead = res.writeHead;
            res.writeHead = function (...args) {
                this.setHeader('Cache-Control', 'private, no-store');
                return writeHead.apply(this, args);
            };
            return next();
        }
        if (!/^\/rundown(?:\.md|\/[^]*)?$/.test(url.pathname)) return next();
        url.searchParams.delete('format');
        const first = /^\/rundown\/*(?:\.md)?$/.test(url.pathname) && pages._pageParam('/rundown', parseQuery(url.searchParams.toString())) === 1;
        // Shared sets max-age immediately before ending both named and negotiated responses.
        // Apply Live's policy when headers go out, including HEAD and 304: the first page is never kept, and no
        // Rundown twin is kept by a shared cache (Shared names a twin public): a hide, an opt-out or a stricter
        // audience withdraws its words at once, and only this server can follow that (as server/seo/pages.js).
        const writeHead = res.writeHead;
        res.writeHead = function (...args) {
            if (first) this.setHeader('Cache-Control', 'no-store');
            else {
                const cc = String(this.getHeader('Cache-Control') || '');
                if (/\bpublic\b/i.test(cc)) this.setHeader('Cache-Control', cc.replace(/\bpublic\b/i, 'private'));
            }
            return writeHead.apply(this, args);
        };
        next();
    });
    require('openvibe-shared/agent-layer').mount(app, {
        descriptor: require('./agent-descriptor'),
        render: createAgentPages(parseQuery).renderPublicPage,
        aiTraining: aiTraining.readerForAgentLayer(),
    });
    // A page whose read did not answer reaches here through the agent layer's next(error), its twin and a HEAD of the
    // page alike: a channel whose account the database did not answer in time (pages.ChannelAccountTimeout), or a
    // Rundown or after-show page whose one read hung or failed (UNAVAILABLE). Each gets a 503, not a 500, and one
    // Markdown answer for every twin.
    app.use((err, req, res, next) => {
        const channel = err instanceof pages.ChannelAccountTimeout;
        if (!err || !(channel || err[UNAVAILABLE]) || res.headersSent) return next(err);
        const url = new URL(req.originalUrl || req.url, 'https://agent.invalid');
        const twin = url.pathname.endsWith('.md') || url.searchParams.get('format') === 'markdown' || req.accepts(['html', 'text/markdown']) === 'text/markdown';
        if (channel && !twin) return pages.sendChannelUnavailable(req, res, req.path).catch(next);
        res.status(503).set({ 'Retry-After': '30', 'Cache-Control': 'no-store', Vary: 'Accept' });
        // The layer renders the HTML page too when the SEO middleware passed it on (every HEAD does): that one stays the
        // HTML page, with the headers its GET has (text/html, X-Robots-Tag), not a Markdown answer.
        const html = twin || channel ? null : pages.render(err[UNAVAILABLE].meta, err[UNAVAILABLE].path);
        if (html) {
            setRobotsHeader(res, html);
            res.set('Content-Type', 'text/html; charset=utf-8');
            return res.end(req.method === 'HEAD' ? undefined : html);
        }
        res.set('Content-Type', 'text/markdown; charset=utf-8');
        return res.end(req.method === 'HEAD' ? undefined : '# Try again in a moment\n\nThis page could not be loaded just now.\n');
    });
}

module.exports = { createAgentPages, mount };

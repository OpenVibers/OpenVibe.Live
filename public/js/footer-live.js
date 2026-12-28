/**
 * footer-live.js — OpenVibe.Live's configuration for the shared cross-site footer.
 *
 * The footer itself (markup, styling, Network column, Legal column, signed-in row) comes from
 * openvibe-shared/footer.js, which every OpenVibe property loads. This file supplies only the
 * links that belong to Live, and decides which variant a page should use.
 *
 * Variant policy: a player and the broadcast desk are places people are *doing* something, so they
 * get the one-line compact footer. Browse and landing pages, where someone may be looking for where
 * to go next, get the full one. A streamer's channel is full while offline and compact while its
 * stream plays: the channel page claims compact for as long as the stream is live (app-channel.js
 * _channelFooter, openvibe-shared 4.15 claim()); with an older footer it stays compact.
 *
 * The server prints the same footer into every page it sends (server/web/site-footer.js reads this file's footerConfig),
 * so people and crawlers get every link before any script runs, and init() below draws the same markup over it.
 */
(function (factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;   // Node: the server's copy
    else api.start();                                                         // the browser
})(function () {
    'use strict';
    const COMPACT_PAGES = ['channel', 'broadcast', 'chat', 'rundown', 'recap'];
    const LINKS = [
        {
            heading: 'Watch',
            items: [
                { name: 'Live streams', url: '/', onclick: "return handleLinkClick(event, '/')" },
                { name: 'VODs, clips & pastes', url: '/content', onclick: "return handleLinkClick(event, '/content')" },
                { name: 'AI Moments', url: '/moments', onclick: "return handleLinkClick(event, '/moments')" },
                { name: 'The Rundown', url: '/rundown', onclick: "return handleLinkClick(event, '/rundown')" },
                { name: 'Glossary', url: '/glossary', onclick: "return handleLinkClick(event, '/glossary')" },
                { name: 'Global chat', url: '/chat', onclick: "return handleLinkClick(event, '/chat')" },
            ],
        },
        {
            heading: 'Create',
            items: [
                { name: 'Start streaming', url: '/broadcast', onclick: "return handleLinkClick(event, '/broadcast')" },
                { name: 'Set up restreams', url: '/broadcast?guide=golive:restream', onclick: "event.preventDefault(); if (typeof startRestreamGuide === 'function') startRestreamGuide(); return false;" },
                { name: 'Streamer dashboard', url: '/dashboard', onclick: "return handleLinkClick(event, '/dashboard')" },
                { name: 'Pastes', url: '/pastes', onclick: "return handleLinkClick(event, '/pastes')" },
                { name: 'API docs', url: '/documentation', onclick: "return handleLinkClick(event, '/documentation')" },
            ],
        },
        {
            // Plan seo-agents-1216 §2: a small visible "For AI agents & developers" section in the shared footer
            // on every page, pointing at the same public discovery files agents read.
            heading: 'For AI agents & developers',
            items: [
                { name: 'Agent card', url: '/.well-known/agent.json' },
                { name: 'MCP servers', url: '/.well-known/mcp.json' },
                { name: 'llms.txt', url: '/llms.txt' },
                { name: 'OpenAPI document', url: '/openapi.json' },
                { name: 'API & CLI docs', url: '/documentation', onclick: "return handleLinkClick(event, '/documentation')" },
                { name: 'OpenVibe for agents', url: 'https://openvibe.network/agents' },
            ],
        },
    ];

    /** Which footer a page deserves — compact where the footer is not the point. F: the shared footer (claim()). */
    function variantFor(p, F) {
        if (p === '/' || p === '') return 'full';
        if (/^\/@/.test(p)) return F && typeof F.claim === 'function' ? 'full' : 'compact';   // channels: full, compact while live
        const seg = p.split('/').filter(Boolean)[0] || '';
        if (COMPACT_PAGES.includes(seg)) return 'compact';
        if (seg === 'vod' || seg === 'clip' || seg === 'recap') return 'compact';
        return 'full';
    }

    /** The footer for a path, the same on the server and in the browser, so the script's first render changes nothing. */
    function footerConfig(p, F) {
        return {
            service: 'live',
            brandName: 'OpenVibe.Live',
            tagline: 'Open-source live streaming. Go live from a browser, OBS or a robot, restream everywhere, and keep your chat, emotes and clips in one place.',
            updates: '/updates',   // the footer's "shipped X ago" line and Updates link open this site's log
            legalBase: '/',        // Terms, Privacy and DMCA on this site (/tos, /privacy, /dmca): one address on the server and in every browser
            variant: variantFor(p, F),
            links: LINKS,
        };
    }

    function variantForPage() { return variantFor(location.pathname, window.OpenVibeFooter); }

    function apply() {
        if (!window.OpenVibeFooter) return;
        OpenVibeFooter.setVariant(variantForPage());
    }

    function boot() {
        if (!window.OpenVibeFooter) return setTimeout(boot, 120);
        OpenVibeFooter.init(footerConfig(location.pathname, window.OpenVibeFooter));
        // SPA route changes swap the variant without a reload.
        const push = history.pushState;
        history.pushState = function () { const r = push.apply(this, arguments); setTimeout(apply, 40); return r; };
        window.addEventListener('popstate', () => setTimeout(apply, 40));
    }

    function start() {
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
    }

    return { footerConfig, variantFor, start };
});

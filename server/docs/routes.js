'use strict';
/**
 * OpenVibe.Live — Docs.
 *
 * The /docs pages are openvibe-shared/docs (one docs system for every OpenVibe site): the same shell, navbar,
 * footer, themes, safe Markdown renderer, grouped sidebar, contents, twins, API and /docs.json manifest as the
 * rest of the network. This file only gives that module Live's folder, site descriptor, groups and repository.
 *
 * Mounted once in server/index.js before the agent layer so the docs Markdown twins win; docs.mount registers:
 *   /docs, /docs/<name>          the pages (and /docs.md, /docs/<name>.md Markdown twins)
 *   /docs.json                   the manifest other sites and OpenVibe.Help's hub read
 *   /api/v1/docs, /api/v1/docs/<slug>   the site's docs API
 */
const path = require('path');
const docs = require('openvibe-shared/docs');
const descriptor = require('../agent-descriptor');

const DOCS_DIR = process.env.OV_APP_ROOT ? path.join(process.env.OV_APP_ROOT, 'docs') : path.join(__dirname, '../../docs');
const REPO = { url: 'https://github.com/OpenVibers/OpenVibe.Live', branch: 'main', dir: 'docs' };
const GROUPS = [
    { id: 'start', title: 'Get started', docs: ['README', 'go-live-in-your-browser', 'onboarding', 'broadcasting', 'dashboard'] },
    { id: 'streaming', title: 'Streaming & APIs', docs: ['whip', 'streams-api', 'agent-streams', 'embed', 'api-tokens', 'vibe-coding'] },
    { id: 'platform', title: 'Platform & community', docs: ['chat-system', 'rundown', 'recap', 'vods-and-clips', 'restreaming', 'restream-branding', 'bench-stream', 'arena', 'universal-wallet', 'network-usernames'] },
    { id: 'operations', title: 'Architecture & operations', docs: ['architecture', 'deploy', 'performance-audit'] },
];

// The public origin for canonical URLs: the configured base URL, never a local one (as server/seo/pages.js).
let config = null;
try { config = require('../config'); } catch { /* tests without env */ }
function publicBase() {
    let b = (config && config.baseUrl) || 'https://openvibe.live';
    if (/localhost|127\.0\.0\.1/.test(b)) b = 'https://openvibe.live';
    return b.replace(/\/+$/, '');
}

function options() {
    const base = publicBase();
    const opts = {
        dir: DOCS_DIR,
        site: { id: 'live', name: 'OpenVibe.Live', home: base },
        descriptor: { ...descriptor, home: base, docs: `${base}/docs`, api: `${base}/api`, openapi: `${base}/openapi.json` },
        groups: GROUPS,
        repo: REPO,
        base: '/docs',
        searchUrl: process.env.LIVE_SEARCH_URL || 'https://search.openvibe.network',
        helpUrl: process.env.LIVE_HELP_URL || 'https://openvibe.help',
    };
    if (process.env.LIVE_DOCS_NETWORK === '0') opts.network = false;
    if (process.env.LIVE_DOCS_NETWORK === '1') opts.network = true;
    return opts;
}

let mounted = null;
function mount(app) {
    mounted = docs.create(options());
    mounted.mount(app);
    return mounted;
}
function instance() { return mounted; }

module.exports = { mount, instance, options, DOCS_DIR, GROUPS, REPO };

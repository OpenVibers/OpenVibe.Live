'use strict';
/**
 * The home page's row of OpenVibe apps (12-21, the owner: "take on the app style view that all the other domains have …
 * more extravagant and beautiful"). It took the place of a line of site names and five tiles. openvibe-shared draws it
 * (showcase.appRow); this file only says which apps Live shows, what comes first, and Live's own way in: building on it.
 *
 * It is in the page the server sends "/" with, so its links work before any script. Someone who comes to the home page
 * from another page of the site gets the same row from GET /fragments/home-app-row.html (app-home.js).
 */
const fs = require('fs');
const path = require('path');
const { appRow } = require('openvibe-shared/showcase');
const { sites } = JSON.parse(fs.readFileSync(path.join(require('openvibe-shared/files').dir, 'crawl-sites.json'), 'utf8'));

const APPS = ['chat', 'games', 'tools', 'media-hub', 'community', 'actor', 'codes', 'bot', 'exchange', 'space', 'deals'];
const PLACE = '<div class="hero-apps" id="hero-apps"></div>';

let html = null;
function row() {
    if (html != null) return html;
    const extras = APPS.map((id) => sites.find((s) => s.id === id)).filter(Boolean)
        .map((s) => ({ id: s.id, name: s.name, href: s.url, icon: s.id === 'media-hub' ? 'video' : s.id, text: s.description }));
    // Live's own invitation, in the site: every feature has an open API, and an agent can make the change.
    extras.push({ id: 'build', name: 'Build & Mod', href: '/documentation', glyph: 'code', text: 'Change Live with your agent: open API, open source' });
    html = appRow({ service: 'live', extras, order: ['chat', 'games', 'tools', 'build'] });
    return html;
}

/** The home fragment with the row in its place. */
const fill = (fragment) => fragment.replace(PLACE, () => PLACE.replace('></div>', ` data-filled>${row()}</div>`));

/** GET /fragments/home-app-row.html */
function serve(_req, res) {
    res.set('Cache-Control', 'public, max-age=3600');
    res.type('html').send(row());
}

module.exports = { row, fill, serve, APPS };

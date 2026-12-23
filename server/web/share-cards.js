'use strict';
/**
 * The share cards: the og:image of every page (server/seo/pages.js), openvibe-shared/social's 1200×630 JPEGs served from
 * the pinned copy at /shared/social/<id>.jpg. `live` is the site's card; `live-rundown`, `live-content`, `live-moments`
 * and `live-chat` are page cards. Only a ?v= that matches the card's own hash is immutable; anything else that is not a
 * card falls through (to /shared's own 404).
 */
const social = require('openvibe-shared/social');
const cache = require('openvibe-shared/cache-policy');

const assets = require('./assets');

function register(app) {
    app.get('/shared/social/:file', (req, res, next) => {
        const requestPath = `/shared/social/${req.params.file}`;
        const parsed = assets.parseHashedPath(requestPath);
        const logical = parsed ? parsed.logical : requestPath;
        const name = logical.slice('/shared/'.length);
        if (!social.isCard(name)) return next();
        const id = name.slice('social/'.length, -'.jpg'.length);
        const currentUrl = String(social.url(id) || '');
        const current = (currentUrl.match(/\?v=([0-9a-f]{12})$/) || [])[1]
            || (assets.parseHashedPath(currentUrl) || {}).hash;
        const v = typeof req.query.v === 'string' ? req.query.v : '';
        const hashed = parsed
            ? parsed.hash === current && (!v || v === current)
            : Boolean(v) && v === current;
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.setHeader('Cache-Control', cache.assetHeaders(logical, { hashed }));
        if (hashed) res.setHeader('CDN-Cache-Control', cache.IMMUTABLE);
        res.type('jpg').sendFile(social.path(name));
    });
}

module.exports = { register };

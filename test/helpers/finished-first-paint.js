'use strict';
// Exercise the real public document response, without a Live app, account, DB, stream or API.
const path = require('node:path');
process.env.OV_PUBLIC_DIR = path.resolve(__dirname, '../../public');
const assets = require('../../server/web/assets');
const { sendDocument, finishHtml } = require('../../server/web/document-response');
const { createSendShell } = require('../../server/web/shell');
const SHARED = path.dirname(require.resolve('openvibe-shared/package.json'));
assets.setSharedDir(SHARED);
const OWN_LINKS = ['/', '/content', '/moments', '/chat', '/rundown', '/broadcast'];
function response() {
    const headers = new Map();
    return {
        headers, statusCode: 200, html: null,
        getHeader(n) { return headers.get(n.toLowerCase()); },
        setHeader(n, v) { headers.set(n.toLowerCase(), v); return this; },
        set(n, v) { return this.setHeader(n, v); },
        type(v) { this.contentType = v; return this; },
        send(v) { this.html = v; return this; },
    };
}
function rawPage(url) { return assets.renderRoute(assets.document('index.html').html, url); }
function publicPage(url, file = 'index.html') {
    const res = response();
    return { sent: sendDocument(res, file, url), res };
}
async function fallbackPage(url) {
    const res = response();
    const shell = createSendShell({ shellHtml: async p => rawPage(p), sendDocument, assets });
    return { sent: await shell(res, url), res };
}
module.exports = { SHARED, OWN_LINKS, rawPage, publicPage, fallbackPage, finishHtml };

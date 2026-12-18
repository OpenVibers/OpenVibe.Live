'use strict';

// An additional script policy, never a replacement for the route's existing framing, style, connection
// or media restrictions. Standalone documents only: applying this to the SPA would break in-app routes
// and their lazy fragments. Keep the WHIP publisher a downloadable, single-file example; the one exact
// checked-in script is pinned here and in the rendered-document test (never hash arbitrary response HTML).
const CAPTURE_SCRIPT = "'sha256-m/7svLoEMulMJKuWy0p1XGFw7QraxyvIF9M91cHGuws='";
const ANALYTICS = 'https://static.cloudflareinsights.com';
const EMBED_PLAYER = "'wasm-unsafe-eval' https://cdn.jsdelivr.net";
const SCRIPTS = new Map([
    ['embed', EMBED_PLAYER],
    ['popout', EMBED_PLAYER],
    ['media', ANALYTICS],
    ['capture', CAPTURE_SCRIPT + ' ' + ANALYTICS],
]);

const DOCUMENTS = new Map([
    ['media-player.html', 'media'],
    ['whip-publisher.html', 'capture'],
]);

function documentProfile(relativePath) {
    return DOCUMENTS.get(relativePath);
}

function createPolicy(selected) {
    const enabled = new Set(String(selected || '').split(',').map((item) => item.trim()));
    return function applyStandaloneCsp(res, profile) {
        if (!SCRIPTS.has(profile)) return;
        // Multiple policies are intersected by browsers. The existing shared Report-Only header is
        // also preserved where present. Older CSP clients use script-src as the attribute fallback.
        const header = enabled.has(profile) ? 'Content-Security-Policy' : 'Content-Security-Policy-Report-Only';
        // Without worker-src, Chromium falls back to script-src and changes the existing policy
        // for the media player's same-origin HLS worker. A second policy can never widen the first.
        const policy = `script-src 'self' ${SCRIPTS.get(profile)}; script-src-attr 'none'; worker-src 'self' blob:; report-uri /api/csp-report`;
        // Works from the Express routes and the static-file setHeaders callback (including encoded URLs).
        const existing = res.getHeader(header);
        res.setHeader(header, existing ? [].concat(existing, policy) : policy);
    };
}

const applyStandaloneCsp = createPolicy(process.env.LIVE_CSP_ENFORCE_STANDALONE);
module.exports = { applyStandaloneCsp, createPolicy, documentProfile };

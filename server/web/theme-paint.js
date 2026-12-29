'use strict';

// 4.575 adds a virtual seasonal stylesheet and the small first-paint script.
// Below that pin, preserve the existing look-boot and head byte-for-byte.
function create(serve, season) {
    function urls() {
        if (!season || !serve) return null;
        try {
            const css = serve.url('theme-season.css');
            const js = serve.url('theme-first.js');
            return /^\/shared\/theme-season\.css\?v=[\w.-]+$/.test(css)
                && /^\/shared\/theme-first\.js\?v=[\w.-]+$/.test(js) ? { css, js } : null;
        } catch { return null; }
    }
    function apply(html, force = false) {
        if (typeof html !== 'string') return html;
        if (!force && !html.includes('data-live-theme-paint') &&
            !html.includes('<!--ov:theme-paint-->') && !html.includes('/shared/theme-loader.js')) return html;
        const pair = urls();
        if (!pair) return html;
        // Refresh a cached head's season and avoid duplicates from Shared's own shell.
        const cleaned = html.replace(/<link\b[^>]*\bhref=["']\/shared\/theme-season\.css(?:\?[^"']*)?["'][^>]*>\s*/gi, '')
            .replace(/<script\b[^>]*\bsrc=["']\/shared\/theme-first\.js(?:\?[^"']*)?["'][^>]*>\s*<\/script>\s*/gi, '')
            .replace(/<script\b([^>]*\bsrc=["']\/shared\/theme-loader\.js(?:\?[^"']*)?["'][^>]*)>/gi,
                (m, attrs) => /\bdefer\b/i.test(attrs) ? m : '<script' + attrs + ' defer>')
            .replace('<!--ov:theme-paint-->', '');
        const tags = '<link rel="stylesheet" data-live-theme-paint href="' + pair.css + '"><script src="' + pair.js + '"></script>';
        // Keep charset early; the new stylesheet must precede every other stylesheet.
        return cleaned.replace(/(<head(?:\s[^>]*)?>\s*(?:<meta\b[^>]*charset=[^>]*>\s*)?)/i, m => m + tags);
    }
    return {
        urls, apply,
        key: () => urls()?.css || '',
        remainingMs: (html) => {
            const pair = urls();
            if (!pair) return Infinity;
            // A send may have crossed midnight after the head was rendered.
            if (typeof html === 'string' && !html.includes(pair.css)) return 0;
            return season.untilChange(new Date());
        },
        register(app) {
            if (!urls()) return;
            const handler = serve.handler();
            // Shared owns these two public assets, including the seasonal answer's cache horizon.
            app.use('/shared', (req, res, next) => {
                if (req.path !== '/theme-season.css' && req.path !== '/theme-first.js') return next();
                return handler(req, res, next);
            });
        },
    };
}
let serve, season;
try { serve = require('openvibe-shared/serve'); season = require('openvibe-shared/theme-season'); } catch {}
module.exports = { ...create(serve, season), create };

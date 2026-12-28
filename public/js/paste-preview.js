/*
 * A paste's preview: its first readable lines, its kind and its language, from what the list answer already carries
 * (Community's stored `preview`, else the first 300 characters it sends to its own cards). The server draws the lines
 * on a channel's Pastes page (server/seo/pages.js) and the browser hands the same object to openvibe-shared's
 * OvPreview.tip for the hover and keyboard-focus view (public/js/app-channel.js, and this file on the section page), so
 * hovering asks the server nothing.
 *
 * Only a paste everybody may open has one: public, not locked, not burn-after-read, not adult, not shared with named
 * people. Anything else gets null, and its card shows its title only.
 */
(function (root) {
    'use strict';
    const CODE = /^(?:js|jsx|ts|tsx|javascript|typescript|python|py|go|rust|rs|java|kotlin|swift|css|scss|html|xml|sql|bash|sh|shell|zsh|powershell|yaml|yml|toml|ini|json|c|h|cpp|c\+\+|csharp|cs|php|ruby|rb|lua|dart|diff|dockerfile|makefile)$/;
    const LICENCE = /\b(?:copyright|licen[cs]ed?|licen[cs]es|spdx-license-identifier|all rights reserved|permission is hereby granted)\b|\(c\)\s*\d{4}/i;
    const CLOSE = { '/*': '*/', '<!--': '-->', '"""': '"""', "'''": "'''" };

    /** Where a comment block at the top of the text ends (blank lines inside it count), from line `i`. */
    function headerEnd(all, i, markdown) {
        let j = i;
        while (j < all.length) {
            const t = all[j].trim();
            const open = /^(\/\*|<!--|"""|''')/.exec(t);
            if (open) {
                let rest = t.slice(open[1].length);
                while (!rest.includes(CLOSE[open[1]]) && j + 1 < all.length) rest = all[++j];
                j++;
            } else if (!t || /^(?:\/\/|--|;|%|\*)/.test(t) || (!markdown && /^#(?!!)/.test(t))) j++;
            else break;
        }
        return j;
    }

    /** The first `max` lines worth reading: no blank lines, no shebang, no licence header. */
    function readableLines(text, max = 6, language = '') {
        const all = String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n');
        let i = 0;
        while (i < all.length && (!all[i].trim() || /^#!/.test(all[i]))) i++;
        const end = headerEnd(all, i, /^(?:md|markdown)$/.test(language));
        if (all.slice(i, end).some((line) => LICENCE.test(line))) i = end;
        const out = [];
        for (; i < all.length && out.length < max; i++) {
            const line = all[i].replace(/\s+$/, '');
            if (line.trim() && !/^#!/.test(line)) out.push(line.slice(0, 160));
        }
        return out;
    }

    /** Whether anyone may see this paste's words: what a section page and a hover may show. */
    function shown(p) {
        return !!p && p.type !== 'screenshot' && p.visibility === 'public' && !p.locked && !p.burn_after_read
            && !p.deleted_at && !p.is_nsfw && (p.audience == null || p.audience === 'public');
    }

    /** { kind, title, lines, language } for OvPreview, or null when the paste has none to show. */
    function previewOf(p, max = 6) {
        if (!shown(p)) return null;
        const stored = p.preview && typeof p.preview === 'object' && Array.isArray(p.preview.lines) ? p.preview : null;
        const language = String((stored && stored.language) || p.language || 'text').toLowerCase().slice(0, 32);
        const lines = readableLines(stored ? stored.lines.join('\n') : p.content, max, language);
        if (!lines.length) return null;
        const kind = stored && /^[a-z][a-z0-9-]{0,31}$/.test(String(stored.kind)) ? stored.kind
            : CODE.test(language) ? 'code' : /^(?:md|markdown)$/.test(language) ? 'markdown' : 'text';
        return { kind, title: String(p.title || 'Untitled paste').slice(0, 120), lines, language };
    }

    /**
     * Opens OvPreview's tip on every element under `scope` that carries data-ov-preview. `css`: ov-preview.css's address,
     * linked now under the id ov-preview.js looks for: it links it only as the first tip opens, so ov-tip measured that
     * first card before its look came and, at 390 px, placed it half off the screen.
     */
    function bind(scope, css) {
        const doc = root.document;
        if (css && doc && !doc.getElementById('ov-preview-style')) {
            const link = doc.createElement('link');
            link.id = 'ov-preview-style'; link.rel = 'stylesheet'; link.href = css;
            (doc.head || doc.documentElement).appendChild(link);
        }
        if (!root.OvPreview || !scope || !scope.querySelectorAll) return;
        for (const el of scope.querySelectorAll('[data-ov-preview]')) {
            if (el.__ovPreview) continue;
            try { root.OvPreview.tip(el, JSON.parse(el.getAttribute('data-ov-preview'))); el.__ovPreview = true; } catch { /* a card without a tip */ }
        }
    }

    const api = { readableLines, previewOf, shown, bind, CODE };
    if (typeof module === 'object' && module.exports) { module.exports = api; return; }
    root.PastePreview = api;
    // The section page (?section=pastes) loads this after /shared/ov-preview.js, both deferred: its cards are there, and
    // the server linked ov-preview.css (#ov-preview-style) after them.
    if (root.document && root.document.querySelector('.ch-list-page')) bind(root.document);
}(typeof window !== 'undefined' ? window : globalThis));

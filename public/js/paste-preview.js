/*
 * A paste's preview: its first readable lines, its kind and its language, from what the list answer already carries
 * (Community's stored `preview`, else the first 300 characters it sends to its own cards). The server draws the lines
 * on a channel's Pastes page (server/seo/pages.js) and the browser hands the same object to openvibe-shared's
 * OvPreview.tip for the hover and keyboard-focus view (public/js/app-channel.js, and public/js/channel-list.js on the section page), so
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
    // A name's ending and a shebang's program, as a language: "test-microsd.sh" is code whatever its first comment looks like.
    const EXT = { sh: 'bash', bash: 'bash', zsh: 'zsh', py: 'python', js: 'javascript', mjs: 'javascript', cjs: 'javascript', ts: 'typescript',
        tsx: 'tsx', jsx: 'jsx', go: 'go', rs: 'rust', rb: 'ruby', php: 'php', java: 'java', kt: 'kotlin', swift: 'swift', c: 'c', h: 'c',
        cpp: 'cpp', cs: 'csharp', lua: 'lua', sql: 'sql', css: 'css', scss: 'scss', html: 'html', xml: 'xml', json: 'json', yml: 'yaml',
        yaml: 'yaml', toml: 'toml', ini: 'ini', ps1: 'powershell', dart: 'dart', diff: 'diff', md: 'markdown', markdown: 'markdown' };
    const SHEBANG = { sh: 'bash', node: 'javascript', deno: 'typescript', python: 'python', bash: 'bash', zsh: 'zsh', ruby: 'ruby', php: 'php', lua: 'lua' };
    const UNSAID = /^(?:|text|plain|plaintext|txt|auto|none)$/;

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

    /**
     * What a paste is: its stored language when it names one, else its name's ending, else the shebang on its content's
     * first line (or the preview's, when no content came), else what Community's preview says (its own guess drew
     * "test-microsd.sh", language bash, as Markdown), else text.
     */
    function kindOf(p, stored, text) {
        const said = [p.language, stored && stored.language].map((l) => String(l || '').toLowerCase().slice(0, 32)).find((l) => !UNSAID.test(l)) || '';
        const md = (l) => /^(?:md|markdown)$/.test(l);
        if (CODE.test(said) || md(said)) return { kind: md(said) ? 'markdown' : 'code', language: said };
        const end = /\.([a-z0-9]{1,10})$/i.exec(String(p.title || '').trim());
        const named = end && EXT[end[1].toLowerCase()];
        if (named) return { kind: md(named) ? 'markdown' : 'code', language: named };
        // The original's first line before the preview's: Community's stored lines may start after the shebang.
        const firstOf = (t) => String(t == null ? '' : t).replace(/^\s+/, '').split('\n')[0];
        const bang = [p.content, text].map((t) => /^#!\s*(?:\S*\/)?(?:env\s+(?:-\S+\s+)*)?([A-Za-z]+)/.exec(firstOf(t))).find(Boolean);
        if (bang) return { kind: 'code', language: SHEBANG[bang[1].toLowerCase()] || bang[1].toLowerCase().slice(0, 32) };
        const kind = stored && /^[a-z][a-z0-9-]{0,31}$/.test(String(stored.kind)) ? stored.kind : 'text';
        return { kind, language: said || 'text' };
    }

    /** { kind, title, lines, language } for OvPreview, or null when the paste has none to show. */
    function previewOf(p, max = 6) {
        if (!shown(p)) return null;
        const stored = p.preview && typeof p.preview === 'object' && Array.isArray(p.preview.lines) ? p.preview : null;
        const text = stored ? stored.lines.join('\n') : p.content;
        const { kind, language } = kindOf(p, stored, text);
        const lines = readableLines(text, max, language);
        if (!lines.length) return null;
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

    const api = { readableLines, previewOf, kindOf, shown, bind, CODE };
    if (typeof module === 'object' && module.exports) { module.exports = api; return; }
    root.PastePreview = api;
}(typeof window !== 'undefined' ? window : globalThis));

/* One pure visitor-news rule for Live's deploy publisher, summary and browser card. */
(function (root, make) {
    const api = make();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.OpenVibeDeployNews = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';
    // Keep this exact pin-bot rule in step with HOME_BUMP_TITLE in app-home.js.
    const BUMP_TITLE = /^(?:openvibe-[a-z][a-z0-9-]* v\d+\.\d+\.\d+[0-9A-Za-z.+-]* \(was [^()]+\)|CI: pin the OpenVibe\.Shared security workflow at [0-9a-f]{7,40})(?: \(#\d+\))?$/;
    const isBumpTitle = subject => BUMP_TITLE.test(String(subject || '').trim());
    const WORKSHOP = /^(?:main(?:\s+branch)?\s+(?:is\s+)?(?:red|broken|failing)\b|(?:fix|repair|unbreak)\s+(?:(?:red\s+)?main|CI)\b|(?:ci|tests?|testing|refactor(?:ing)?|docs?|documentation|readme|changelog|agents(?:\.md)?|contributing|deps|dependencies|dependency(?:\s+update)?|lockfile)\s*(?::|-)|(?:refactor|bump\s+dependenc(?:y|ies)|update\s+(?:the\s+)?(?:lockfile|dependencies)|(?:test|docs)\s+only)\b)/i;
    // Narrow internal-only descriptions that announce diagnostics, accounting or plumbing, not a visitor change.
    const INTERNAL = /^(?:emit\s+[a-z]+\.[a-z_.]+\b|[^:]+:\s*admin diagnostic\b|[^:]+\s+audit\s*:|[^:]+\s+dry run\s*:|AI costs\s*:|AI viewers\s*:\s*each\b[^:]*\breceipt\b|[^:]+:\s*use a read-only identity path\b|[^:]+:\s*[\w.-]+\.js\s+uses\b)/i;
    // A change that ships behind an operator's switch changes nothing for a visitor yet: its title names the switch. Turning it on is
    // the news. (12-29: a card said streams go on through a restart, while that part was still off.) A setting people have
    // themselves ("a ping for replies, off by default") is news.
    const SWITCHED_OFF = /\bbehind\s+(?:the\s+)?(?:switch\s+)?[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b|\((?:still|switched)\s+off(?:\s+for\s+now)?\)|^Media plane step \d+\s*:/;
    const stripPR = s => s.replace(/\s*\(#\d+\)\s*$/, '').trim();
    const stripLive = s => s.replace(/^Live:\s*/i, '').trim();
    const clean = s => stripLive(stripPR(String(s || '').trim())).replace(/\s+/g, ' ');
    const housekeepingPath = p => /^(?:test|scripts|docs|\.github)\//.test(String(p || '').replace(/^\.\//, ''));
    const lockfilePath = p => /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|poetry\.lock|uv\.lock)$/i.test(String(p || ''));
    const nonVisitorPath = p => housekeepingPath(p) || lockfilePath(p);
    function onlyWorkshopFiles(files) {
        if (!Array.isArray(files) || !files.length) return false; // unknown or empty is not evidence
        return files.every(f => typeof f === 'string'
            ? nonVisitorPath(f)
            : f && nonVisitorPath(f.filename || f.path) && (!f.previous_filename || nonVisitorPath(f.previous_filename)));
    }
    function shorten(text, limit = 120) {
        if (Array.from(text).length <= limit) return text;
        const prefix = Array.from(text).slice(0, limit - 1).join('');
        const next = Array.from(text)[limit - 1];
        const boundary = /\s/.test(next || '') ? prefix.length : prefix.lastIndexOf(' ');
        // If an unusually long single token exceeds the limit, omit it rather than split a word.
        return (boundary > 0 ? prefix.slice(0, boundary).trimEnd() : '') + '…';
    }
    function visitorSubject(subject, files, announcedSubjects, depth = 0) {
        const raw = String(subject || '').trim(), title = clean(raw);
        // A title that is a command's flag ("--help", a slip of 12-29) says nothing to anybody.
        if (!title || title === '…' || /^--?[a-z]/i.test(title) || onlyWorkshopFiles(files) || isBumpTitle(raw) || isBumpTitle(title) || WORKSHOP.test(title) || INTERNAL.test(title) || SWITCHED_OFF.test(title)) return null;
        // A revert of an unannounced workshop change is not news. A supplied history can establish
        // that even an otherwise visitor-relevant target was never announced; without it do not
        // guess that a real visitor change never happened.
        const revert = /^revert\s*[:]?\s+["“](.+)["”]$/i.exec(title);
        if (revert) {
            const target = clean(revert[1]);
            if (depth >= 4 || !visitorSubject(target, null, announcedSubjects, depth + 1) ||
                (announcedSubjects && !announcedSubjects.has(target))) return null;
        }
        const chars = Array.from(title);
        const text = shorten(chars.shift().toUpperCase() + chars.join(''));
        return text === '…' ? null : text;
    }
    // Copies selected display entries; the input/event subjects and history remain unmodified.
    function visibleCommits(commits, { announcedSubjects } = {}) {
        const seen = new Set();
        const result = [];
        for (const c of Array.isArray(commits) ? commits : []) {
            if (!c || !c.subject) continue;
            const subject = visitorSubject(c.subject, c.files, announcedSubjects);
            const key = c.hash || c.subject;
            if (subject && !seen.has(key)) {
                seen.add(key);
                result.push({ ...c, subject });
            }
        }
        return result;
    }
    return { BUMP_TITLE, isBumpTitle, visitorSubject, visibleCommits, onlyWorkshopFiles };
});

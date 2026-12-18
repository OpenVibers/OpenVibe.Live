/* Restream and account-link problems, drawn the same way everywhere on the Go live page (the owner, 12-18: "detect the
 * different error messages for restreaming or account linking … provide the user something better and cleaner and
 * smooth and seamless"). server/streaming/restream-issues.js says what went wrong as an issue
 * { code, platform, title, detail, tone, retry, action? }; this draws it and makes its one button do the real thing:
 *
 *   relink → the platform's link flow (_wsConnectPlatform)        edit  → the destination's editor (_wsEditRestreamDest)
 *   retry  → clear the pause and try now (_wsRetryRestreamDest)    open  → the platform's own page, in a new tab
 *
 * retry 'auto' says OpenVibe is already on it (no red, nothing to press). After a button that sends the streamer to
 * the platform's site ('open'), coming back to the tab re-checks at once, so a fix there shows up here by itself.
 * All text is escaped; the issue comes from our catalog, never from the platform's raw answer.
 */
(function () {
    'use strict';
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const GLYPH = { info: 'info', warn: 'alert', error: 'alert-circle' };
    const ACT_GLYPH = { relink: 'plug', edit: 'key', retry: 'retry', open: 'link' };
    let waitingForReturn = false;

    /**
     * HTML for one issue. opts: { destId, compact } — compact is one line under a live badge; otherwise a small card
     * for a destination. Returns '' for no issue.
     */
    function html(issue, opts = {}) {
        if (!issue || !issue.title) return '';
        const tone = ['info', 'warn', 'error'].includes(issue.tone) ? issue.tone : 'warn';
        const a = issue.action;
        let act = '';
        if (a && a.label) {
            const icon = `<i data-ov-icon="${ACT_GLYPH[a.kind] || 'info'}" aria-hidden="true"></i>`;
            if (a.kind === 'open' && /^https:\/\//.test(a.href || '')) {
                act = `<a class="ovri-act" href="${esc(a.href)}" target="_blank" rel="noopener noreferrer" data-ovri="open">${icon}<span>${esc(a.label)}</span></a>`;
            } else if (['relink', 'edit', 'retry'].includes(a.kind)) {
                act = `<button type="button" class="ovri-act" data-ovri="${a.kind}"${a.platform ? ` data-platform="${esc(a.platform)}"` : ''}${opts.destId != null ? ` data-dest="${esc(opts.destId)}"` : ''}>${icon}<span>${esc(a.label)}</span></button>`;
            }
        }
        const auto = issue.retry === 'auto' ? '<span class="ovri-auto"><i data-ov-icon="retry" aria-hidden="true"></i>Trying again by itself</span>' : '';
        return `<div class="ovri ovri--${tone}${opts.compact ? ' ovri--compact' : ''}" role="status" data-code="${esc(issue.code)}">`
            + `<i class="ovri-ic" data-ov-icon="${GLYPH[tone]}" aria-hidden="true"></i>`
            + `<div class="ovri-txt"><b class="ovri-t">${esc(issue.title)}</b><span class="ovri-d">${esc(issue.detail)}</span></div>`
            + (act || auto ? `<div class="ovri-row">${act}${auto}</div>` : '')
            + '</div>';
    }

    function call(name, ...args) {
        const fn = typeof window[name] === 'function' ? window[name] : null;
        if (fn) { try { fn(...args); return true; } catch (e) { console.warn('[restream-issue]', name, e); } }
        return false;
    }

    // One listener for every issue on the page: the button does the real thing.
    document.addEventListener('click', (e) => {
        const b = e.target && e.target.closest && e.target.closest('[data-ovri]');
        if (!b) return;
        const kind = b.getAttribute('data-ovri');
        const dest = b.getAttribute('data-dest');
        const platform = b.getAttribute('data-platform');
        if (kind === 'open') { waitingForReturn = true; return; }   // the link opens; we re-check when they come back
        e.preventDefault();
        let done = false;
        if (kind === 'relink' && platform) done = call('_wsConnectPlatform', platform);
        else if (kind === 'edit' && dest) done = call('_wsEditRestreamDest', Number(dest));
        else if (kind === 'retry' && dest) done = call('_wsRetryRestreamDest', Number(dest));
        document.dispatchEvent(new CustomEvent('ov-restream-issue-action', { detail: { kind, platform, destId: dest ? Number(dest) : null, handled: done } }));
    });

    // Back from the platform's site: look again now instead of waiting for the next poll.
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible' || !waitingForReturn) return;
        waitingForReturn = false;
        call('_wsLoadOAuthStatus');
        call('pollRestreamStatus');
        document.dispatchEvent(new CustomEvent('ov-restream-issue-recheck'));
    });

    window.ovRestreamIssue = { html };
})();

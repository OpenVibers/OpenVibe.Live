/*! channel-terms.js — link registry terms in Live channel descriptions (plan-link-graph-1218 piece 5).
 *
 * The server snapshot links the channel bio with the shared Node ov-terms (server/terms-linker.js); this browser
 * companion links the same descriptions in the live SPA (bio, bio translation, offline description and the live
 * stream description) so readers see the same links crawlers do. It loads /shared/ov-terms.js on demand, fetches
 * Network's public term registry once per page, and re-links an element when the app rewrites its text. The shared
 * linker enforces the rules (headings, quotes, code, existing links, one link per ~60 words) and the anchors carry
 * data-ov-tip for the shared tooltip. A failed registry read leaves the text plain.
 */
(function (root) {
    'use strict';

    const DEFAULT_REGISTRY = 'https://openvibe.network/api/v1/terms';
    const SELECTOR = '#page-channel .ch-about-bio, #page-channel .ch-about-bio-translated, #page-channel #ch-description-offline, #page-channel #ch-stream-description';

    function registryUrl(doc) {
        const meta = doc && doc.querySelector ? doc.querySelector('meta[name="ov-terms-url"]') : null;
        return (meta && meta.content) || DEFAULT_REGISTRY;
    }

    function ensureTerms(opts) {
        const win = (opts && opts.window) || root;
        if (win && win.OVTerms && typeof win.OVTerms.compile === 'function') return Promise.resolve(win.OVTerms);
        if (ensureTerms.pending) return ensureTerms.pending;
        const doc = (opts && opts.document) || (win && win.document);
        if (!win || !doc || typeof doc.createElement !== 'function') return Promise.resolve(null);
        ensureTerms.pending = new Promise((resolve) => {
            const s = doc.createElement('script');
            s.src = (opts && opts.sharedScript) || ((win && win.ov && win.ov.url) ? win.ov.url('/shared/ov-terms.js') : '/shared/ov-terms.js');
            s.async = true;
            s.onload = () => resolve(win.OVTerms || null);
            s.onerror = () => resolve(null);
            (doc.head || doc.documentElement).appendChild(s);
        }).then((terms) => { ensureTerms.pending = null; return terms; });
        return ensureTerms.pending;
    }

    function loadMatcher(opts, state) {
        if (state.ready) return state.ready;
        const win = (opts && opts.window) || root;
        state.ready = (async () => {
            const terms = (opts && opts.OVTerms) || (win && win.OVTerms) || await ensureTerms(opts);
            if (!terms || typeof terms.compile !== 'function') return null;
            state.terms = terms;
            const fetchImpl = (opts && opts.fetchImpl) || (win && win.fetch);
            if (typeof fetchImpl !== 'function') return null;
            const doc = (opts && opts.document) || (win && win.document);
            const url = (opts && opts.registryUrl) || registryUrl(doc);
            const r = await fetchImpl(url, { credentials: 'omit', headers: { Accept: 'application/json' } });
            if (!r || !r.ok) return null;
            const docTerms = await r.json();
            if (!docTerms || !Array.isArray(docTerms.terms)) return null;
            const matcher = terms.compile(docTerms.terms, { version: typeof docTerms.version === 'string' ? docTerms.version : null });
            state.matcher = matcher && matcher.size ? matcher : null;
            return state.matcher;
        })().catch(() => null);
        return state.ready;
    }

    /** Link one element with the matcher; skip an element already carrying a term link so our own mutation settles. */
    function linkElement(el, terms, matcher) {
        if (!el || !terms || !matcher || !matcher.size || typeof terms.linkDom !== 'function') return false;
        if (typeof el.querySelector === 'function' && el.querySelector('a.ov-term')) return false;
        const mentions = terms.linkDom(el, { matcher });
        return Array.isArray(mentions) ? mentions.length > 0 : Boolean(mentions);
    }

    /** Link every description element under `scope`; → whether any was linked. */
    function scan(scope, terms, matcher) {
        const nodes = scope && typeof scope.querySelectorAll === 'function' ? scope.querySelectorAll(SELECTOR) : [];
        let linked = false;
        for (const el of nodes) if (linkElement(el, terms, matcher)) linked = true;
        return linked;
    }

    /** Start watching the channel page for description elements and link them once the registry answers. */
    function start(opts = {}) {
        const win = opts.window || root;
        const doc = opts.document || (win && win.document);
        if (!win || !doc) return null;
        if (win.__ovChannelTermsStarted && !opts.force) return win.__ovChannelTermsState || null;
        win.__ovChannelTermsStarted = true;
        const state = { matcher: null, terms: null, ready: null, queued: false };
        const linkNow = () => {
            if (!state.ready) state.ready = loadMatcher(opts, state).then((matcher) => {
                if (!matcher) return 0;
                return scan(opts.root || doc, state.terms, matcher);
            }).catch(() => 0);
            return state.ready;
        };
        const run = () => {
            if (state.queued) return state.ready;
            state.queued = true;
            const schedule = win.setTimeout ? win.setTimeout.bind(win) : setTimeout;
            schedule(() => {
                state.queued = false;
                linkNow();
            }, 0);
            return state.ready;
        };
        const target = doc.getElementById ? doc.getElementById('page-channel') : null;
        const Observer = (win.MutationObserver) || (typeof MutationObserver !== 'undefined' ? MutationObserver : null);
        if (target && Observer) {
            const observer = new Observer(() => run());
            observer.observe(target, { childList: true, subtree: true, characterData: true });
            state.observer = observer;
        }
        run();
        win.__ovChannelTermsState = state;
        return state;
    }

    const api = { start, scan, linkElement, loadMatcher, ensureTerms, SELECTOR, DEFAULT_REGISTRY };
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root && root.window === root) root.OVChannelTerms = api;
    if (typeof window !== 'undefined' && window && window.document && typeof window.document.getElementById === 'function') start();
})(typeof window !== 'undefined' ? window : globalThis);

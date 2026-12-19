/* /glossary (plan-link-graph-1218 piece 7): the client view of the network term registry's Live terms. */
(function () {
    'use strict';
    var FALLBACK_DEFINITION = 'Official page on the OpenVibe network.';
    function el(tag, cls, text) {
        const node = document.createElement(tag);
        if (cls) node.className = cls;
        if (text != null) node.textContent = text;
        return node;
    }
    function render(terms) {
        const host = document.getElementById('glossary-list');
        if (!host) return 0;
        host.replaceChildren();
        if (!Array.isArray(terms) || !terms.length) {
            host.appendChild(el('p', 'glossary-empty', 'The glossary is being rebuilt from the OpenVibe term registry. Try again in a few minutes.'));
            return 0;
        }
        const dl = el('dl', 'glossary-list');
        for (const t of terms) {
            if (!t || !t.label || !/^https:\/\//.test(String(t.url || ''))) continue;
            const card = el('div', 'glossary-term');
            const dt = el('dt');
            const a = el('a', null, String(t.label));
            a.href = String(t.url);
            a.target = '_blank';
            a.rel = 'noopener';
            dt.appendChild(a);
            card.appendChild(dt);
            card.appendChild(el('dd', null, String(t.summary || FALLBACK_DEFINITION)));
            dl.appendChild(card);
        }
        if (dl.children.length) { host.appendChild(dl); return dl.children.length; }
        host.appendChild(el('p', 'glossary-empty', 'The glossary is being rebuilt from the OpenVibe term registry. Try again in a few minutes.'));
        return 0;
    }
    async function loadGlossaryPage() {
        const host = document.getElementById('glossary-list');
        if (!host) return;
        if (host.dataset.loaded === '1' || host.dataset.loading === '1') return;
        host.dataset.loading = '1';
        host.replaceChildren(el('p', 'glossary-empty', 'Loading glossary…'));
        try {
            const res = await fetch('/api/glossary', { headers: { Accept: 'application/json' } });
            if (!res || !res.ok) throw new Error('glossary unavailable');
            const data = await res.json();
            if (!data || !Array.isArray(data.terms)) throw new Error('glossary malformed');
            const shown = render(data.terms);
            if (shown > 0) host.dataset.loaded = '1';
            else delete host.dataset.loaded;
        } catch {
            // A failed visit must stay retryable from the SPA (no reload needed).
            delete host.dataset.loaded;
            host.replaceChildren();
            host.appendChild(el('p', 'glossary-empty', 'The glossary could not be loaded right now. Read the network terms on openvibe.network.'));
        } finally {
            delete host.dataset.loading;
        }
    }
    window.loadGlossaryPage = loadGlossaryPage;
})();

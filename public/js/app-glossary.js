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
        if (!host) return;
        host.replaceChildren();
        if (!Array.isArray(terms) || !terms.length) {
            host.appendChild(el('p', 'glossary-empty', 'The glossary is being rebuilt from the OpenVibe term registry. Try again in a few minutes.'));
            return;
        }
        const dl = el('dl', 'glossary-list');
        for (const t of terms) {
            if (!t || !t.label || !/^https:\/\//.test(String(t.url || ''))) continue;
            const card = el('div', 'glossary-term');
            const dt = el('dt');
            const a = el('a', null, String(t.label));
            // Every term is a Live page: open it in this tab, so Back returns here.
            a.href = String(t.url);
            dt.appendChild(a);
            card.appendChild(dt);
            card.appendChild(el('dd', null, String(t.summary || FALLBACK_DEFINITION)));
            dl.appendChild(card);
        }
        if (dl.children.length) host.appendChild(dl);
        else host.appendChild(el('p', 'glossary-empty', 'The glossary is being rebuilt from the OpenVibe term registry. Try again in a few minutes.'));
    }
    async function loadGlossaryPage() {
        const host = document.getElementById('glossary-list');
        if (!host) return;
        if (host.dataset.loading === '1') return;
        // The SPA reuses this fragment. Recheck on each visit and let the API's
        // HTTP cache limit reuse; a loaded flag would keep expired terms forever.
        host.dataset.loading = '1';
        host.replaceChildren(el('p', 'glossary-empty', 'Loading glossary…'));
        try {
            const res = await fetch('/api/glossary', { headers: { Accept: 'application/json' } });
            if (!res || !res.ok) throw new Error('glossary unavailable');
            const data = await res.json();
            if (!data || !Array.isArray(data.terms)) throw new Error('glossary malformed');
            render(data.terms);
        } catch {
            // A failed visit must stay retryable from the SPA (no reload needed).
            host.replaceChildren();
            host.appendChild(el('p', 'glossary-empty', 'The glossary could not load.'));
            const retry = el('button', 'btn btn-outline glossary-retry', 'Try again');
            retry.type = 'button';
            retry.onclick = () => loadGlossaryPage();
            host.appendChild(retry);
        } finally {
            delete host.dataset.loading;
        }
    }
    window.loadGlossaryPage = loadGlossaryPage;
})();

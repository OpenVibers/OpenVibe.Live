/* /glossary (plan-link-graph-1218 piece 7): the client view of the network term registry's Live terms. */
(function () {
    'use strict';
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
            a.href = String(t.url);
            a.target = '_blank';
            a.rel = 'noopener';
            dt.appendChild(a);
            card.appendChild(dt);
            if (t.summary) card.appendChild(el('dd', null, String(t.summary)));
            dl.appendChild(card);
        }
        if (dl.children.length) host.appendChild(dl);
        else host.appendChild(el('p', 'glossary-empty', 'The glossary is being rebuilt from the OpenVibe term registry. Try again in a few minutes.'));
    }
    async function loadGlossaryPage() {
        const host = document.getElementById('glossary-list');
        if (!host) return;
        if (host.dataset.loaded === '1') return;
        host.dataset.loaded = '1';
        host.replaceChildren(el('p', 'glossary-empty', 'Loading glossary…'));
        try {
            const res = await fetch('/api/glossary', { headers: { Accept: 'application/json' } });
            const data = res.ok ? await res.json() : null;
            render(data && data.terms);
        } catch {
            host.replaceChildren();
            host.appendChild(el('p', 'glossary-empty', 'The glossary could not be loaded right now. Read the network terms on openvibe.network.'));
        }
    }
    window.loadGlossaryPage = loadGlossaryPage;
})();

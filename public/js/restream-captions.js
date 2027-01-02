/* Captions on the places, in the Restream tab (OpenRestream OPENRE_CAPTIONS, its docs/captions.md). Live sends the
 * lines it captions to the stream's OpenRestream session (server/openre/captions-out.js); this is the person's switch
 * for each place. OpenRestream answers a place's `captions`, `captions_lang` and `has_captions_url` only while captions
 * are on there, so nothing here is drawn until it does:
 *
 *   took(answer)          GET /api/restream/destinations' answer: its `captions` { lang, langs } (the languages)
 *   offered()             true once it has answered so: the studio's captions panel says restreams get the words too
 *   mark(list, dests)     each place's card says whether your words go there: "Captions: on, in English" or off
 *   part(existing)        the form's Captions part (a node, or null): the shared switch (role="switch", ov-forms.css),
 *                         one line on what it does, the language, and for YouTube the optional caption address,
 *                         written once and never shown again (OpenRestream seals it)
 *   fields(part, platform) the part's fields for the PUT or POST
 *
 * Off for every place until its person turns it on. Every part is drawn at once with the card or the form (no layout
 * jump): the language stays in place while the switch is off, and only YouTube shows the address. DOM nodes only.
 */
(function () {
    'use strict';
    let choices = null;   // { lang: the channel's language, langs: [{ code, name }] }, or null: captions off there
    const el = (tag, attrs, ...kids) => {
        const n = document.createElement(tag);
        for (const [k, v] of Object.entries(attrs || {})) {
            if (k === 'text') n.textContent = v;
            else if (v !== false && v != null) n.setAttribute(k, v === true ? '' : v);
        }
        n.append(...kids.filter((x) => x != null && x !== false));
        return n;
    };
    const has = (d) => !!d && typeof d.captions === 'boolean';
    const nameOf = (code) => {
        const hit = choices && choices.langs.find((l) => l.code === code);
        if (hit) return hit.name;
        try { return new Intl.DisplayNames([navigator.language || 'en'], { type: 'language' }).of(code) || code; } catch { return code; }
    };

    function took(answer) { choices = answer && answer.captions && Array.isArray(answer.captions.langs) ? answer.captions : null; }

    function mark(list, dests) {
        if (!list) return;
        for (const d of dests || []) {
            const card = list.querySelector(`[data-restreamid="${CSS.escape(String(d.id))}"]`);
            if (!card || !has(d)) continue;
            card.querySelector(':scope > .bc-ws-restream-captions')?.remove();
            const words = d.captions ? `Captions: on, in ${nameOf(d.captions_lang || (choices && choices.lang) || 'en')}` : 'Captions: off';
            const line = el('p', { class: `bc-ws-restream-captions${d.captions ? ' is-on' : ''}` },
                el('i', { class: 'fa-solid fa-closed-captioning', 'aria-hidden': 'true' }), el('span', { text: words }));
            card.querySelector(':scope > .bc-ws-restream-card-info')?.after(line);
        }
    }

    function part(existing) {
        if (existing ? !has(existing) : !choices) return null;
        const on = !!(existing && existing.captions);
        const lang = (existing && existing.captions_lang) || (choices && choices.lang) || 'en';
        const langs = choices ? [...choices.langs] : [];
        if (!langs.some((l) => l.code === lang)) langs.unshift({ code: lang, name: nameOf(lang) });
        const pick = el('select', { id: 'ws-rs-captions-lang', class: 'form-input', 'data-ov-title': 'Language you speak' },
            ...langs.map((l) => el('option', { value: l.code, selected: l.code === lang, text: l.name })));
        const saved = !!(existing && existing.has_captions_url);
        const box = el('div', { class: 'bc-ws-toggle-group ws-rs-captions', id: 'ws-rs-captions-part' },
            el('label', { class: 'ws-rs-cc-switch' },
                el('input', { type: 'checkbox', role: 'switch', id: 'ws-rs-captions', checked: on }),
                el('span', {}, el('b', { text: 'Captions' }),
                    el('small', { text: 'Your words show under the video there, for people who switch captions on.' }))),
            el('div', { class: 'form-group' }, el('label', { for: 'ws-rs-captions-lang', text: 'Language you speak' }), pick),
            el('div', { class: 'form-group', 'data-youtube-only': true },
                el('label', { for: 'ws-rs-captions-url' }, 'Caption address ', el('span', { class: 'muted', text: '(optional)' })),
                el('input', { type: 'password', id: 'ws-rs-captions-url', class: 'form-input form-input-sm', autocomplete: 'off', spellcheck: 'false',
                    placeholder: saved ? 'Saved. Leave blank to keep it' : 'https://upload.youtube.com/…' }),
                el('small', { class: 'muted', text: 'From YouTube Studio, "POST captions to URL". Kept sealed and never shown again. Without it, the words go in the video.' }),
                saved ? el('label', { class: 'bc-toggle-label ws-rs-cc-clear' }, el('input', { type: 'checkbox', id: 'ws-rs-captions-url-clear' }), ' Remove the saved address') : null));
        sync(box, existing ? existing.platform : 'twitch');
        return box;
    }

    /** Only YouTube has the caption address; the form calls this when the platform changes. */
    function sync(box, platform) {
        const yt = box && box.querySelector('[data-youtube-only]');
        if (yt) yt.style.display = platform === 'youtube' ? '' : 'none';
    }

    function fields(box, platform) {
        if (!box || !box.isConnected) return {};
        const f = { captions: box.querySelector('#ws-rs-captions').checked, captions_lang: box.querySelector('#ws-rs-captions-lang').value };
        if (platform === 'youtube') {
            const url = box.querySelector('#ws-rs-captions-url').value.trim();
            if (box.querySelector('#ws-rs-captions-url-clear')?.checked) f.captions_url = null;
            else if (url) f.captions_url = url;
        }
        return f;
    }

    window.ovRestreamCaptions = { offered: () => !!choices, took, mark, part, sync, fields };
})();

/* The public hero batch contract is shared by the API, first paint and hydration; so is the stat board's "Right now". */
(function (root) {
    'use strict';

    function audience(text) {
        const phrase = text
            .replace(/^\s*(live\s*-?\s*)?streaming\s+for\s+/i, '')
            .replace(/^\s*for\s+/i, '')
            .replace(/[\s,.\-–—:]*(for\s+)?(live\s*-?\s*)?stream(ing|ers|s)?\s*$/i, '')
            .replace(/^["'‘’“”\-\s]+|["'‘’“”\s]+$/g, '')
            .replace(/[.!,;:]+$/, '').trim();
        return /\b(live\s*-?\s*)?stream(ing|s)?\b|\blivestream/i.test(phrase) ? '' : phrase;
    }

    function list(values, max, normalize = text => text.trim(), allowed = () => true) {
        if (!Array.isArray(values)) return [];
        return [...new Set(values.filter(text => typeof text === 'string').map(normalize)
            .filter(text => text && text.length <= max && allowed(text)))];
    }

    // The prompt asks for generic activities, not named products. Catch familiar brands
    // here too; neither the model nor a fixed list is a comprehensive brand directory.
    const ACTIVITY_BRAND = /\b(?:open\s*vibe|youtube|twitch|tiktok|discord|instagram|facebook|snapchat|twitter|reddit|github|google|microsoft|nintendo|playstation|xbox|roblox|minecraft|fortnite|valorant|netflix|spotify|chatgpt|openai|tesla|steam deck|steam gaming|obs|grand theft auto)\b/i;
    const ACTIVITY_PHRASE = /^\p{L}[\p{L}\p{M}]*(?:[-'’][\p{L}\p{M}]+)*(?: \p{L}[\p{L}\p{M}]*(?:[-'’][\p{L}\p{M}]+)*){0,3}$/u;

    function cleanActivities(input, allowed = () => true) {
        if (!Array.isArray(input)) return [];
        const out = [], seen = new Set();
        for (const raw of input) {
            if (typeof raw !== 'string') continue;
            const phrase = raw.normalize('NFC').trim().replace(/\s+/g, ' ')
                .replace(/^["“‘]+|["”’.,;:!?]+$/g, '').trim();
            if (phrase.length > 60 || !ACTIVITY_PHRASE.test(phrase) || ACTIVITY_BRAND.test(phrase) || !allowed(phrase)) continue;
            const lower = phrase.toLowerCase();
            // Deduplicate the same wording while retaining the first apostrophe style.
            const key = lower.replaceAll('’', "'");
            if (seen.has(key)) continue;
            const first = Array.from(lower)[0];
            const clean = first.toUpperCase() + lower.slice(first.length);
            if (clean.length > 60 || !ACTIVITY_PHRASE.test(clean) || !allowed(clean)) continue;
            seen.add(key);
            out.push(clean);
            if (out.length === 24) break;
        }
        return out;
    }

    function parse(batch, allowed) {
        if (batch?.ai !== true || !Number.isSafeInteger(batch.updated_at) || batch.updated_at <= 0
            || !Number.isSafeInteger(batch.next_at) || batch.next_at <= batch.updated_at) return null;
        const audiences = list(batch.audiences, 60, audience, allowed);
        const quips = list(batch.quips, 120, undefined, allowed);
        if (!audiences.length && !quips.length) return null;
        const activities = cleanActivities(batch.activities, allowed);
        return { audiences, quips, activities, updated_at: batch.updated_at, next_at: batch.next_at };
    }

    function activity(activities, phrase) {
        if (!phrase || !activities?.length) return 'Live streaming';
        const i = Math.abs([...phrase].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) | 0, 7));
        return activities[i % activities.length];
    }

    const overdueHideMs = 10 * 60 * 1000;

    function clock(ms) {
        const seconds = Math.floor(ms / 1000);
        return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
            .map(value => String(value).padStart(2, '0')).join(':');
    }

    const compactActivity = (text) => text.length > 31;

    /* "Right now" on the hero's stat board (`now`), drawn the same by the server's first paint (server/seo/pages.js) and
       the browser's board (app-home.js). With nobody live (the owner, 12-27) it tells what there is instead of three
       zeros: the last stream that ended, how many chatted today, the next scheduled stream. Both layers sit in one grid
       cell, the hidden one inert, so the panel has the same height live and quiet and nothing moves when it turns. `q` is
       server/home/quiet-now.js view(): its words are chosen there; without it (an answer from before it) the panel is the
       live numbers alone, as before. */
    const escHTML = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
    const channel = (u) => (/^[a-z0-9_-]{1,64}$/i.test(String(u || '')) ? `/@${encodeURIComponent(u)}` : null);
    const name = (x) => escHTML(x.display_name || x.username);
    const isQuiet = (q) => !!q && q.live === 0;

    /** The quiet layer: who was on last and Watch, the day's chat, and what comes next (else a way to go live). Names and
     *  titles are no <b>: home-fx.js counts up every <b> on the board that reads as a number (a channel called "2024"). */
    function quietHTML(q, hidden) {
        const last = q.last && channel(q.last.username) && q.last.when ? q.last : null;
        const next = q.next && channel(q.next.username) && q.next.when ? q.next : null;
        const chatted = Number.isSafeInteger(q.chatted) && q.chatted > 0 ? q.chatted : 0;
        const ended = last ? (last.when.ago ? `<time datetime="${escHTML(last.when.iso)}" data-ovk-ago>${escHTML(last.when.text)}</time>`
            : `${last.when.text === 'Yesterday' ? '' : 'on '}<time datetime="${escHTML(last.when.iso)}">${escHTML(last.when.text === 'Yesterday' ? 'yesterday' : last.when.text)}</time>`) : '';
        const lead = `<p class="hsd-q-lead">Nobody is live${chatted ? ` · <b>${chatted.toLocaleString('en-US')}</b> chatted today` : ''}</p>`;
        const card = last ? `<a class="hsd-q-last" href="${channel(last.username)}"><span class="hsd-q-who"><span class="hsd-q-em">${name(last)}</span>${last.title ? `<span class="hsd-q-title">${escHTML(last.title)}</span>` : ''}</span><small class="hsd-q-when">Ended ${ended}</small><span class="hsd-q-watch"><i class="fa-solid fa-play" aria-hidden="true"></i>Watch</span></a>` : '';
        const after = next ? `<a class="hsd-q-next" href="${channel(next.username)}/agents"><i class="fa-regular fa-clock" aria-hidden="true"></i><span>Next: <span class="hsd-q-em">${next.title ? escHTML(next.title) : name(next)}</span>${next.title ? ` · ${name(next)}` : ''} · <time datetime="${escHTML(next.when.iso)}">${escHTML(next.when.text)}</time></span></a>`
            : last ? '' : '<a class="hsd-q-next" href="/broadcast"><i class="fa-solid fa-tower-broadcast" aria-hidden="true"></i><span>Be the first on air: <span class="hsd-q-em">Go live</span></span></a>';
        return `<div class="hsd-quiet"${hidden ? ' aria-hidden="true" inert' : ''}>${lead}${card}${after}</div>`;
    }

    /** The whole "Right now" section: the live numbers (`row`, their chips) and the quiet layer, then the viewers line. */
    function section(row, spark, q) {
        const head = '<h3><span class="hsd-pulse" aria-hidden="true"></span>Right now</h3>';
        if (!q) return `<section class="hsd-now" aria-label="Right now">${head}<div class="hsd-now-row">${row}</div>${spark || ''}</section>`;
        const quiet = isQuiet(q);
        return `<section class="hsd-now" aria-label="Right now"${quiet ? ' data-quiet' : ''}>${head}<div class="hsd-now-stack"><div class="hsd-now-row"${quiet ? ' aria-hidden="true" inert' : ''}>${row}</div>${quietHTML(q, !quiet)}</div>${spark || ''}</section>`;
    }

    /** In the page: turn a drawn section to what a newer answer says (live or quiet), in place, with no change of size.
     *  A section drawn without the quiet layer (the first answer had no facts: one from before them, or a read that
     *  failed or timed out) gets its stack on the first answer that has them. An answer without facts (`q` null, the
     *  read unavailable) is never "nobody live": the live numbers show, the old layer is kept out of sight for the
     *  height, and the next answer with facts draws it again. */
    function apply(el, q) {
        if (!el) return false;
        const facts = q && typeof q === 'object' && !Array.isArray(q) ? q : null;
        let stack = el.querySelector('.hsd-now-stack');
        const row = (stack || el).querySelector('.hsd-now-row');
        if (!row) return false;
        if (!stack) {
            if (!facts) return true;   // the live numbers alone, as drawn
            stack = el.ownerDocument.createElement('div');
            stack.className = 'hsd-now-stack';
            row.before(stack);
            stack.appendChild(row);
        }
        const quiet = isQuiet(facts);
        const old = stack.querySelector('.hsd-quiet');
        if (facts) {
            // Drawn again only when the words change (the page's serialisation of the layer differs from the markup).
            const html = quietHTML(facts, !quiet);
            if (!old || stack._ovQuiet !== html) {
                if (old) old.outerHTML = html; else stack.insertAdjacentHTML('beforeend', html);
                stack._ovQuiet = html;
                if (root.OpenVibeKitWeb && typeof root.OpenVibeKitWeb.enhance === 'function') { try { root.OpenVibeKitWeb.enhance(stack); } catch { /* the time stays as drawn */ } }
            }
        } else if (old) {
            old.setAttribute('aria-hidden', 'true');
            old.toggleAttribute('inert', true);
            stack._ovQuiet = '';
        }
        row.toggleAttribute('inert', quiet);
        if (quiet) row.setAttribute('aria-hidden', 'true'); else row.removeAttribute('aria-hidden');
        el.toggleAttribute('data-quiet', quiet);
        return true;
    }

    const now = { section, quietHTML, apply, isQuiet };

    const api = { parse, activity, cleanActivities, compactActivity, clock, overdueHideMs, now };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.OVHomeHeroCopy = api;
})(typeof window !== 'undefined' ? window : globalThis);

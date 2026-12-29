/*
   OpenVibe.Live — a channel's social links (server/social/): brand-coloured pills on the offline screen, rich cards in
   About (live status, latest posts or videos, repositories, page previews, loaded when they scroll into view), and the
   editor in About's edit mode. Links come from GET /api/streams/channel/:username (social_links); previews from
   /api/social/preview/:username/:index.
*/
(function () {
    'use strict';
    const escH = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const ago = (iso) => {
        const t = Date.parse(iso || ''); if (!t) return '';
        const s = Math.max(1, Math.round((Date.now() - t) / 1000));
        for (const [n, u] of [[31536000, 'y'], [2592000, 'mo'], [86400, 'd'], [3600, 'h'], [60, 'm']]) if (s >= n) return `${Math.floor(s / n)}${u} ago`;
        return 'just now';
    };
    const label = (l) => l.label || (l.handle ? (['x', 'tiktok', 'threads', 'instagram', 'twitch', 'kick', 'github', 'bluesky', 'mastodon', 'openvibe'].includes(l.kind) && !String(l.handle).startsWith('@') ? `@${l.handle}` : l.handle) : (l.kind === 'website' || l.kind === 'custom' ? l.url.replace(/^https:\/\/(www\.)?/, '') : l.name));

    /** Pills: one line of links (the offline screen). */
    function pills(host, links) {
        if (!host) return;
        host._sheet?.remove();
        // This link opens the person's OpenVibe.Network profile.
        const text = (l) => (l.kind === 'openvibe' ? 'Network profile' : l.auto ? l.name : label(l));
        const ordered = [...(links || [])].sort((a, b) => (a.kind === 'openvibe' ? -1 : 0) - (b.kind === 'openvibe' ? -1 : 0));
        host.innerHTML = ordered.map((l) => `<a class="ch-social-pill" style="--sc:${escH(l.color)}" href="${escH(l.url)}" target="_blank" rel="noopener me" title="${escH(l.name)}${l.auto ? ' (connected)' : ''}${l.kind === 'openvibe' ? ` ${escH(label(l))}` : ''}"><i class="${escH(l.icon)}" aria-hidden="true"></i><span>${escH(text(l))}</span></a>`).join('');
        host.hidden = !(links || []).length;
        // A rail drawn again keeps the element, and with it where it was scrolled (UI note #505, 12-11: /@alex opened with
        // the rail at its end and Network profile cut off on the left): every drawing starts at the first link.
        host.scrollLeft = 0;
        const fold = () => {
            if (host.hidden || !host.getClientRects().length) return;
            host.querySelector('.ch-social-more')?.remove();
            const chips = [...host.querySelectorAll('.ch-social-pill')];
            chips.forEach((chip) => { chip.hidden = false; });
            if (!chips.length) return;
            // Two lines where the pills wrap; one line on a phone's offline header, where they do not (12-12, Codex's phone
            // walk, UI note 562: that line scrolled sideways with no sign of it, Kick cut at the right and, once
            // scrolled, Network profile at the left). What does not fit waits behind +N either way.
            const oneLine = getComputedStyle(host).flexWrap === 'nowrap';
            const limit = host.getBoundingClientRect().right - (parseFloat(getComputedStyle(host).paddingRight) || 0);
            const firstTop = chips[0].offsetTop;
            const secondTop = oneLine ? null : chips.find((chip) => chip.offsetTop > firstTop + 2)?.offsetTop;
            if (!oneLine && secondTop == null) return;
            const beyond = (el) => (oneLine ? el.getBoundingClientRect().right > limit + 1 : el.offsetTop > secondTop + 2);
            let hidden = chips.filter(beyond);
            if (!hidden.length) return;
            const more = document.createElement('button');
            more.type = 'button';
            more.className = 'ch-social-more';
            host.append(more);
            do {
                hidden.forEach((chip) => { chip.hidden = true; });
                more.textContent = `+${hidden.length}`;
                more.setAttribute('aria-label', `Show ${hidden.length} more profile links`);
                if (!beyond(more)) break;
                const last = chips.filter((chip) => !chip.hidden).pop();
                if (!last) break;
                hidden.unshift(last);
            } while (hidden.length < chips.length);
            const sheet = host._sheet || document.createElement('dialog');
            sheet.className = 'ch-social-sheet';
            sheet.innerHTML = `<strong>Profile links</strong><div class="ch-social-sheet-links"></div><button type="button" class="ovk-btn">Close</button>`;
            sheet.querySelector('.ch-social-sheet-links').append(...chips.map((chip) => { const copy = chip.cloneNode(true); copy.hidden = false; return copy; }));
            sheet.querySelector('button').onclick = () => sheet.close();
            if (!sheet.isConnected) document.body.append(sheet);
            host._sheet = sheet;
            more.onclick = () => sheet.showModal();
        };
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(fold);
        // The pills grow when their icons arrive (~1.4 s): fold again then (the line itself keeps its width).
        if (document.fonts && document.fonts.ready) document.fonts.ready.then(fold);
        if (typeof setTimeout === 'function') setTimeout(fold, 1600);
        if (!host._resizeObserver && window.ResizeObserver) {
            host._resizeObserver = new ResizeObserver(fold);
            host._resizeObserver.observe(host);
        }
    }

    /** Rich cards (About): the card is a link at once; its preview fills in when it scrolls into view. */
    function cards(host, links, username) {
        if (!host) return;
        if (!(links || []).length) { host.innerHTML = ''; host.hidden = true; return; }
        host.hidden = false;
        // Many links fold (12-15, the owner: "if user has multiple channels … make sections expandable"): the first
        // SHOW, then "Show all N" opens the rest in place.
        const SHOW = 4;
        const many = links.length > SHOW;
        host.innerHTML = `<h3 class="ch-socials-head ch-sub-h"><i class="fa-solid fa-link ch-sec-ic" aria-hidden="true"></i>Links</h3><div class="ch-socials-grid${many ? ' is-folded' : ''}">${links.map((l, i) => `
            <article class="ch-social-card" style="--sc:${escH(l.color)}" data-i="${i}">
                <a class="ch-social-card-top" href="${escH(l.url)}" target="_blank" rel="noopener me">
                    <span class="ch-social-ico"><i class="${escH(l.icon)}" aria-hidden="true"></i></span>
                    <span class="ch-social-id"><b>${escH(l.name)}</b><small>${escH(label(l))}</small></span>
                    <span class="ch-social-live" hidden>LIVE</span>
                    <i class="fa-solid fa-arrow-up-right-from-square ch-social-out" aria-hidden="true"></i>
                </a>
                <div class="ch-social-body"></div>
            </article>`).join('')}</div>${many ? `<button type="button" class="ch-socials-all" aria-expanded="false"><span>Show all ${links.length}</span><i class="fa-solid fa-chevron-down" aria-hidden="true"></i></button>` : ''}`;
        const allBtn = host.querySelector('.ch-socials-all');
        if (allBtn) allBtn.addEventListener('click', () => {
            const grid = host.querySelector('.ch-socials-grid');
            const open = grid.classList.toggle('is-folded') === false;
            allBtn.setAttribute('aria-expanded', String(open));
            allBtn.querySelector('span').textContent = open ? 'Show fewer' : `Show all ${links.length}`;
            if (open) grid.querySelectorAll('.ch-social-card').forEach((c) => host._ovIo ? host._ovIo.observe(c) : load(c));
        });
        const load = (card) => {
            if (card.dataset.loaded) return;
            card.dataset.loaded = '1';
            const i = card.dataset.i;
            card._ovPreview = `/api/social/preview/${encodeURIComponent(username)}/${i}`;
            fetch(card._ovPreview, { headers: { Accept: 'application/json' } })
                .then((r) => (r.ok ? r.json() : null)).then((p) => fill(card, links[i], p)).catch(() => {});
        };
        const all = host.querySelectorAll('.ch-social-card');
        if (host._ovIo) host._ovIo.disconnect();   // one observer per host: a re-render replaces it
        if ('IntersectionObserver' in window) {
            const io = host._ovIo = new IntersectionObserver((ents) => { for (const e of ents) if (e.isIntersecting) { io.unobserve(e.target); load(e.target); } }, { rootMargin: '300px' });
            all.forEach((c) => io.observe(c));
        } else all.forEach(load);
    }

    // Compact About links use the very same public previews and original server link indices.
    // Never use the OpenVibe profile link as an elsewhere card, never fetch a hidden/removed profile.
    function compact(host, shelf, links, username, since) {
        if (!host || !shelf) return;
        host._ovIo?.disconnect();
        host.replaceChildren(); shelf.replaceChildren(); host.hidden = shelf.hidden = true;
        const el = (tag, cls, text) => {
            const n = document.createElement(tag);
            if (cls) n.className = cls;
            if (text != null) n.textContent = String(text);
            return n;
        };
        const url = value => {
            try { const u = new URL(value); return /^(https?):$/.test(u.protocol) ? u.href : null; } catch { return null; }
        };
        const seen = new Set(), pending = [];
        const row = el('div','ch-elsewhere-row');
        let own = null;
        for (const [i, link] of (links || []).entries()) {
            const href = url(link.url);
            if (!href) continue;
            if (link.kind === 'openvibe') { if (!own) own = { i, link, href }; continue; }
            const key = href.replace(/\/$/, '');
            if (seen.has(key)) continue;
            seen.add(key);
            const a = el('a','ch-elsewhere-link');
            a.href = href; a.target = '_blank'; a.rel = 'noopener me'; a.title = link.name + ' · ' + label(link);
            const icon = el('i', link.icon || 'fa-solid fa-link'); icon.setAttribute('aria-hidden','true');
            icon.style.color = link.color || '';
            const title = el('span','ch-elsewhere-name', `${link.name || 'Link'} · ${label(link)}`);
            const metric = el('span','ch-elsewhere-count'); metric.hidden = true;
            a.append(icon, title, metric); row.append(a);
            pending.push({ i, node: a, fill: p => {
                // Provider previews may include prose. Only an explicit positive count gets a compact metric.
                const match = String(p.subtitle || '').split(' · ').map(x => /^(\d[\d,]*)(?:\+)?\s+(followers?|subscribers?|posts?|repositories|videos?)$/i.exec(x.trim())).find(x => x && Number(x[1].replace(/,/g,'')) > 0);
                if (match) { metric.textContent = match[0]; metric.hidden = false; }
            } });
        }
        if (row.children.length) { host.hidden = false; host.append(el('h3','ch-socials-head ch-sub-h','Where else'), row); }
        if (own) {
            // Reserve no blank block while the collection is unknown. The hidden trigger is the existing About area.
            const target = host.hidden ? shelf.parentElement : host;
            pending.push({ i: own.i, node: target, fill: p => {
                const chips = Array.isArray(p.chips) ? p.chips : [];
                const member = chips.find(x => /^since \d{4}$/.test(String(x)));
                if (member && since) since.textContent = 'On OpenVibe ' + member;
                const count = chips.find(x => /^\d[\d,]*\+? items?$/.test(String(x)) && Number(String(x).replace(/[^\d]/g,'')) > 0);
                const rarity = { common:0, uncommon:1, rare:2, epic:3, legendary:4 };
                const tiles = (Array.isArray(p.tiles) ? p.tiles : []).filter(t => t && t.name).slice().sort((a,b) => (rarity[b.rarity] || 0) - (rarity[a.rarity] || 0)).slice(0,12);
                if (!count && !tiles.length) return;
                const heading = el('h3','ch-socials-head ch-sub-h','What they collected');
                const strip = el('div','ch-collection-strip');
                for (const t of tiles) {
                    const tip = [t.name, [t.rarity, t.kind].filter(Boolean).join(' ')].filter(Boolean).join(' · ');
                    const a = el('a','ch-social-tile'); a.href = url(t.url) || own.href; a.target='_blank'; a.rel='noopener';
                    a.dataset.rarity = Object.hasOwn(rarity, t.rarity) ? t.rarity : 'common'; a.title=tip; a.dataset.ovTip=tip; a.setAttribute('aria-label',tip);
                    if (url(t.image)) {
                        const img=el('img'); img.alt=''; img.loading='lazy';
                        img.src = /^https:\/\/openvibe\.media\/o\//.test(t.image) ? t.image + '?w=96&fmt=webp' : t.image;
                        a.append(img);
                    } else a.append(el('span','ch-social-tile-emoji',t.emoji || '◇'));
                    strip.append(a);
                }
                const all=el('a','ch-collection-all ch-ib',count || 'Collection');
                all.href=url(p.more && p.more.url)||own.href; all.target='_blank'; all.rel='noopener'; all.title='Their whole collection';
                shelf.replaceChildren(heading,strip,all); shelf.hidden=false;
            }});
        }
        const byNode = new Map();
        for (const p of pending) {
            if (!p.node) continue;
            const entries = byNode.get(p.node) || []; entries.push(p); byNode.set(p.node,entries);
        }
        const load = node => {
            for (const p of byNode.get(node) || []) {
                // Existing preview endpoint checks that the visible link still belongs to this channel.
                fetch(`/api/social/preview/${encodeURIComponent(username)}/${p.i}`, { headers:{Accept:'application/json'} })
                    .then(r=>r.ok?r.json():null).then(data=>{ if (data && !data.error && !data.disabled && host.isConnected) p.fill(data); }).catch(()=>{});
            }
            byNode.delete(node);
        };
        if ('IntersectionObserver' in window) {
            const io=host._ovIo=new IntersectionObserver(entries=>{ for (const e of entries) if(e.isIntersecting){io.unobserve(e.target);load(e.target);} },{rootMargin:'300px'});
            for (const node of byNode.keys()) io.observe(node);
        } else for (const node of byNode.keys()) load(node);
    }

    // A live card whose cover is missing, or failed to load, asks for its preview again while it stays on the page (review,
    // 12-21): a restream Kick has not snapshotted gets OpenVibe's own live frame once the restream is up. 30 s (the
    // preview's cache for such a card), then longer, at most every 5 minutes; nothing while the tab is hidden.
    const RECOVER_MS = [30000, 60000, 120000, 300000];
    function recover(card, link) {
        if (card._ovRecover || !card._ovPreview) return;
        const n = card._ovRecoverN || 0;
        card._ovRecover = setTimeout(function ovRecoverCover() {
            card._ovRecover = null;
            if (!card.isConnected) return;
            if (document.hidden) { recover(card, link); return; }
            card._ovRecoverN = n + 1;
            fetch(card._ovPreview, { headers: { Accept: 'application/json' }, cache: 'no-cache' })
                .then((r) => (r.ok ? r.json() : null))
                .then((p) => { if (!card.isConnected) return; if (p) fill(card, link, p); else recover(card, link); })
                .catch(() => { if (card.isConnected) recover(card, link); });
        }, RECOVER_MS[Math.min(n, RECOVER_MS.length - 1)]);
    }

    function fill(card, link, p) {
        if (!p || p.error || p.disabled) return;
        const body = card.querySelector('.ch-social-body');
        const bits = [];
        const live = !!(p.live && p.live.live);
        // The LIVE badge follows the latest answer: a card that asked again may hear the stream ended.
        const badge = card.querySelector('.ch-social-live');
        if (badge) badge.hidden = !live;
        card.classList.toggle('is-live', live);
        // The viewer count stands on its own line when there is no cover, so a missing or failed picture never takes
        // the count with it (review, 12-21); over a cover it sits in the picture's corner.
        const count = live && p.live.viewers != null ? `<span class="ch-social-livecount"><i class="fa-solid fa-eye" aria-hidden="true"></i> ${escH(Number(p.live.viewers).toLocaleString())}</span>` : '';
        if (live) {
            if (p.live.thumbnail) bits.push(`<a class="ch-social-livethumb" href="${escH(link.url)}" target="_blank" rel="noopener"><img src="${escH(p.live.thumbnail)}" alt="" loading="lazy">${count}</a>`);
            else if (count) bits.push(`<p class="ch-social-livemeta">${count}</p>`);
            if (p.live.title) bits.push(`<p class="ch-social-livetitle">${escH(p.live.title)}</p>`);
        }
        // OpenVibe's card (12-15): the person's picture takes the icon's place, the counts sit by their name as chips, and
        // their inventory is a grid; no line under the header that only says it again.
        if (link.kind === 'openvibe' && (p.image || (p.chips || []).length || (p.tiles || []).length)) {
            const ico = card.querySelector('.ch-social-ico');
            if (ico && p.image) { ico.classList.add('has-face'); ico.innerHTML = `<img src="${escH(p.image)}" alt="" loading="lazy">`; }
            const id = card.querySelector('.ch-social-id');
            if (id && (p.chips || []).length && !id.querySelector('.ch-social-chips')) id.insertAdjacentHTML('beforeend', `<span class="ch-social-chips">${p.chips.map((c) => `<span>${escH(c)}</span>`).join('')}</span>`);
            const tiles = (p.tiles || []).map((t) => {
                const tip = `${t.name}${t.kind ? ` · ${t.rarity.charAt(0).toUpperCase() + t.rarity.slice(1)} ${t.kind.toLowerCase()}` : ''}`;
                const pic = t.image ? `<img src="${escH(/^https:\/\/openvibe\.media\/o\//.test(t.image) ? `${t.image}?w=96&fmt=webp` : t.image)}" alt="" loading="lazy">` : (t.emoji ? `<span class="ch-social-tile-emoji" aria-hidden="true">${escH(t.emoji)}</span>` : `<i class="fa-solid fa-gem" aria-hidden="true"></i>`);
                return `<a class="ch-social-tile" data-rarity="${escH(t.rarity)}" href="${escH(t.url || link.url)}" target="_blank" rel="noopener" title="${escH(tip)}" aria-label="${escH(tip)}" data-ov-tip="${escH(tip)}">${pic}</a>`;
            });
            if (p.more && p.more.count) tiles.push(`<a class="ch-social-tile is-more" href="${escH(p.more.url || link.url)}" target="_blank" rel="noopener" title="Their whole inventory">+${escH(String(p.more.count))}${p.more.plus ? '+' : ''}</a>`);
            if (tiles.length) bits.push(`<div class="ch-social-tiles" role="list" aria-label="Their inventory">${tiles.join('')}</div>`);
        } else if ((p.title && p.title.trim().toLowerCase() !== String(link.name || '').trim().toLowerCase() && p.title.trim().replace(/^@/, '').toLowerCase() !== String(link.handle || '').replace(/^@/, '').toLowerCase()) || p.subtitle) {
            bits.push(`<div class="ch-social-meta">${p.image && !(p.live && p.live.live) ? `<img class="ch-social-avatar" src="${escH(p.image)}" alt="" loading="lazy">` : ''}<div>${p.title ? `<b>${escH(p.title)}</b>` : ''}${p.subtitle ? `<small>${escH(p.subtitle)}</small>` : ''}</div></div>`);
        }
        if ((p.items || []).length) {
            bits.push(`<ul class="ch-social-items">${p.items.slice(0, 3).map((it) => `<li><a href="${escH(it.url || link.url)}" target="_blank" rel="noopener">${it.image ? `<img src="${escH(it.image)}" alt="" loading="lazy">` : ''}<span>${escH(it.text || '')}${it.at ? `<time>${escH(ago(it.at))}</time>` : ''}</span></a></li>`).join('')}</ul>`);
        }
        if (p.embed) bits.push(`<button type="button" class="btn btn-sm btn-outline ch-social-embed-btn"><i class="fa-brands fa-x-twitter"></i> Show recent posts</button>`);
        body.innerHTML = bits.join('');
        // A live cover that does not load (an ended stream's frame answers 404, never an archive picture) must not sit
        // on screen as a broken image: the picture goes, the count takes its own line, LIVE and the title stay, and the
        // card asks again for a cover (review, 12-20 and 12-21).
        const liveImg = body.querySelector('.ch-social-livethumb img');
        if (liveImg) {
            liveImg.addEventListener('load', () => { card._ovRecoverN = 0; }, { once: true });
            liveImg.addEventListener('error', () => {
                const tile = liveImg.closest('.ch-social-livethumb');
                if (!tile || !tile.isConnected) return;
                if (count) { const line = document.createElement('p'); line.className = 'ch-social-livemeta'; line.innerHTML = count; tile.replaceWith(line); } else tile.remove();
                recover(card, link);
            }, { once: true });
        } else if (live) recover(card, link);
        const btn = body.querySelector('.ch-social-embed-btn');
        if (btn) btn.addEventListener('click', () => {
            const f = document.createElement('iframe');
            f.className = 'ch-social-embed';
            f.src = p.embed; f.loading = 'lazy'; f.title = `Posts by ${label(link)} on X`;
            // No allow-same-origin: the frame is served from this origin, so that flag would hand X's script our
            // cookies, storage and DOM. Scripts and popups are all the public timeline needs.
            f.setAttribute('sandbox', 'allow-scripts allow-popups allow-popups-to-escape-sandbox');
            btn.replaceWith(f);
        });
    }

    // ── Editor (About → edit) ─────────────────────────────
    let _state = null;   // { links: [{ kind, url, label, preview }], hidden_auto: [], connected: [], missing: [] }
    let _catalog = null;
    let _onDirty = () => {};

    function editorState(ch) {
        const saved = (ch.social_links || []).filter((l) => !l.auto).map((l) => ({ kind: l.kind, url: l.url, label: l.label || '', preview: l.preview !== false }));
        const ed = ch.social_links_editor || {};
        _state = { links: saved, hidden_auto: (ed.hidden_auto || []).slice(), connected: ed.connected || [], missing: ed.restreams_without_link || [] };
        return _state;
    }

    async function editor(host, ch, onDirty) {
        if (!host) return;
        _onDirty = onDirty || (() => {});
        if (!_state) editorState(ch);
        if (!_catalog) { try { _catalog = (await (await fetch('/api/social/catalog')).json()).platforms; } catch { _catalog = []; } }
        const opts = (sel) => _catalog.map((p) => `<option value="${escH(p.kind)}"${p.kind === sel ? ' selected' : ''}>${escH(p.name)}</option>`).join('');
        const s = _state;
        host.innerHTML = `
            <label class="ch-edit-label"><i class="fa-solid fa-link"></i> Social links</label>
            ${s.connected.length ? `<div class="ch-social-connected">${s.connected.map((c) => `
                <label class="ch-social-conn" style="--sc:${escH(c.color)}"><input type="checkbox" data-auto="${escH(c.kind)}" ${s.hidden_auto.includes(c.kind) ? '' : 'checked'}>
                <i class="${escH(c.icon)}"></i> ${c.kind === 'openvibe' ? 'Show your OpenVibe profile' : `Show your connected ${escH(c.name)}`} (${escH(label(c))})</label>`).join('')}</div>` : ''}
            ${s.missing.length ? `<p class="muted ch-social-hint">You restream to ${s.missing.map((k) => escH((_catalog.find((p) => p.kind === k) || {}).name || k)).join(', ')}: add ${s.missing.length === 1 ? 'that channel' : 'those channels'} below so viewers can find you there.</p>` : ''}
            <div class="ch-social-rows">${s.links.map((l, i) => `
                <div class="ch-social-row" data-i="${i}">
                    <select data-f="kind" aria-label="Platform">${opts(l.kind)}</select>
                    <input data-f="url" value="${escH(l.url)}" placeholder="Profile URL or @handle" maxlength="300" aria-label="Link">
                    <input data-f="label" value="${escH(l.label)}" placeholder="Label (optional)" maxlength="40" aria-label="Label">
                    <label class="ch-social-prev" title="Show a live preview (posts, videos, live status)"><input type="checkbox" data-f="preview" ${l.preview ? 'checked' : ''}> Preview</label>
                    <button type="button" class="btn btn-sm btn-outline" data-act="up" title="Move up" ${i === 0 ? 'disabled' : ''}><i class="fa-solid fa-arrow-up"></i></button>
                    <button type="button" class="btn btn-sm btn-outline" data-act="del" title="Remove"><i class="fa-solid fa-trash"></i></button>
                </div>`).join('')}</div>
            <button type="button" class="btn btn-sm btn-outline" data-act="add" ${s.links.length >= 16 ? 'disabled' : ''}><i class="fa-solid fa-plus"></i> Add a link</button>`;
        host.onchange = host.oninput = (e) => {
            const t = e.target;
            if (t.dataset.auto) { const k = t.dataset.auto; s.hidden_auto = t.checked ? s.hidden_auto.filter((x) => x !== k) : [...new Set([...s.hidden_auto, k])]; _onDirty(); return; }
            const row = t.closest('.ch-social-row'); if (!row) return;
            const l = s.links[Number(row.dataset.i)]; const f = t.dataset.f;
            if (!l || !f) return;
            l[f] = t.type === 'checkbox' ? t.checked : t.value;
            if (f === 'url' && /^https?:\/\//i.test(t.value)) {
                // Pick the platform from a pasted URL.
                try { const host2 = new URL(t.value).hostname.replace(/^www\./, ''); const hit = _catalog.find((p) => ({ 'x.com': 'x', 'twitter.com': 'x', 'bsky.app': 'bluesky', 'youtu.be': 'youtube' }[host2] || host2.split('.')[0]) === p.kind); if (hit && hit.kind !== l.kind) { l.kind = hit.kind; row.querySelector('select').value = hit.kind; } } catch { /* typing */ }
            }
            _onDirty();
        };
        host.onclick = (e) => {
            const b = e.target.closest('button[data-act]'); if (!b) return;
            const act = b.dataset.act; const row = b.closest('.ch-social-row'); const i = row ? Number(row.dataset.i) : -1;
            if (act === 'add') s.links.push({ kind: 'custom', url: '', label: '', preview: true });
            if (act === 'del') s.links.splice(i, 1);
            if (act === 'up' && i > 0) { const [m] = s.links.splice(i, 1); s.links.splice(i - 1, 0, m); }
            _onDirty();
            editor(host, ch, _onDirty);
        };
    }

    /** What About's save sends. */
    function payload() {
        if (!_state) return undefined;
        return { links: _state.links.filter((l) => String(l.url || '').trim()), hidden_auto: _state.hidden_auto };
    }
    function reset() { _state = null; }

    window.ChannelSocials = { pills, cards, compact, editor, payload, reset };
})();

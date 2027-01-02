/**
 * recap.js — the after-show report page (/recap/:streamId).
 * Renders what /api/recap/:id returns: grade + headline + AI summary, stat tiles, the viewer
 * curve with chat bars, moment of the night + the Rundown's takes, top chatters, clips, the VOD, share.
 */
(function () {
    'use strict';
    const GRADE = { S: { color: '#fbbf24', label: 'Legendary night' }, A: { color: '#a78bfa', label: 'Great night' }, B: { color: '#38bdf8', label: 'Solid night' }, C: { color: '#94a3b8', label: 'Quiet night' } };
    // The four audiences, in the Rundown episode page's words: a report follows its episode's setting, and the
    // same Share sheet (kind rundown-episode) changes it from here too.
    const AUD = {
        public: ['Everyone', 'fa-earth-americas', 'Anyone can find it.'],
        link: ['Anyone with the link', 'fa-link', 'Left off the listings; its link opens it.'],
        people: ['Specific people', 'fa-user-group', 'Only the people you add.'],
        private: ['Only me', 'fa-lock', 'Nobody else sees it.'],
    };
    const n = (v) => Number(v || 0).toLocaleString();
    const dur = (sec) => { sec = Math.max(0, Math.round(sec || 0)); const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60); return h ? `${h}h ${m}m` : `${m}m`; };
    const when = (ts) => { const t = Date.parse(String(ts || '').replace(' ', 'T') + (String(ts || '').endsWith('Z') ? '' : 'Z')); return Number.isFinite(t) ? new Date(t).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : ''; };
    const av = (u, size) => `<span class="recap-avatar" style="width:${size}px;height:${size}px;${u.profile_color ? `background:${esc(u.profile_color)}` : ''}">${u.avatar_url ? `<img src="${esc(typeof ovImgW === 'function' ? ovImgW(u.avatar_url, size > 72 ? 320 : size > 40 ? 160 : 96) : u.avatar_url)}" data-full="${esc(u.avatar_url)}" alt="" loading="lazy" onerror="if(this.dataset.full&&this.src!==this.dataset.full){this.src=this.dataset.full;return}">` : esc(String(u.display_name || u.username || '?').charAt(0).toUpperCase())}</span>`;
    // Inside Live the SPA navigates; a recording or clip opens on openvibe.video (a plain link).
    const go = (href) => (/^https?:\/\//.test(href) ? `href="${esc(href)}"` : `href="${esc(href)}" onclick="return handleLinkClick(event, '${esc(href)}')"`);

    function curveSvg(curve, startedAt) {
        if (!curve || curve.length < 2) return '';
        const W = 720, H = 150, padL = 4, padR = 4, top = 14, base = 112, barTop = 118, barBase = 148;
        const maxV = Math.max(1, ...curve.map(p => p[1]));
        const maxC = Math.max(1, ...curve.map(p => p[2]));
        const x = (i) => padL + (i / (curve.length - 1)) * (W - padL - padR);
        const y = (v) => base - (v / maxV) * (base - top);
        const pts = curve.map((p, i) => `${x(i).toFixed(1)},${y(p[1]).toFixed(1)}`);
        const area = `M${pts[0]} L${pts.join(' L')} L${x(curve.length - 1).toFixed(1)},${base} L${x(0).toFixed(1)},${base} Z`;
        const line = `M${pts.join(' L')}`;
        const bw = Math.max(1.5, (W - padL - padR) / curve.length - 1);
        const bars = curve.map((p, i) => p[2] > 0 ? `<rect x="${(x(i) - bw / 2).toFixed(1)}" y="${(barBase - (p[2] / maxC) * (barBase - barTop)).toFixed(1)}" width="${bw.toFixed(1)}" height="${((p[2] / maxC) * (barBase - barTop)).toFixed(1)}" rx="1" class="recap-bar"/>` : '').join('');
        let peakI = 0; curve.forEach((p, i) => { if (p[1] > curve[peakI][1]) peakI = i; });
        const t0 = Date.parse(String(startedAt || '').replace(' ', 'T') + 'Z');
        const tick = (i) => { const t = Date.parse(String(curve[i][0]).replace(' ', 'T') + 'Z'); return Number.isFinite(t) && Number.isFinite(t0) ? dur((t - t0) / 1000) : ''; };
        return `<svg class="recap-curve" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Viewers over the stream">
            <defs><linearGradient id="rcg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#a78bfa" stop-opacity="0.55"/><stop offset="1" stop-color="#a78bfa" stop-opacity="0.02"/></linearGradient></defs>
            <path d="${area}" fill="url(#rcg)"/><path d="${line}" fill="none" stroke="#c4b5fd" stroke-width="2.2" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>
            ${bars}
            <circle cx="${x(peakI).toFixed(1)}" cy="${y(curve[peakI][1]).toFixed(1)}" r="4.5" fill="#fbbf24" stroke="#0b0b12" stroke-width="2"/>
        </svg>
        <div class="recap-curve-axis"><span>start</span><span>peak ${n(curve[peakI][1])} · ${tick(peakI)} in</span><span>${tick(curve.length - 1)}</span></div>`;
    }

    function render(root, data, id) {
        const r = data.recap, w = r.write || {}, s = r.stream, u = r.streamer;
        const takes = r.takes || [];   // a recap written before the Rundown has none
        const g = GRADE[w.grade] || GRADE.B;
        const path = `/@${u.username}`;
        const owner = window.currentUser && (currentUser.id === u.id || currentUser.role === 'admin');
        const tiles = [
            ['fa-eye', n(s.peak_viewers), 'peak viewers'],
            r.viewers.avg != null ? ['fa-chart-line', n(r.viewers.avg), 'avg viewers'] : null,
            ['fa-comments', n(r.chat.messages), 'chat lines'],
            ['fa-users', n(r.chat.chatters), 'chatters'],
            ['fa-heart', `+${n(r.love.follows)}`, 'new follows'],
            r.love.tips ? ['fa-coins', n(r.love.tips_total), `in ${r.love.tips} tip${r.love.tips === 1 ? '' : 's'}`] : null,
            r.clips.length ? ['fa-scissors', n(r.clips.length), 'clips'] : null,
            r.chat.sounds ? ['fa-volume-high', n(r.chat.sounds), 'sound commands'] : null,
            takes.length ? ['fa-newspaper', n(takes.length), takes.length === 1 ? 'Rundown take' : 'Rundown takes'] : null,
        ].filter(Boolean).map(([i, v, l]) => `<div class="recap-tile"><i class="fa-solid ${i}"></i><b>${v}</b><span>${esc(l)}</span></div>`).join('');
        const medals = ['🥇', '🥈', '🥉', '4', '5'];
        const topN = r.chat.top[0] ? r.chat.top[0].n : 1;
        const chatters = r.chat.top.length ? `<div class="recap-card"><h3><i class="fa-solid fa-ranking-star"></i> Loudest in chat</h3><ol class="recap-chatters">${r.chat.top.map((c, i) => `<li><span class="recap-medal">${medals[i]}</span>${av(c, 26)}<a class="recap-chatter-name" ${go(`/@${c.username}`)}>${esc(c.display_name || c.username)}</a><span class="recap-chatter-bar"><i style="width:${Math.max(6, Math.round(c.n / topN * 100))}%"></i></span><span class="recap-chatter-n">${n(c.n)}</span></li>`).join('')}</ol>${r.chat.busiest_at ? `<div class="recap-fine">Busiest stretch: ${esc(when(r.chat.busiest_at))} (${n(r.chat.busiest_n)} lines in 5 min)</div>` : ''}</div>` : '';
        const takeLine = (t) => { const href = t.vod_id ? videoHref('vod', t.vod_id, Math.max(0, Math.round(t.sec || 0))) : null; const inner = `${t.text ? `“${esc(t.text)}”` : esc(t.title)}${t.topic ? ` <span class="muted">· ${esc(t.topic)}</span>` : ''}`; return href ? `<a class="recap-mic" ${go(href)}><i class="fa-solid fa-play"></i> ${inner}</a>` : `<div class="recap-mic">${inner}</div>`; };
        const moment = (w.moment || takes.length) ? `<div class="recap-card recap-moment"><h3><i class="fa-solid fa-fire"></i> Moment of the night</h3>${w.moment ? `<p class="recap-moment-text">${esc(w.moment)}</p>` : ''}${takes.length ? `<div class="recap-mics">${takes.map(takeLine).join('')}</div><div class="recap-fine"><a ${go(`/rundown/e/${s.id}`)}>The Rundown's episode</a></div>` : ''}</div>` : '';
        const clips = r.clips.length ? `<div class="recap-section"><h3><i class="fa-solid fa-scissors"></i> Clips from this stream</h3><div class="recap-clips">${r.clips.map(c => `<a class="recap-clip" ${go(videoHref('clip', c.id))}>${c.thumbnail_url ? `<img src="${esc(c.thumbnail_url)}" alt="" loading="lazy">` : '<span class="recap-clip-ph"><i class="fa-solid fa-scissors"></i></span>'}<span class="recap-clip-dur">${dur(c.duration_seconds)}</span><span class="recap-clip-title">${esc(c.title)}</span>${c.view_count ? `<span class="recap-clip-views"><i class="fa-solid fa-eye"></i> ${n(c.view_count)}</span>` : ''}</a>`).join('')}</div></div>` : '';
        const vod = r.vod ? `<a class="recap-vod" ${go(videoHref('vod', r.vod.id))}>${r.vod.thumbnail_url ? `<img src="${esc(r.vod.thumbnail_url)}" alt="" loading="lazy">` : ''}<span class="recap-vod-body"><b><i class="fa-solid fa-play"></i> Watch the VOD</b><span>${dur(r.vod.duration_seconds)} · the whole stream, with the transcript and AI moments</span></span></a>` : '';
        const more = (data.more || []).length ? `<div class="recap-section"><h3><i class="fa-solid fa-clock-rotate-left"></i> More nights from ${esc(u.display_name)}</h3><div class="recap-more">${data.more.map(m => `<a class="recap-more-item" ${go(`/recap/${m.stream_id}`)}><span class="recap-grade-mini" style="--g:${(GRADE[m.grade] || GRADE.B).color}">${esc(m.grade)}</span><span class="recap-more-title">${esc(m.headline || m.title)}</span><span class="recap-more-meta">${esc(timeAgo(m.ended_at))} · ${dur(m.duration_seconds)} · peak ${n(m.peak_viewers)}</span></a>`).join('')}</div></div>` : '';
        const shareUrl = `${location.origin}/recap/${id}`;
        const shareText = `${w.headline || s.title} — ${u.display_name}'s stream report on OpenVibe.Live`;
        // Who sees this report, as the server decided it on this read (mine/audience): the streamer sees who and
        // changes it with the Share sheet; anyone else let in by a link or by name sees the chip, as on the episode page.
        const mine = !!data.mine;
        const aud = AUD[data.audience] || AUD.public;
        const chip = !mine && data.audience && data.audience !== 'public'
            ? `<span class="recap-aud-chip"><i class="fa-solid ${aud[1]}" aria-hidden="true"></i>${esc(data.audience_chip || aud[0])}</span>` : '';
        const ownBox = mine ? `<section class="recap-own" aria-label="Your report">
                    <span class="recap-own-icon"><i class="fa-solid ${aud[1]}" aria-hidden="true"></i></span>
                    <div><p class="recap-own-who">Who sees it: <b>${esc(data.audience_chip || aud[0])}</b></p>
                    <p class="recap-own-line">${data.following_vod
                        ? `The recording is ${esc(data.following_vod_label || 'private')}, so this report is too. Open the recording up on openvibe.video to change it.`
                        : `${esc(aud[2])} Share changes who sees this report and its Rundown episode.`}</p></div>
                </section>` : '';
        // The streamer's Share is the Shared Share sheet with its audience choices (kind/id: the navbar opens it);
        // everyone else's is the plain share button, as before.
        const shareBtn = mine
            ? `<button type="button" class="btn btn-outline" data-ov-share-sheet data-kind="rundown-episode" data-id="${Number(s.id)}" data-url="${esc(shareUrl)}" data-title="${esc(w.headline || s.title)}"${w.summary ? ` data-text="${esc(w.summary)}"` : ''}><i class="fa-solid fa-arrow-up-from-bracket" aria-hidden="true"></i> Share</button>`
            : shareButtonHtml({ url: shareUrl, title: w.headline || s.title, text: shareText, image: (r.vod && r.vod.thumbnail_url) || '' });
        // Ask your agent (openvibe-shared kit.askAgent, plan 122): one chip beside Share. The navbar opens the reader's Vibe
        // in the Dock with these words in its box, unsent, and keeps the agent they picked; signed out, it asks them to
        // sign in. Only what the page shows goes in: the headline, whose stream, its address. No kit, no chip.
        const K = window.OpenVibeKit;
        const ask = K && typeof K.askAgent === 'function'
            ? K.askAgent({ text: `About the after-show report “${w.headline || s.title}” on ${u.display_name || u.username}'s stream (${shareUrl}): `, small: false })
            : '';
        root.innerHTML = `
            <article class="recap" style="--g:${g.color}">
                <header class="recap-head">
                    <div class="recap-grade" title="${esc(g.label)}"><span>${esc(w.grade || 'B')}</span><small>${esc(g.label)}</small></div>
                    <div class="recap-head-body">
                        <div class="recap-kicker"><i class="fa-solid fa-clipboard-list"></i> After-show report ${r.ai ? '<span class="recap-ai"><i class="fa-solid fa-sparkles"></i> written by OpenVibe AI</span>' : ''}${chip}</div>
                        <h1 class="recap-headline">${esc(w.headline || s.title)}</h1>
                        <div class="recap-by">${av(u, 34)}<a class="recap-by-name" ${go(path)}>${esc(u.display_name)}</a><span class="muted">streamed</span><b>${esc(s.title)}</b><span class="recap-by-meta">${esc(when(s.started_at))} · ${dur(s.duration_seconds)}${s.category ? ` · ${esc(s.category)}` : ''}</span></div>
                        ${(w.tags || []).length ? `<div class="recap-tags">${w.tags.map(t => `<span>#${esc(t)}</span>`).join('')}</div>` : ''}
                    </div>
                </header>
                ${w.summary ? `<p class="recap-summary">${esc(w.summary)}</p>` : ''}
                ${ownBox}
                <div class="recap-tiles">${tiles}</div>
                ${r.viewers.curve.length >= 2 ? `<div class="recap-card recap-curve-card"><h3><i class="fa-solid fa-chart-area"></i> The room, minute by minute <span class="recap-legend"><i class="l1"></i> viewers <i class="l2"></i> chat</span></h3>${curveSvg(r.viewers.curve, s.started_at)}</div>` : ''}
                <div class="recap-cols">${moment}${chatters}</div>
                ${clips}
                ${vod}
                <div class="recap-share">
                    ${shareBtn}
                    ${ask}
                    <a class="btn btn-outline" ${go(path)}><i class="fa-solid fa-user"></i> ${esc(u.display_name)}'s channel</a>
                    ${owner ? `<button type="button" class="btn btn-outline" id="recap-regen"><i class="fa-solid fa-rotate"></i> Rewrite report</button>` : ''}
                </div>
                ${more}
            </article>`;
        const regen = root.querySelector('#recap-regen');
        if (regen) regen.onclick = async () => { regen.disabled = true; regen.innerHTML = '<span class="ov-mark" data-state="busy" data-size="16" data-tone="ink" aria-hidden="true"></span> Rewriting…'; try { await api(`/recap/${id}/regenerate`, { method: 'POST' }); await loadRecapPage(id); } catch (e) { regen.disabled = false; regen.innerHTML = '<i class="fa-solid fa-rotate"></i> Rewrite report'; } };
        try { document.title = `${w.headline || s.title} — ${u.display_name}'s stream report | OpenVibe.Live`; } catch { /* */ }
    }

    // Only the latest read draws: two saves in the Share sheet start two reads, and the first one answering last
    // must not put the older audience back (review of a1b7ec59, C2).
    let loadSeq = 0;
    window.loadRecapPage = async function (id, opts = {}) {
        const root = document.getElementById('recap-root');
        if (!root) return;
        const seq = ++loadSeq;
        root.innerHTML = '<div class="loading-spinner"><span class="ov-mark" data-state="busy" data-size="32" aria-hidden="true"></span></div>';
        let data = null;
        // After a change the browser's copy is old by definition: read past it (and replace it).
        try { data = await api(`/recap/${encodeURIComponent(id)}`, opts.fresh ? { cache: 'reload' } : {}); } catch (e) {
            if (seq !== loadSeq) return;
            const live = e && /live/i.test(e.message || '');
            root.innerHTML = `<div class="empty-state"><i class="fa-solid ${live ? 'fa-tower-broadcast' : 'fa-clipboard-list'} fa-3x"></i><p>${live ? 'This stream is still live — the report lands a couple of minutes after it ends.' : 'No report for this stream.'}</p><p class="muted">${esc((e && e.message) || '')}</p><a class="btn btn-outline" ${go('/')}>Back home</a></div>`;
            return;
        }
        if (seq !== loadSeq) return;
        if (!data || !data.recap) { root.innerHTML = '<div class="empty-state"><p>No report for this stream.</p></div>'; return; }
        render(root, data, id);
    };

    // After the Share sheet changes who sees the episode, this report (which follows it) says the new setting.
    document.addEventListener('ov-share:change', (e) => {
        const d = e.detail || {};
        if (d.kind !== 'rundown-episode') return;
        const m = /^\/recap\/(\d+)$/.exec(location.pathname);
        if (m) window.loadRecapPage(m[1], { fresh: true });
    });
})();

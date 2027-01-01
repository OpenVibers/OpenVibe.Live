/* The public hero batch contract is shared by the API, first paint and hydration; so is the stat board (`now`, `board`). */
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

    /* The stat board's strip (`board`): "Right now" and the grid of totals under it, every cell, number and pill. The
       server's first paint (server/seo/pages.js) and the browser's board (app-home.js) both draw it here, so the two
       cannot drift apart again (they did: the server drew an older board, and every load redrew it in another shape).
       `live` is the browser's: each cell also carries its tooltip, and a cell with a chart is a button that opens it.
       The server leaves those out (they need the page's scripts) and draws the same cells in the same places. */
    /** One formatter for the server, the rolling number and the pills. Pills use less space and keep fractional hours;
     * the full number is a nonnegative integer, written the same in every browser. Both use the same million scale. */
    function fmt(n, compact = false) {
        n = Number(n) || 0;
        if (!compact) n = Math.max(0, Math.round(n));
        if (n >= 1000000) return (n / 1000000).toFixed(n >= 10000000 ? 0 : 1).replace(/\.0$/, '') + 'M';
        if (n >= (compact ? 1000 : 100000)) return (n / 1000).toFixed(compact && n < 10000 ? 1 : 0).replace(/\.0$/, '') + 'k';
        return compact ? String(n) : n.toLocaleString('en-US');
    }
    const count = (n) => fmt(n, true);
    /* The pair under a cell: on the left what happened (the 7 days' gain, "7 days", or the 24-hour average), on the
       right how it compares (an arrow and a percentage, "new", "quiet"). The tooltip spells out both numbers. */
    const half = (cls, html) => ({ cls, html });
    const pair = (tip, left, right) => `<span class="hero-stat-delta hero-stat-pair" title="${escHTML(tip)}">${[left, right].filter(Boolean).map((h) => `<span class="hsp ${h.cls}">${h.html}</span>`).join('')}</span>`;
    /** The comparison half: an arrow and a percentage against the seven days before; null when there is no week before. */
    function trend(w, pw) {
        w = Number(w); pw = Number(pw);
        if (!Number.isFinite(w) || !Number.isFinite(pw)) return null;
        if (pw === 0) return w > 0 ? half('is-new', 'new') : null;
        const pct = Math.round(((w - pw) / pw) * 100);
        return pct === 0 ? half('is-flat', '<i></i>0%') : half(pct > 0 ? 'is-up' : 'is-down', `<i></i>${Math.abs(pct)}%`);
    }
    /** A reading (streams live, people watching) against its 24-hour average. Nobody right now is "quiet", not -100%. */
    function baseline(now, avg, peak, window = '24h', shownNow = now) {
        const n = Number(now) || 0, a = Number(avg);
        const shown = Number.isFinite(Number(shownNow)) ? Number(shownNow) : n;
        const fmtAvg = (v) => (v < 10 ? String(Math.round(v * 10) / 10) : count(Math.round(v)));
        const words = `${count(shown)} right now${shown !== n ? ` (${count(n)} with all AI viewers)` : ''}`;
        if (!Number.isFinite(a) || a <= 0) {
            return pair(n > 0 ? `${words} — nothing recorded in the last ${window}` : `Nothing in the last ${window}`, half('is-flat', '24 h'), half(n > 0 ? 'is-up' : 'is-flat', n > 0 ? 'first' : 'quiet'));
        }
        const tip = [words, `${fmtAvg(a)} on average over the last ${window}`, ...(Number.isFinite(Number(peak)) ? [`peak ${count(Math.round(peak))}`] : [])].join(' · ');
        const left = half('is-flat', `avg ${fmtAvg(a)}`);
        if (n === 0) return pair(tip, left, half('is-flat', 'quiet'));
        const pct = Math.round(((n - a) / a) * 100);
        return pair(tip, left, half(pct > 0 ? 'is-up' : pct < 0 ? 'is-down' : 'is-flat', `<i></i>${Math.abs(pct)}%`));
    }
    /** A number that already is a seven-day window (people who chatted this week): only how it compares with the week before. */
    function week(w, pw) {
        if (w == null || pw == null || !Number.isFinite(Number(w)) || !Number.isFinite(Number(pw))) return '';
        const t = trend(w, pw);
        return t ? pair(`${count(w)} in the last 7 days, against ${count(pw)} the seven days before`, half('is-flat', '7 days'), t) : '';
    }
    /** A running total: what the last 7 days added, and how that compares with the 7 days before. */
    function recent(rec, u = '') {
        const w = rec?.w == null ? NaN : Number(rec.w), pw = rec?.pw == null ? NaN : Number(rec.pw);
        if (!Number.isFinite(w) || (w === 0 && !Number.isFinite(pw))) return '';
        const prev = Number.isFinite(pw) ? `, against ${count(pw)}${u} the seven days before` : '';
        const amount = w === 0 ? '0' : `${w > 0 ? '+' : '-'}${count(Math.abs(w))}${u}`;
        return pair(`${count(Math.abs(w))}${u} in the last 7 days${prev}`, half(w === 0 ? 'is-flat' : w > 0 ? 'is-up' : 'is-down', `<b>${amount}</b>`), trend(w, pw));
    }
    /** One cell. A Chat count nobody could read is "—" with no pill; a known one keeps its number in data-n, so the page
     *  can hold it as the last confirmed count during an outage. `r.html` is a cell drawn already (the viewers line). */
    function chip(r, live) {
        if (r.html) return r.html;
        const unknown = (r.key === 'chatMessages' || r.key === 'weeklyActive') && !Number.isFinite(r.num);
        const clickable = !!(live && r.metric);
        const ai = r.ai == null ? null : Number(r.ai) || 0;
        // The counted part rides beside the raw share, so the stats panel can say how many are counted; none from the server: all.
        const aiIncluded = ai == null ? null : r.aiIncluded == null || !Number.isFinite(Number(r.aiIncluded)) ? ai : Math.max(0, Number(r.aiIncluded));
        const aiSpan = ai == null ? '' : ` <span class="hero-stat-ai" data-ai="${ai}" data-ai-included="${aiIncluded}"${ai > 0 ? '' : ' hidden'}>· ${ai} AI</span>`;
        let attrs = r.key ? ` data-stat="${r.key}"` : '';
        if (live) {
            const tip = { label: r.label, title: r.title || '', desc: r.desc || '', recent: r.recent ? { d: r.recent.d, w: r.recent.w, m: r.recent.m, unit: r.unit || '' } : null, metric: r.metric || null };
            attrs += ` data-tip="${escHTML(JSON.stringify(tip))}"`;
            if (clickable) attrs += ` data-metric="${r.metric}" role="button" tabindex="0" aria-label="${escHTML(`${r.label}${ai > 0 ? ` · ${ai} AI` : ''} — show over time`)}"`;
        }
        const num = unknown ? '<span class="hero-stat-num" aria-label="Unavailable">—</span>' : `<span class="hero-stat-num" data-n="${Number(r.num) || 0}">${fmt(r.num)}</span>`;
        const sub = r.sub && !r.recent ? `<span class="hero-stat-sub">${r.sub}</span>` : '';
        return `<div class="hero-stat${r.cls ? ` ${r.cls}` : ''}${clickable ? ' hero-stat--clickable' : ''}"${attrs}><i class="fa-solid ${r.icon}" aria-hidden="true"></i><div class="hero-stat-meta">${num}<span class="hero-stat-label">${r.label}${aiSpan}${clickable ? ' <i class="fa-solid fa-chart-line hero-stat-chart-hint" aria-hidden="true"></i>' : ''}</span>${sub}</div>${unknown ? '' : r.deltaHTML || recent(r.recent, r.unit || '')}</div>`;
    }
    /** The viewers line of the last 24 hours (5-minute samples), '' with fewer than two or nobody in them. Live, it
     *  opens the Watching chart on its last day. */
    function spark(points, live) {
        const t = Array.isArray(points) ? points : [];
        if (t.length < 2 || !t.some((p) => (p.viewers || 0) > 0)) return '';
        const max = Math.max(...t.map((p) => p.viewers || 0), 1);
        const aiPeak = Math.max(0, ...t.map((p) => Number(p.ai_viewers) || 0));
        const aiNow = Math.max(0, Number(t[t.length - 1].ai_viewers) || 0);
        const W = 220, H = 34;
        const xy = t.map((p, i) => [(i / (t.length - 1) * W).toFixed(1), (H - 2 - ((p.viewers || 0) / max) * (H - 6)).toFixed(1)]);
        const tip = { label: 'Viewers, last 24 hours', title: `Viewers watching over the last 24 hours, sampled every 5 minutes · peak ${max}${aiPeak > 0 ? ` · includes up to ${aiPeak} AI viewers` : ''}`, metric: 'viewersNow' };
        const attrs = live ? ` hero-stat--clickable" data-metric="viewersNow" data-days="1" data-tip="${escHTML(JSON.stringify(tip))}" role="button" tabindex="0" aria-label="Viewers over the last 24 hours, peak ${max}${aiPeak > 0 ? `, includes up to ${aiPeak} AI viewers` : ''} — show over time"` : '"';
        return `<div class="hero-stat hero-stat--spark${attrs}><svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true"><path d="M0,${H} L${xy.map((p) => p.join(',')).join(' L')} L${W},${H} Z" class="hero-spark-area"/><polyline points="${xy.map((p) => p.join(',')).join(' ')}" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/></svg><span class="hero-stat-label">Viewers · 24h · peak ${max}${aiNow > 0 ? ` · ${aiNow} AI now` : ''}</span></div>`;
    }
    /** Every cell the strip can show, by name; the browser's full board takes the ones it shows the same way from here.
     *  `watchTitle(ai, aiIncluded)` words the Watching tooltip (the browser's, which its poller rewrites). */
    function cells(stats, watchTitle) {
        const s = stats || {}, R = s.recent || {}, CC = s.concurrency || {};
        const live = (n) => (n > 0 ? 'hero-stat--live' : '');
        return {
            liveNow: { key: 'liveNow', metric: 'liveNow', icon: s.liveNow > 0 ? 'fa-circle' : 'fa-circle-dot', cls: live(s.liveNow), num: s.liveNow, label: 'Live', title: 'Streams live right now', deltaHTML: baseline(s.liveNow, CC.liveAvg24h, CC.livePeak24h) },
            viewersNow: { key: 'viewersNow', metric: 'viewersNow', icon: 'fa-user-group', cls: live(s.viewersNow), num: s.viewersNow, label: 'Watching', ai: Number(s.aiViewersNow) || 0, aiIncluded: s.aiViewersIncludedNow, title: watchTitle ? watchTitle(s.aiViewersNow, s.aiViewersIncludedNow) : 'Viewers watching right now', deltaHTML: baseline(s.viewersAnalyticsNow ?? s.viewersNow, CC.viewersAvg24h, CC.viewersPeak24h, '24h', s.viewersNow) },
            weeklyActive: { key: 'weeklyActive', metric: 'active', icon: 'fa-fire', num: s.weeklyActive, label: 'Chatted', title: 'People who chatted in the last 7 days', deltaHTML: week(s.weeklyActive, s.prevWeeklyActive) },
            anons: { key: 'anons', metric: 'visitors', icon: 'fa-user-plus', num: s.anons, label: 'Visitors', title: 'Addresses that have visited Live (each is given an anon name)', recent: R.anons },
            users: { key: 'users', metric: 'users', icon: 'fa-user-group', num: s.users, label: 'Accounts', title: 'People with an account on OpenVibe.Live', recent: R.users },
            streamers: { key: 'streamers', metric: 'streamers', icon: 'fa-satellite-dish', num: s.streamers, label: 'Streamers', title: 'People who have gone live here ("+" is new streamers)', recent: R.streamers },
            follows: { icon: 'fa-heart', num: s.follows, label: 'Follows', metric: 'follows', title: 'Channel follows', recent: R.follows },
            chatMessages: { key: 'chatMessages', metric: 'messages', icon: 'fa-comments', num: s.chatMessages, label: 'Messages', title: 'Chat messages sent, all time', recent: R.messages },
            hoursWatched: { key: 'hoursWatched', metric: 'hoursWatched', icon: 'fa-couch', num: s.hoursWatched, label: 'Watch hrs', title: 'Hours people have spent watching streams here', recent: R.hoursWatched, unit: 'h' },
            liveSessions: { key: 'liveSessions', metric: 'sessions', icon: 'fa-tower-broadcast', num: s.liveSessions, label: 'Streams', title: 'Streams started here, all time', recent: R.sessions },
            vods: { icon: 'fa-film', num: s.vods, label: 'VODs', metric: 'vods', title: 'Recorded videos', recent: R.vods },
            clips: { icon: 'fa-scissors', num: s.clips, label: 'Clips', metric: 'clips', title: 'Clips created', recent: R.clips },
            aiMoments: { icon: 'fa-brain', num: s.aiMemories, label: 'AI moments', metric: 'aiMoments', title: 'Moments the AI remembers across every stream', recent: R.aiMoments },
            hoursArchived: { icon: 'fa-clock', num: s.streamHours, label: 'Hours archived', metric: 'hours', title: 'Hours of video kept in the archive', recent: R.hours, unit: 'h' },
            vibesTipped: { icon: 'fa-hand-holding-dollar', num: s.vibesTipped, label: 'Vibes tipped', metric: 'vibes', title: 'Vibes tipped to streamers (100 Vibes = $1), on Live, PowerChat and OpenVibe.Tips', recent: R.vibes },
            coinsEarned: { recent: R.coinsEarned, icon: 'fa-circle-dollar-to-slot', num: s.coinsEarned, label: 'Coins earned', title: 'OpenCoins earned across the whole network — the site-wide currency you get for watching, chatting and using the tools', desc: `OpenCoins earned across the whole network: the site-wide currency you get for watching, chatting and using the tools.${s.coinsCirculating != null ? ` ${count(s.coinsCirculating)} are in wallets right now.` : ''}` },
            pointsEarned: { icon: 'fa-coins', num: s.pointsEarned, label: 'Points earned', metric: 'points', title: 'Channel points earned by viewers (watching, chatting, following) — per channel, unlike OpenCoins', recent: R.points },
        };
    }
    /** The strip: "Right now" (live, watching, chatted this week, the viewers line; with nobody live what there is
     *  instead, `now`) beside the grid of twelve totals. The twelfth is the economy: tips once there are any while
     *  Billing takes money (no answer counts as closed), else the coins the wallet reported, else channel points; never
     *  a zero for a number nobody answered. */
    function strip(stats, opts = {}) {
        const s = stats || {}, c = cells(s, opts.watchTitle), live = !!opts.live;
        const economy = (s.paymentsOpen === true && Number(s.vibesTipped) > 0 && c.vibesTipped)
            || (s.coinsEarned != null && c.coinsEarned) || (s.pointsEarned != null && c.pointsEarned) || null;
        const grid = [c.anons, c.users, c.streamers, c.follows, c.chatMessages, c.hoursWatched, c.liveSessions, c.vods, c.clips, c.aiMoments, c.hoursArchived, economy].filter(Boolean);
        const row = [c.liveNow, c.viewersNow, c.weeklyActive].map((r) => chip(r, live)).join('');
        return `<div class="hero-stat-strip hsd">${section(row, spark(s.viewerTrend, live), s.quiet || null)}<section class="hsd-grid" aria-label="People and all time">${grid.map((r) => chip(r, live)).join('')}</section></div>`;
    }

    const board = { strip, cells, chip, spark, fmt, count, half, pair, trend, baseline, week, recent };

    const api = { parse, activity, cleanActivities, compactActivity, clock, overdueHideMs, now, board };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.OVHomeHeroCopy = api;
})(typeof window !== 'undefined' ? window : globalThis);

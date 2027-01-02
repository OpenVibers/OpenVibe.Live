/* ═══════════════════════════════════════════════════════════════
   AI Chat Viewers v3 — control panel (dashboard card + Broadcast per-slot section)
   API: /api/ai-viewers   ·   Card: #dash-aibot-card
   Renders every knob from the server's settings schema, shows what the bots can
   currently see/hear, a live activity feed with the director's reasons, roster
   management, and the key/budget/model routing controls.
   ═══════════════════════════════════════════════════════════════ */
(function () {
    'use strict';

    let _rosterLoaded = false;
    let _cfg = null;            // last /config payload
    let _logAfter = 0;
    let _logTimer = null;
    let _statusTimer = null;
    const _dirty = {};          // pending settings edits (key → value)
    const _edits = {};          // key → how many times the streamer changed or typed into it (a save compares)
    let _saveTimer = null;
    let _budgetShown = null;    // the daily budget the server last confirmed, as the field shows it; null until a config read or save answered
    let _budgetTypedEl = null;  // the budget field the streamer typed into since the server last confirmed it: a draft
    let _budgetFor = null;      // whose budget the field holds (the signed-in id when it was shown or typed)
    let _budgetEpoch = 0;       // bumped by each save's answer and account change: a config read sent before it paints no budget
    let _askSeq = 0;            // numbers each config request the saves (and their rereads) send, in the order they leave
    let _cfgAt = 0;             // the number of the request whose answer _cfg last took: an older answer is not newer
    let _localSaving = 0;       // "Nothing leaves this computer" saves on their way: no other answer moves that switch meanwhile
    let _localAt = 0;           // the last request number out when a local-only save was answered: those may have been read before it
    // Each answer (a save's or a reread's) is all of it: settings, config and local_ai together, as the server holds
    // them. It is kept only when no request sent after it has answered already; every save and reread takes part, or
    // an older reread would put back what a newer save changed (12-31 review: the local-only switch came back on).
    // A local-only save's answer is the server's word on that switch after the write. Any request already out when
    // it came may have been read before the write landed, whatever its number (a failed save's recovery read sent
    // after it): the rest of such an answer is taken, its local-only switch is not (12-31 review).
    function takeAnswer(at, patch) {
        if (at < _cfgAt) return false;
        _cfgAt = at;
        const next = { ..._cfg, ...patch };
        if (at <= _localAt && _cfg) {
            next.local_ai = _cfg.local_ai;
            if (next.settings && _cfg.settings) next.settings = { ...next.settings, local_only: _cfg.settings.local_only };
        }
        _cfg = next;
        return true;
    }
    // Config writes still on their way. A failed save's recovery read waits until none is out: a read sent while an
    // older write is out may be read before that write lands, and would put a control back to what the server no
    // longer holds (12-31 review: an older Enable landed after a refused Off's reread had shown both switches off).
    let _writesOut = 0;
    let _writesSent = 0;        // every config write sent so far: one sent while another was out may land after it
    const _writesIdle = [];
    async function putConfig(body) {
        _writesOut++; _writesSent++;
        try { return await api('/ai-viewers/config', { method: 'PUT', body }); }
        finally { if (!--_writesOut) _writesIdle.splice(0).forEach((r) => r()); }
    }
    const writesDone = () => (_writesOut ? new Promise((r) => _writesIdle.push(r)) : Promise.resolve());
    function takeLocal(data) {
        _localAt = _askSeq;
        if (!data) return;
        if (data.local_ai) _cfg = { ..._cfg, local_ai: data.local_ai };
        if (data.settings && _cfg && _cfg.settings) _cfg.settings = { ..._cfg.settings, local_only: data.settings.local_only };
    }

    const GROUPS = [
        { id: 'activity', title: 'Activity', icon: 'fa-gauge-high', keys: ['activity', 'lines_per_min', 'director_interval_sec', 'idle_interval_sec', 'lines_per_tick', 'min_gap_sec'] },
        { id: 'social', title: 'Social', icon: 'fa-comments', keys: ['bot_to_bot_ratio', 'reply_probability', 'mention_fast_path_sec', 'reply_to_relay_chat', 'greet_first_timers', 'react_to_sounds', 'react_to_scene_changes', 'max_open_threads', 'max_thread_turns', 'thread_idle_close_sec'] },
        { id: 'senses', title: 'Senses', icon: 'fa-eye', keys: ['hear_enabled', 'hear_window_sec', 'vision_policy', 'vision_max_age_sec', 'vision_periodic_sec'] },
        { id: 'style', title: 'Style', icon: 'fa-palette', keys: ['channel_personality', 'tone', 'language', 'emote_usage', 'max_words', 'topics', 'blocklist', 'channel_memory'] },
        { id: 'behaviour', title: 'Behaviour', icon: 'fa-sliders', keys: ['quiet_from', 'quiet_to', 'quiet_tz', 'quiet_allow_replies', 'tts_enabled', 'powerchat_forward', 'memory_fold_min', 'remember_viewers', 'count_ai_viewers'] },
    ];
    const LABELS = {
        activity: 'Activity preset', lines_per_min: 'Lines per minute', director_interval_sec: 'Director pass (active) — seconds', idle_interval_sec: 'Director pass (idle) — seconds', lines_per_tick: 'Lines per pass', min_gap_sec: 'Min gap between lines (s)',
        bot_to_bot_ratio: 'Bots talking to each other', reply_probability: 'Reply to viewers', mention_fast_path_sec: 'Streamer reply within (s)', reply_to_relay_chat: 'Reply to relayed chat (Twitch/Kick/YT)', greet_first_timers: 'Greet first-time chatters', react_to_sounds: 'React to sounds', react_to_scene_changes: 'React to scene changes', max_open_threads: 'Open conversations', max_thread_turns: 'Max turns per conversation', thread_idle_close_sec: 'Close idle conversation after (s)',
        hear_enabled: 'Hear the stream (live transcript)', hear_window_sec: 'Hearing window (s)', vision_policy: 'Look at the screen', vision_max_age_sec: 'Screen view is stale after (s)', vision_periodic_sec: 'Periodic look every (s)',
        channel_personality: 'Channel personality', tone: 'Tone', language: 'Language', emote_usage: 'Emotes', max_words: 'Max words per line', topics: 'Favourite topics', blocklist: 'Never mention', channel_memory: 'Running bits (auto-maintained)',
        quiet_from: 'Quiet hours from', quiet_to: 'Quiet hours to', quiet_tz: 'Time zone', quiet_allow_replies: 'Still answer the streamer in quiet hours', tts_enabled: 'TTS for bot lines', powerchat_forward: 'Show on PowerChat overlay', memory_fold_min: 'Consolidate memories every (min)', remember_viewers: 'Use what the site knows about regulars', count_ai_viewers: 'Count AI viewers in my viewer number',
    };
    const ENUM_LABELS = {
        activity: { quiet: 'Quiet (~1/min)', normal: 'Normal (~3/min)', lively: 'Lively (~5/min)', chaos: 'Chaos (~8/min)', custom: 'Custom (use sliders)' },
        vision_policy: { off: 'Never', thumbnail: 'Cached thumbnail only', when_addressed: 'Fresh frame when you address chat', periodic: 'Periodically while active' },
        emote_usage: { none: 'None', some: 'Some', lots: 'Lots' },
    };

    // ── helpers ────────────────────────────────────────────────
    const $ = (id) => document.getElementById(id);
    const whoAmI = () => (typeof currentUser !== 'undefined' && currentUser && currentUser.id) || null;
    // The streamer's own typing marks the budget a draft, also before the first config read answered (the field is
    // enabled from the start): a draft is sent by Save and kept by a late read (12-27 review).
    document.addEventListener('input', (e) => {
        const t = e && e.target;
        if (t && t.id === 'aiv-budget') { _budgetTypedEl = t; _budgetFor = whoAmI(); }
        // A setting typed into (or dragged) since its save went out is a newer draft, also before its onchange fired:
        // a failed save never puts it back (12-31 review).
        if (t && t.dataset && t.dataset.skey) _edits[t.dataset.skey] = (_edits[t.dataset.skey] || 0) + 1;
    }, true);
    // Another account: the budget typed or shown for the last one is not this one's, and is never sent for it.
    window.addEventListener('openvibe-auth-changed', (e) => {
        const id = (e && e.detail && e.detail.user && e.detail.user.id) || null;
        if (id === _budgetFor) return;
        _budgetTypedEl = null; _budgetShown = null; _budgetFor = id; _budgetEpoch++;
        const el = $('aiv-budget'); if (el) el.value = '';
    });
    function ago(ms) { if (ms == null) return '—'; const s = Math.round(ms / 1000); return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`; }
    function money(n) { return '$' + (Number(n || 0)).toFixed(4); }
    function tsAgo(iso) { if (!iso) return ''; const t = new Date(String(iso).replace(' ', 'T') + (String(iso).endsWith('Z') ? '' : 'Z')).getTime(); return ago(Date.now() - t); }

    window.switchAivTab = function switchAivTab(tab, btn) {
        document.querySelectorAll('#aiv-subtabs .ch-tab').forEach(b => b.classList.toggle('active', b === btn || b.dataset.avtab === tab));
        document.querySelectorAll('#dash-aibot-card .aiv-panel').forEach(p => p.classList.remove('active'));
        const panel = $('aiv-panel-' + tab);
        if (panel) panel.classList.add('active');
        if (tab === 'roster' && !_rosterLoaded) { _rosterLoaded = true; loadAivRoster(); }
        if (tab === 'activity') startActivity(); else stopActivity();
    };

    function _aivToggleKeyMode() {
        const mode = $('aiv-keymode')?.value || 'shared';
        const byo = $('aiv-byo-fields'); const budgetWrap = $('aiv-budget-wrap'); const node = $('aiv-node-fields');
        if (byo) byo.style.display = mode === 'byo' ? '' : 'none';
        if (node) node.style.display = mode === 'computer' ? '' : 'none';
        if (budgetWrap) budgetWrap.style.display = mode === 'shared' ? '' : 'none';
        // Any of their computers: no id to type.
        const machine = $('aiv-node-machine'); if (machine) machine.disabled = !!$('aiv-node-any')?.checked;
        // What still leaves and the switch: under the computer choice, and wherever the switch is on.
        const local = $('aiv-local'); if (local) local.hidden = !(mode === 'computer' || (_cfg && _cfg.local_ai && _cfg.local_ai.on));
    }
    window._aivToggleKeyMode = _aivToggleKeyMode;

    // The words are the server's (viewers/local-only.js builds them from the routing the jobs use).
    // `own`: the local-only save itself paints; any other answer leaves that switch alone while such a save is out.
    function renderLocal(own) {
        const la = _cfg && _cfg.local_ai; if (!la) return;
        const sends = $('aiv-local-sends'); if (sends) sends.textContent = la.sentence || '';
        const box = $('aiv-local-only'); if (box && (own || !_localSaving)) { box.checked = !!la.on; box.indeterminate = false; }
        const rests = $('aiv-local-rests'); if (rests) { rests.textContent = la.resting_sentence || ''; rests.hidden = !la.resting_sentence; }
        _aivToggleKeyMode();
    }
    window.aivSetLocalOnly = async function aivSetLocalOnly(box) {
        const on = !!box.checked;
        box.disabled = true;
        _localSaving++;
        try {
            const at = ++_askSeq;
            const data = await putConfig({ settings: { local_only: on } });
            // Taken unless an answer sent after it is already shown. That one left later but may have been answered
            // before this save landed (an Enable that showed the switch still on): read again now that this write is
            // done, so the switch shows what the server holds after it (12-31 review). Its switch is the server's
            // latest word either way, and no answer to a request out now puts back an older one.
            const took = takeAnswer(at, data);
            takeLocal(data);
            if (took) renderStatus(data.status, data.budget);
            else {
                const again = ++_askSeq;
                try { const d = await api('/ai-viewers/config'); if (takeAnswer(again, d)) renderStatus(d.status, d.budget); }
                catch { /* this save's own answer stands */ }
            }
            renderLocal(true);
            toast(on ? 'Nothing leaves this computer: jobs it cannot do are skipped' : 'AI viewer jobs may use the site again', 'success');
        } catch (e) {
            // The answer got lost, the save may not have: say what the server holds now, and when that cannot be read
            // either, say so. A privacy switch never shows a guess.
            toast(e.message || 'Save failed', 'error');
            const at = ++_askSeq;
            try { takeAnswer(at, await api('/ai-viewers/config')); renderLocal(true); }
            catch { box.indeterminate = true; const s = $('aiv-local-sends'); if (s) s.textContent = 'Not known right now whether this is on. Reload the page to see it.'; }
        }
        finally { _localSaving--; box.disabled = false; }
    };

    // ── status / meter ─────────────────────────────────────────
    function renderStatus(st, b) {
        const pill = $('aiv-status-pill');
        if (pill) {
            let cls = 'off', txt = 'Off';
            if (st && st.kill_switch) { cls = 'off'; txt = 'Disabled by admin'; }
            else if (st && st.running) { cls = st.paused ? 'warn' : (st.mode === 'normal' ? 'ok' : 'warn'); txt = st.paused ? 'Paused' : `Running · ${st.bots} viewers · ${st.mode.replace('_', ' ')}`; }
            else if (_cfg && _cfg.config && _cfg.config.enabled) { cls = 'warn'; txt = st && st.budget_active === false ? `Idle · ${String(st.budget_reason || st.mode || '').replace(/_/g, ' ')}` : 'Enabled · waiting for a live stream'; }
            pill.className = `aiv-status ${cls}`; pill.textContent = txt;
        }
        const senses = $('aiv-senses');
        if (senses) {
            if (!st || !st.running) senses.innerHTML = `<span class="muted">${st && st.timeline_enabled === false ? 'Live transcript is off site-wide (admin: ai_timeline_enabled) — the bots will only see chat and the screen.' : 'Go live to see what the bots can hear and see.'}</span>`;
            else senses.innerHTML = `
                <span title="Live transcript"><i class="fa-solid fa-ear-listen"></i> heard ${st.senses.heard_lines ? `${st.senses.heard_lines} lines, latest ${ago(st.senses.heard_age_ms)}` : (st.timeline_enabled ? 'nothing recent' : 'off')}</span>
                <span title="Latest screen analysis"><i class="fa-solid fa-eye"></i> seen ${st.senses.seen_age_ms != null ? ago(st.senses.seen_age_ms) : 'never'}${st.senses.seen_text ? ` — ${esc(st.senses.seen_text.slice(0, 90))}` : ''}</span>
                <span title="Cached prompt prefix"><i class="fa-solid fa-bolt"></i> context ${st.senses.stable_prefix_chars ? `${Math.round(st.senses.stable_prefix_chars / 4)} tokens cached` : 'building'}</span>
                <span><i class="fa-solid fa-clock"></i> next pass ${st.next_tick_in_ms != null ? `in ${Math.round(st.next_tick_in_ms / 1000)}s` : '—'} · ${st.lines_last_minute}/min · bot-to-bot ${Math.round((st.bot_share || 0) * 100)}%</span>`;
        }
        if (b) _setUsageMeter(b, st);
    }
    function _setUsageMeter(b, st) {
        const el = $('aiv-usage-meter'); if (!el) return;
        const mode = st && st.mode ? st.mode : (b.active ? 'normal' : 'silent');
        const ladder = { normal: 'normal', economy: 'economy (fewer lines)', replies_only: 'replies only', streamer_only: 'streamer replies only', silent: 'silent' }[mode] || mode;
        if (b.use_shared_key) {
            const cap = b.cap_usd || 0, spent = b.spent_today_usd || 0;
            const pct = cap > 0 ? Math.min(100, Math.round((spent / cap) * 100)) : 0;
            el.innerHTML = `<div class="aiv-meter-head"><span><i class="fa-solid fa-gauge"></i> Today: <b>${money(spent)}</b>${cap > 0 ? ` / $${cap.toFixed(2)}` : ' / no budget ($0): set one to turn them on'} · mode: <b>${ladder}</b></span><span class="aiv-status ${b.active ? 'ok' : 'off'}">${b.active ? 'Active' : (String(b.reason || 'inactive').replace(/_/g, ' '))}</span></div>
                ${cap > 0 ? `<div class="aiv-meter-bar"><div class="aiv-meter-fill ${pct >= 100 ? 'over' : pct >= 80 ? 'warn' : ''}" style="width:${pct}%"></div></div>` : ''}
                <p class="muted" style="font-size:0.75rem;margin-top:6px">As spend approaches the cap the viewers slow down (60%), then only reply (80%), then only answer you (95%), then go quiet.</p>`;
        } else {
            el.innerHTML = `<div class="aiv-meter-head"><span><i class="fa-solid fa-key"></i> Your own key (no cap). Today: <b>${money(b.spent_today_usd)}</b></span><span class="aiv-status ${b.active ? 'ok' : 'off'}">${b.active ? 'Active' : 'Needs a key'}</span></div>`;
        }
    }

    // ── settings form (schema-driven) ─────────────────────────
    function fieldHtml(sp, val) {
        const key = sp.key, label = LABELS[key] || key, help = sp.help || '';
        const id = `aivs-${key}`;
        if (sp.type === 'bool') return `<label class="staff-inline-toggle aiv-field" title="${esc(help)}"><input type="checkbox" id="${id}" data-skey="${key}" ${val ? 'checked' : ''} onchange="aivSet('${key}', this.checked)"> <span>${esc(label)}</span></label>`;
        if (sp.type === 'enum') {
            const opts = (sp.values || []).filter(v => v !== '' || key === 'engine').map(v => `<option value="${esc(v)}" ${String(val) === String(v) ? 'selected' : ''}>${esc((ENUM_LABELS[key] || {})[v] || v || '(default)')}</option>`).join('');
            return `<label class="aiv-field" title="${esc(help)}"><span>${esc(label)}</span><select id="${id}" data-skey="${key}" class="form-input" onchange="aivSet('${key}', this.value)">${opts}</select></label>`;
        }
        if (sp.type === 'int' || sp.type === 'num') {
            const step = sp.type === 'num' ? (sp.max <= 1 ? 0.05 : 0.5) : 1;
            const pct = key === 'bot_to_bot_ratio' || key === 'reply_probability';
            return `<label class="aiv-field aiv-slider" title="${esc(help)}"><span>${esc(label)} <b id="${id}-val">${pct ? Math.round(val * 100) + '%' : val}</b></span>
                <input type="range" id="${id}" data-skey="${key}" min="${sp.min}" max="${sp.max}" step="${step}" value="${val}" oninput="document.getElementById('${id}-val').textContent=${pct ? "Math.round(this.value*100)+'%'" : 'this.value'}" onchange="aivSet('${key}', ${sp.type === 'num' ? 'parseFloat(this.value)' : 'parseInt(this.value,10)'})"></label>`;
        }
        if (key === 'channel_personality' || key === 'channel_memory' || key === 'topics' || key === 'blocklist') return `<label class="aiv-field" title="${esc(help)}"><span>${esc(label)}</span><textarea id="${id}" data-skey="${key}" class="form-input" rows="${key === 'channel_personality' ? 3 : 2}" onchange="aivSet('${key}', this.value)">${esc(val || '')}</textarea><span class="ai-bot-hint">${esc(help)}</span></label>`;
        return `<label class="aiv-field" title="${esc(help)}"><span>${esc(label)}</span><input type="text" id="${id}" data-skey="${key}" class="form-input" value="${esc(val == null ? '' : val)}" placeholder="${key.startsWith('quiet_') && key !== 'quiet_tz' ? 'HH:MM' : ''}" onchange="aivSet('${key}', this.value)"></label>`;
    }
    function renderSettings() {
        const root = $('aiv-settings-root'); if (!root || !_cfg) return;
        const s = _cfg.settings || {}; const byKey = {}; (_cfg.schema || []).forEach(sp => { byKey[sp.key] = sp; });
        root.innerHTML = `
            <div class="aiv-topline">
                <label class="staff-inline-toggle"><input type="checkbox" id="aiv-enabled" data-aiv-enabled ${_cfg.config && _cfg.config.enabled ? 'checked' : ''} onchange="aivSetEnabled(this.checked)"> <b>Enable AI chat viewers</b></label>
                <label class="aiv-field aiv-inline"><span>Viewers</span><input type="range" id="aivs-roster_size" data-skey="roster_size" min="0" max="${byKey.roster_size ? byKey.roster_size.max : 12}" step="1" value="${s.roster_size ?? 3}" oninput="document.getElementById('aivs-roster_size-val').textContent=this.value" onchange="aivSet('roster_size', parseInt(this.value,10))"><b id="aivs-roster_size-val">${s.roster_size ?? 3}</b></label>
                <span id="aiv-status-pill" class="aiv-status off">…</span>
            </div>
            <div class="aiv-senses" id="aiv-senses"></div>
            ${GROUPS.map((g, i) => `<details class="aiv-group" ${i === 0 ? 'open' : ''}><summary><i class="fa-solid ${g.icon}"></i> ${g.title}</summary><div class="aiv-group-body">${g.keys.filter(k => byKey[k]).map(k => fieldHtml(byKey[k], s[k])).join('')}</div></details>`).join('')}
            <div class="ai-bot-actions">
                <button class="btn btn-outline btn-small" onclick="previewAiViewers(this)"><i class="fa-solid fa-sparkles"></i> Preview what they'd say now</button>
                <span class="muted" id="aiv-save-state" style="font-size:0.8rem"></span>
            </div>
            <div id="aiv-preview" class="ai-bot-preview" style="display:none;"></div>`;
        renderStatus(_cfg.status, _cfg.budget);
    }

    // Debounced write-through save of individual settings.
    let _saveSeq = 0;           // numbers each settings save
    let _enabledSeq = 0;        // numbers each "Enable AI chat viewers" save
    window.aivSet = function aivSet(key, value) {
        _dirty[key] = value;
        _edits[key] = (_edits[key] || 0) + 1;
        const st = $('aiv-save-state'); if (st) st.textContent = 'Saving…';
        clearTimeout(_saveTimer);
        _saveTimer = setTimeout(flushSettings, 600);
    };
    // What the server holds now, or null when that cannot be read: a failed save's answer may be lost while the save
    // itself landed (or half of it did), so a field goes back to what the server says, not to a guess.
    async function readSaved() {
        try { const d = await api('/ai-viewers/config'); return d && d.settings && d.config ? d : null; } catch { return null; }
    }
    // Every control that shows this setting (the dashboard's and the Broadcast slot section's) shows `val`; a switch
    // whose state is not known (`unsure`) says so instead of looking settled.
    function showSetting(key, val, unsure) {
        if (val === undefined) return;
        document.querySelectorAll(`[data-skey="${key}"]`).forEach((el) => {
            if (el.type === 'checkbox') {
                el.checked = el.dataset.slot !== undefined ? !(val && val[el.dataset.slot] === false) : !!val;
                el.indeterminate = !!unsure;
            } else if (el.type === 'radio') el.checked = String(el.value) === String(val);
            else {
                el.value = val == null ? '' : val;
                const out = $(el.dataset.sval || `${el.id}-val`);
                if (out && el.type === 'range') out.textContent = key === 'bot_to_bot_ratio' || key === 'reply_probability' ? `${Math.round(val * 100)}%` : val;
            }
        });
    }
    async function flushSettings() {
        const settings = { ..._dirty }; for (const k of Object.keys(_dirty)) delete _dirty[k];
        if (!Object.keys(settings).length) return;
        const mine = ++_saveSeq, savedFor = whoAmI();
        const sentAt = {}; for (const k of Object.keys(settings)) sentAt[k] = _edits[k];
        try {
            const at = ++_askSeq;
            const data = await putConfig({ settings });
            if (whoAmI() !== savedFor) return;   // another account now: this answer is not its settings
            const took = takeAnswer(at, data);  // false: an answer sent after this one is already taken and shown
            // "Saved ✓" is the latest save's word, with nothing waiting: an older success that lands late does not
            // replace a newer save's "Not known…" or "Saving…" (12-31 review).
            const st = $('aiv-save-state');
            if (st && mine === _saveSeq && !Object.keys(_dirty).length) { st.textContent = 'Saved ✓'; setTimeout(() => { if (st.textContent === 'Saved ✓') st.textContent = ''; }, 2500); }
            if (!took) return;
            // The words follow the senses, the voice and PowerChat: a setting saved here changes what still leaves.
            renderStatus(data.status, data.budget); renderLocal();
            if (settings.activity && settings.activity !== 'custom' && data.settings) { const el = $('aivs-lines_per_min'); if (el) { el.value = data.settings.lines_per_min; const v = $('aivs-lines_per_min-val'); if (v) v.textContent = data.settings.lines_per_min; } }
        } catch (e) {
            toast(e.message || 'Save failed', 'error');
            // Not saved: each switch goes back, unless it was changed or typed into since this save went out (that
            // is newer: waiting, on its way, or a draft not sent yet), or another account is signed in now (the
            // fields are not this save's any more). A read older than an answer already taken does not replace it:
            // the field goes back to that newer answer. Read once the writes still out have answered.
            await writesDone();
            const at = ++_askSeq;
            const saved = await readSaved();
            if (whoAmI() !== savedFor) return;
            const fresh = !!saved && takeAnswer(at, { settings: saved.settings, config: saved.config, local_ai: saved.local_ai || (_cfg && _cfg.local_ai) });
            const known = (_cfg && _cfg.settings) || {};
            for (const k of Object.keys(settings)) if (_edits[k] === sentAt[k]) showSetting(k, known[k], !saved);
            if (fresh) renderLocal();
            const st = $('aiv-save-state');
            if (st && !Object.keys(_dirty).length && mine === _saveSeq) st.textContent = saved ? '' : 'Not known right now whether that saved. Reload the page to see it.';
        }
    }
    window.aivSetEnabled = async function aivSetEnabled(on) {
        const mine = ++_enabledSeq, savedFor = whoAmI();
        try {
            const at = ++_askSeq;
            const outBefore = _writesOut, sentBefore = _writesSent;
            const data = await putConfig({ enabled: on ? 1 : 0 });
            // A later click, or another account, owns both switches now: an older answer neither paints nor says
            // "enabled" (12-31 review: it turned both back on after the server had them off).
            if (mine !== _enabledSeq || whoAmI() !== savedFor) return;
            // Another write was out beside this one (an older click among them): it may land after this one, whatever
            // order the answers come in.
            const overlapped = outBefore > 0 || _writesOut > 0 || _writesSent !== sentBefore + 1;
            if (takeAnswer(at, data)) renderStatus(data.status, data.budget);
            document.querySelectorAll('input[data-aiv-enabled]').forEach((el) => { el.checked = !!on; el.indeterminate = false; }); toast(on ? 'AI viewers enabled — they join your next live stream (or now, if you are live).' : 'AI viewers disabled', 'success');
            if (!overlapped) return;
            // So once every write has answered, both switches show what the server holds then, not this click's
            // guess; the older answers paint nothing themselves (12-31 review: an older On landed after a
            // successful Off and the switches stayed off).
            await writesDone();
            const again = ++_askSeq;
            const saved = await readSaved();
            if (mine !== _enabledSeq || whoAmI() !== savedFor) return;
            if (saved && takeAnswer(again, { settings: saved.settings, config: saved.config, local_ai: saved.local_ai || (_cfg && _cfg.local_ai) })) { renderStatus(saved.status, saved.budget); renderLocal(); }
            const now = saved ? !!(_cfg && _cfg.config && _cfg.config.enabled) : !!on;
            document.querySelectorAll('#aiv-enabled, input[data-aiv-enabled]').forEach((el) => { el.checked = now; el.indeterminate = !saved; });
            if (saved && now !== !!on) toast(now ? 'An earlier click landed last: AI viewers are on' : 'An earlier click landed last: AI viewers are off', 'info');
        } catch (e) {
            toast(e.message || 'Failed', 'error');
            // Both "Enable" switches (the dashboard's and the Broadcast slot section's) go back to what the server holds,
            // read once the writes still out (an older click among them) have answered.
            await writesDone();
            const at = ++_askSeq;
            const saved = await readSaved();
            if (mine !== _enabledSeq || whoAmI() !== savedFor) return;
            // All of the reread is kept, the settings too: it is newer than any answer still on its way, which is
            // therefore not taken (12-31 review: a confirmed 5 was lost and a later unknown failure showed 3).
            if (saved && takeAnswer(at, { settings: saved.settings, config: saved.config, local_ai: saved.local_ai || (_cfg && _cfg.local_ai) })) renderLocal();
            const was = !!(_cfg && _cfg.config && _cfg.config.enabled);
            document.querySelectorAll('#aiv-enabled, input[data-aiv-enabled]').forEach((el) => { el.checked = was; el.indeterminate = !saved; });
        }
    };

    // ── activity feed ──────────────────────────────────────────
    function logRow(r) {
        const icon = { line: 'fa-comment', tick: 'fa-clapperboard', skip: 'fa-forward', mention: 'fa-bullhorn', fold: 'fa-brain', vision: 'fa-eye', degrade: 'fa-gauge', pause: 'fa-pause', error: 'fa-triangle-exclamation', info: 'fa-circle-info' }[r.event] || 'fa-circle';
        const cost = r.cost_usd != null ? `<span class="muted" title="${r.tokens_in || 0} in (${r.tokens_cached || 0} cached) / ${r.tokens_out || 0} out · ${esc(r.model || '')}">${money(r.cost_usd)}${r.tokens_in ? ` · ${Math.round(((r.tokens_cached || 0) / r.tokens_in) * 100)}% cached` : ''}</span>` : '';
        const who = r.bot_username ? `<b>${esc(r.bot_username)}</b>${r.target ? ` <span class="muted">to ${esc(r.target)}</span>` : ''}` : `<span class="muted">${esc(r.event)}</span>`;
        return `<div class="aiv-log-row aiv-log-${esc(r.event)}"><i class="fa-solid ${icon}"></i><div><div>${who} ${r.text ? `— ${esc(r.text)}` : ''}</div>${r.reason ? `<div class="muted aiv-log-reason">${esc(r.reason)}</div>` : ''}</div><div class="aiv-log-meta">${cost}<span class="muted">${tsAgo(r.created_at)}</span></div></div>`;
    }
    async function pollLog() {
        const box = $('aiv-log'); if (!box) return;
        try {
            const data = await api(`/ai-viewers/log?after=${_logAfter}&limit=60`);
            const rows = data.rows || [];
            if (rows.length) {
                if (_logAfter === 0) box.innerHTML = '';
                for (const r of rows) { box.insertAdjacentHTML('afterbegin', logRow(r)); _logAfter = Math.max(_logAfter, r.id); }
                while (box.children.length > 120) box.lastChild.remove();
            } else if (_logAfter === 0 && !box.children.length) box.innerHTML = '<p class="muted">Nothing yet — the feed fills in while you are live.</p>';
        } catch { /* */ }
    }
    async function pollStatus() {
        try { const d = await api('/ai-viewers/status'); renderStatus(d.status, d.budget); const s = $('aiv-hour-stats'); if (s && d.last_hour) s.textContent = `Last hour: ${d.last_hour.lines || 0} lines · ${d.last_hour.ticks || 0} passes · ${d.last_hour.skips || 0} skipped · ${money(d.last_hour.cost_usd)}${d.last_hour.tokens_in ? ` · ${Math.round(((d.last_hour.tokens_cached || 0) / d.last_hour.tokens_in) * 100)}% cached` : ''}`; } catch { /* */ }
    }
    function startActivity() { stopActivity(); pollLog(); pollStatus(); _logTimer = setInterval(pollLog, 5000); _statusTimer = setInterval(pollStatus, 10000); }
    function stopActivity() { clearInterval(_logTimer); clearInterval(_statusTimer); _logTimer = _statusTimer = null; }
    window.aivCommand = async function aivCommand(cmd, btn) {
        if (btn) btn.disabled = true;
        try { const d = await api(`/ai-viewers/${cmd}`, { method: 'POST', body: {} }); toast(d.message || 'ok', 'success'); renderStatus(d.status, null); pollLog(); }
        catch (e) { toast(e.message || 'Failed', 'error'); } finally { if (btn) btn.disabled = false; }
    };

    // ── load / preview ─────────────────────────────────────────
    window.loadAiViewers = async function loadAiViewers() {
        const card = $('dash-aibot-card'); if (!card) return;
        const epoch = _budgetEpoch;
        try {
            const at = ++_askSeq;
            if (!takeAnswer(at, await api('/ai-viewers/config'))) return;
            const c = _cfg.config || {}, s = _cfg.settings || {};
            renderSettings();
            const set = (id, v) => { const el = $(id); if (el) el.value = v; };
            const onComputer = !c.use_shared_key && s.byo && s.byo.provider === 'node';
            set('aiv-keymode', c.use_shared_key ? 'shared' : onComputer ? 'computer' : 'byo');
            set('aiv-node-machine', s.byo && s.byo.machine && s.byo.machine !== 'any' ? s.byo.machine : '');
            const anyBox = $('aiv-node-any'); if (anyBox) anyBox.checked = !!(s.byo && s.byo.machine === 'any');
            set('aiv-node-model', onComputer ? (c.byo_model || '') : '');
            if (epoch === _budgetEpoch) showBudget(c);   // a save answered (or the account changed) since this read went out: it is newer
            set('aiv-byo-url', c.byo_base_url || ''); set('aiv-byo-model', c.byo_model || 'gpt-4o-mini');
            for (const role of ['chat', 'vision', 'director', 'summary']) set(`aiv-byo-model-${role}`, (s.byo && s.byo[`model_${role}`]) || '');
            set('aiv-byo-provider', (s.byo && s.byo.provider) || 'openai');
            const keyStatus = $('aiv-byo-key-status'); if (keyStatus) keyStatus.textContent = c.has_byo_key ? 'A key is saved. Leave blank to keep it.' : '';
            const keyEl = $('aiv-byo-key'); if (keyEl) keyEl.value = '';
            _aivToggleKeyMode();
            renderLocal();
            if (_rosterLoaded) loadAivRoster();
            if ($('aiv-panel-activity')?.classList.contains('active')) startActivity();
        } catch (e) { /* card may not be visible */ }
    };

    // No budget stored (null) shows an empty field, not the 20¢ a new channel starts with; $0 shows 0.00.
    function budgetText(c) {
        const cents = c ? c.daily_budget_cents : undefined;
        return cents === null || cents === undefined || !Number.isFinite(Number(cents)) ? '' : (Number(cents) / 100).toFixed(2);
    }
    // The confirmed budget becomes the baseline. A config read (no typedAtSave) never paints over a draft. A save's
    // answer repaints the field only when it still holds what it held when the save went out (typedAtSave): that draft
    // was sent and is now confirmed. A budget typed while the save was on its way stays a draft for the next save.
    function showBudget(c, typedAtSave) {
        const text = budgetText(c);
        const el = $('aiv-budget');
        if (el) {
            const draft = _budgetTypedEl === el;
            if (typedAtSave === undefined ? !draft : el.value === typedAtSave) {
                el.value = text;
                if (draft) _budgetTypedEl = null;
            }
        }
        _budgetShown = text;
        _budgetFor = whoAmI();
    }

    window.saveAiViewers = async function saveAiViewers(btn) {
        const val = (id) => $(id);
        const mode = val('aiv-keymode')?.value || 'shared';
        const body = {
            use_shared_key: mode === 'shared' ? 1 : 0,
            byo_base_url: val('aiv-byo-url')?.value || '',
            byo_model: val('aiv-byo-model')?.value || 'gpt-4o-mini',
            settings: { byo: { provider: val('aiv-byo-provider')?.value || 'openai' } },
        };
        for (const role of ['chat', 'vision', 'director', 'summary']) body.settings.byo[`model_${role}`] = val(`aiv-byo-model-${role}`)?.value || '';
        // The budget only when the streamer changed it: an unrelated save sent the field back, and a stored $0 or none
        // became a budget that runs (12-27 review). Changed means typed into (a draft, also before the first config read
        // answered: a typed $0 then must stop spend, a typed 35¢ must be kept), or different from the confirmed baseline.
        // A field nobody typed into before any read answered is no budget the streamer chose and is not sent. A changed
        // budget is sent as typed; $0 or blank is no budget.
        const budgetEl = val('aiv-budget');
        const typedAtSave = budgetEl ? budgetEl.value : undefined;
        const savedFor = whoAmI();
        const budgetChanged = !!budgetEl && (_budgetTypedEl === budgetEl || (_budgetShown !== null && budgetEl.value !== _budgetShown));
        if (budgetChanged) body.daily_budget_cents = Math.round((parseFloat(budgetEl.value) || 0) * 100);
        const keyVal = val('aiv-byo-key')?.value || ''; if (keyVal) body.byo_key = keyVal;
        if (mode === 'computer') {
            // A model on their own computer: the machine (or any of theirs) and the model; no key, no address.
            const model = (val('aiv-node-model')?.value || '').trim();
            const machine = val('aiv-node-any')?.checked ? 'any' : (val('aiv-node-machine')?.value || '').trim();
            if (!model || !machine) { toast('Name your computer (or choose any of yours) and the model', 'error'); return; }
            body.byo_model = model;
            body.byo_base_url = '';
            body.settings.byo = { provider: 'node', machine, model_chat: '', model_vision: '', model_director: '', model_summary: '' };
            delete body.byo_key;
        }
        if (btn) btn.disabled = true;
        try {
            const at = ++_askSeq;
            const data = await putConfig(body);
            takeAnswer(at, data);   // an older reread still out does not put this save's answer back
            // An answer for the account this save went out for; after a switch the field is the new account's.
            if (whoAmI() === savedFor) { _budgetEpoch++; if (data.config) showBudget(data.config, typedAtSave); }
            toast('Saved', 'success'); renderStatus(data.status, data.budget); renderLocal();
            const keyEl = val('aiv-byo-key'); if (keyEl) keyEl.value = '';
            const keyStatus = $('aiv-byo-key-status'); if (keyStatus && data.config) keyStatus.textContent = data.config.has_byo_key ? 'A key is saved. Leave blank to keep it.' : '';
        } catch (e) { toast(e.message || 'Save failed', 'error'); }
        finally { if (btn) btn.disabled = false; }
    };
    window.testAivByo = async function testAivByo(btn) {
        const out = $('aiv-byo-test-out'); if (btn) btn.disabled = true; if (out) out.textContent = 'Testing…';
        try {
            const d = await api('/ai-viewers/byo/test', { method: 'POST', body: { byo_key: $('aiv-byo-key')?.value || '', byo_base_url: $('aiv-byo-url')?.value || '', byo_model: $('aiv-byo-model')?.value || '' } });
            if (out) out.innerHTML = d.ok ? `<span style="color:#4ade80">● OK — ${esc(d.model || '')} answered in ${d.latencyMs} ms</span>` : `<span style="color:#f87171">● ${esc(d.error || 'failed')}</span>`;
        } catch (e) { if (out) out.innerHTML = `<span style="color:#f87171">${esc(e.message)}</span>`; } finally { if (btn) btn.disabled = false; }
    };

    // The saved computer, through OpenVibe.AI and OpenVibe.Bot (save first: the test uses what is stored).
    window.testAivNode = async function testAivNode(btn) {
        const out = $('aiv-node-test-out'); if (btn) btn.disabled = true; if (out) out.textContent = 'Asking your computer…';
        try {
            const d = await api('/ai-viewers/byo/test', { method: 'POST', body: {} });
            if (out) out.innerHTML = d.ok ? `<span style="color:#4ade80">● OK — ${esc(d.model || '')} answered in ${d.latencyMs} ms</span>` : `<span style="color:#f87171">● ${esc(d.error || 'failed')} (save first, and check the computer is on)</span>`;
        } catch (e) { if (out) out.innerHTML = `<span style="color:#f87171">${esc(e.message)}</span>`; } finally { if (btn) btn.disabled = false; }
    };

    // What the director's private context held for this dry run: the counts the server reports, never its text.
    function previewSources(src) {
        const x = src || {};
        const count = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0; };
        const takes = count(x.rundown), histories = count(x.botHistories);
        return [
            `heard ${x.heardAgeMs != null && Number.isFinite(Number(x.heardAgeMs)) ? ago(Number(x.heardAgeMs)) : 'nothing'}`,
            x.chatStyle ? 'chat style sampled' : 'no chat style yet',
            `${takes} Rundown ${takes === 1 ? 'take' : 'takes'}`,
            `${histories} ${histories === 1 ? 'bot history' : 'bot histories'}`,
        ].join(' · ');
    }

    window.previewAiViewers = async function previewAiViewers(btn) {
        const box = $('aiv-preview'); if (btn) btn.disabled = true;
        if (box) { box.style.display = ''; box.innerHTML = '<span class="muted"><span class="ov-mark" data-state="busy" data-size="16" data-tone="ink" aria-hidden="true"></span> Asking the director… (this is a dry run — nothing is posted)</span>'; }
        try {
            const d = await api('/ai-viewers/preview', { method: 'POST', body: {} });
            if (!box) return;
            if (d.line) { box.innerHTML = `<i class="fa-solid fa-comment"></i> ${esc(d.line)}`; return; }
            const p = d.plan;
            box.innerHTML = `
                <div class="muted" style="font-size:0.78rem">Context: ${d.context ? `${Math.round(d.context.stable_chars / 4)} tokens stable (cached) + ${Math.round(d.context.volatile_chars / 4)} tokens fresh · ${previewSources(d.context.sources)}` : ''}${d.cost != null ? ` · this preview cost ${money(d.cost)}${d.usage && d.usage.cached ? ` (${Math.round((d.usage.cached / d.usage.input) * 100)}% cached)` : ''}` : ''}</div>
                ${p && p.lines && p.lines.length ? p.lines.map(l => `<div class="aiv-preview-line"><b>${esc(l.bot)}</b> <span class="muted">to ${esc(l.target)}${l.reply_to ? ' @' + esc(l.reply_to) : ''} · +${Math.round((l.delay_ms || 0) / 1000)}s</span><br>${esc(l.text)}<br><span class="muted aiv-log-reason">${esc(l.reason || '')}</span></div>`).join('') : `<p class="muted">The director would stay quiet right now${p && p.notes ? ` — ${esc(p.notes)}` : ''}.</p>`}
                <details style="margin-top:6px"><summary class="muted" style="cursor:pointer;font-size:0.78rem">What the bots were shown</summary><pre class="aiv-pre">${esc(d.stable_preview || '')}\n\n---\n\n${esc(d.volatile_preview || '')}</pre></details>`;
        } catch (e) { if (box) box.innerHTML = `<span class="muted">${esc(e.message || 'Preview failed')}</span>`; }
        finally { if (btn) btn.disabled = false; }
    };

    // ── roster ────────────────────────────────────────────────
    window.loadAivRoster = async function loadAivRoster() {
        const list = $('aiv-roster-list'); if (!list) return;
        try {
            const data = await api('/ai-viewers/roster');
            const bots = data.bots || [];
            const count = $('aiv-roster-count'); if (count) count.textContent = bots.length ? `(${bots.length})` : '';
            if (!bots.length) { list.innerHTML = '<p class="muted">No viewers yet. Set the roster size above, or right-click a chatter and “AI Clone” them.</p>'; return; }
            const muted = new Set((((_cfg || {}).settings || {}).runtime || {}).muted || []);
            list.innerHTML = bots.map(b => renderBotRow(b, muted.has(String(b.username || b.display_name).toLowerCase()))).join('');
        } catch (e) { list.innerHTML = '<p class="muted">Failed to load roster</p>'; }
    };
    function renderBotRow(b, isMuted) {
        const src = b.source === 'clone' ? `<span class="aiv-badge clone" title="Cloned from ${esc(b.cloned_from || '')}">clone</span>` : `<span class="aiv-badge">ambient</span>`;
        const mem = b.memory ? `<div class="aiv-bot-memory" title="Rolling memory">🧠 ${esc(b.memory)}</div>` : '';
        const idn = b.identity ? `<div class="aiv-bot-identity">${esc(b.identity)}</div>` : (b.blurb ? `<div class="aiv-bot-identity muted">${esc(b.blurb)}</div>` : '');
        return `<div class="aiv-bot ${b.is_active ? '' : 'inactive'} ${isMuted ? 'muted-bot' : ''}" data-id="${b.id}">
            <div class="aiv-bot-head">
                <span class="aiv-dot" style="background:${esc(b.color)}"></span><b>${esc(b.display_name)}</b> ${src}${isMuted ? '<span class="aiv-badge" title="Muted by a mod">muted</span>' : ''}
                <span class="muted aiv-bot-meta">${b.msg_count} msgs</span>
                <span class="aiv-bot-actions">
                    <button class="btn btn-tiny btn-outline" title="Edit identity" onclick="aivEditBot(${b.id})"><i class="fa-solid fa-pen"></i></button>
                    <button class="btn btn-tiny btn-outline" title="${isMuted ? 'Unmute' : 'Mute (mods can also /ai mute name)'}" onclick="aivMuteBot(${b.id}, ${isMuted ? 0 : 1})"><i class="fa-solid ${isMuted ? 'fa-volume-high' : 'fa-volume-xmark'}"></i></button>
                    <button class="btn btn-tiny btn-outline" title="Clear memory" onclick="aivClearBot(${b.id})"><i class="fa-solid fa-eraser"></i></button>
                    <button class="btn btn-tiny btn-outline" title="${b.is_active ? 'Deactivate' : 'Activate'}" onclick="aivToggleBot(${b.id}, ${b.is_active ? 0 : 1})"><i class="fa-solid ${b.is_active ? 'fa-pause' : 'fa-play'}"></i></button>
                    <button class="btn btn-tiny btn-danger" title="Delete" onclick="aivDeleteBot(${b.id})"><i class="fa-solid fa-trash"></i></button>
                </span>
            </div>${idn}${mem}</div>`;
    }
    window.aivEditBot = async function aivEditBot(id) {
        const row = document.querySelector(`.aiv-bot[data-id="${id}"] .aiv-bot-identity`);
        const next = prompt('Edit this viewer’s identity / character brief:', row ? row.textContent : '');
        if (next === null) return;
        try { await api(`/ai-viewers/bots/${id}`, { method: 'PATCH', body: { identity: next } }); toast('Updated', 'success'); loadAivRoster(); } catch (e) { toast(e.message || 'Failed', 'error'); }
    };
    window.aivMuteBot = async function aivMuteBot(id, mute) {
        try { const d = await api(`/ai-viewers/bots/${id}/${mute ? 'mute' : 'unmute'}`, { method: 'POST', body: {} }); toast(d.message || 'ok', 'success'); const at = ++_askSeq; takeAnswer(at, await api('/ai-viewers/config')); loadAivRoster(); } catch (e) { toast(e.message || 'Failed', 'error'); }
    };
    window.aivClearBot = async function aivClearBot(id) {
        if (!confirm('Clear this viewer’s rolling memory? Its personality stays.')) return;
        try { await api(`/ai-viewers/bots/${id}/clear-memory`, { method: 'POST', body: {} }); toast('Memory cleared', 'success'); loadAivRoster(); } catch (e) { toast(e.message || 'Failed', 'error'); }
    };
    window.aivToggleBot = async function aivToggleBot(id, active) {
        try { await api(`/ai-viewers/bots/${id}`, { method: 'PATCH', body: { is_active: active } }); loadAivRoster(); } catch (e) { toast(e.message || 'Failed', 'error'); }
    };
    window.aivDeleteBot = async function aivDeleteBot(id) {
        if (!confirm('Delete this viewer for good?')) return;
        try { await api(`/ai-viewers/bots/${id}`, { method: 'DELETE' }); toast('Deleted', 'success'); loadAivRoster(); } catch (e) { toast(e.message || 'Failed', 'error'); }
    };
    window.aivCloneChatter = async function aivCloneChatter(kind, ref, displayName) {
        toast(`Cloning ${displayName || 'chatter'}…`, 'info');
        try { const data = await api('/ai-viewers/clone', { method: 'POST', body: { kind, ref } }); toast(`AI clone of ${data.bot?.display_name || displayName} created`, 'success'); _rosterLoaded = true; loadAivRoster(); }
        catch (e) { toast(e.message || 'Clone failed', 'error'); }
    };

    // ── Broadcast workspace: compact per-slot section ──────────
    const _slotDraws = new WeakMap();
    window.aivRenderSlotSection = async function aivRenderSlotSection(container, managedStreamId) {
        if (!container) return;
        const draw = {};
        _slotDraws.set(container, draw);
        const drawnFor = whoAmI();
        const current = () => _slotDraws.get(container) === draw && whoAmI() === drawnFor;
        try {
            let d;
            // Only paint a read made after the outstanding writes settled. A newer write or slot draw
            // can supersede both a successful and a failed read while it is in flight.
            for (;;) {
                await writesDone();
                if (!current()) return;
                const sent = _writesSent;
                try { d = await api('/ai-viewers/config'); }
                catch (e) {
                    if (!current()) return;
                    if (_writesOut || sent !== _writesSent) continue;
                    throw e;
                }
                if (!current()) return;
                if (!_writesOut && sent === _writesSent) break;
            }
            _cfg = _cfg || d;
            const s = d.settings || {}, st = d.status || {}, c = d.config || {};
            const slotOn = !(s.slots && s.slots[String(managedStreamId)] === false);
            const pill = st.kill_switch ? ['off', 'Disabled by admin'] : st.running ? [st.paused ? 'warn' : 'ok', st.paused ? 'Paused' : `Running · ${st.bots} viewers · ${String(st.mode).replace('_', ' ')}`] : c.enabled ? ['warn', 'Enabled · joins when live'] : ['off', 'Off'];
            const seg = (name, key, list, value) => `<div class="ovk-seg gl-seg" role="radiogroup" aria-label="${name}">${list.map(([v, label]) => `<label><input type="radio" name="aiv-${key}" data-skey="${key}" value="${v}"${String(value) === v ? ' checked' : ''} onchange="aivSet('${key}', this.value)"><span>${label}</span></label>`).join('')}</div>`;
            const row = (title, line, key, on) => `<label class="ovk-set-row ovk-set-switch"><span class="ovk-set-text"><b>${title}</b><small>${line}</small></span><input type="checkbox" class="ovk-switch" role="switch" data-skey="${key}" ${on ? 'checked' : ''} onchange="aivSet('${key}', this.checked)"></label>`;
            container.innerHTML = `
                <div class="aiv-slot-head"><span class="aiv-status ${pill[0]}">${esc(pill[1])}</span></div>
                <label class="ovk-set-row ovk-set-switch"><span class="ovk-set-text"><b>AI viewers on your channel</b><small>Bots that watch and chat like viewers</small></span><input type="checkbox" class="ovk-switch" role="switch" data-aiv-enabled ${c.enabled ? 'checked' : ''} onchange="aivSetEnabled(this.checked)"></label>
                <label class="ovk-set-row ovk-set-switch"><span class="ovk-set-text"><b>On this slot</b><small>Off keeps them out of this slot's streams</small></span><input type="checkbox" class="ovk-switch" role="switch" data-skey="slots" data-slot="${esc(String(managedStreamId))}" ${slotOn ? 'checked' : ''} onchange="aivSetSlot('${managedStreamId}', this.checked)"></label>
                <label class="ovk-set-row ovk-set-switch"><span class="ovk-set-text"><b>Count AI viewers in my viewer number</b><small>AI viewers stay visible beside the count when off</small></span><input type="checkbox" class="ovk-switch" role="switch" data-skey="count_ai_viewers" ${s.count_ai_viewers !== false ? 'checked' : ''} onchange="aivSet('count_ai_viewers', this.checked)"></label>
                <div class="ovk-set-row gl-set-stack"><span class="ovk-set-text"><b>Activity</b><small>How often they talk</small></span>${seg('Activity', 'activity', [['quiet', 'Quiet'], ['normal', 'Normal'], ['lively', 'Lively'], ['chaos', 'Chaos'], ['custom', 'Custom']], s.activity || 'normal')}</div>
                <label class="ovk-set-row gl-set-stack"><span class="ovk-set-text"><b>Viewers <output id="aivslot-roster-val">${s.roster_size ?? 3}</output></b><small>How many bots are in your chat</small></span><input type="range" class="gl-q-range" data-skey="roster_size" data-sval="aivslot-roster-val" min="0" max="12" step="1" value="${s.roster_size ?? 3}" oninput="document.getElementById('aivslot-roster-val').textContent=this.value" onchange="aivSet('roster_size', Number(this.value))"></label>
                <label class="ovk-set-row gl-set-stack"><span class="ovk-set-text"><b>Bots talking to each other <output id="aivslot-ratio-val">${Math.round((s.bot_to_bot_ratio || 0) * 100)}%</output></b><small>The rest of the time they talk to you and your viewers</small></span><input type="range" class="gl-q-range" data-skey="bot_to_bot_ratio" data-sval="aivslot-ratio-val" min="0" max="0.8" step="0.05" value="${s.bot_to_bot_ratio || 0}" oninput="document.getElementById('aivslot-ratio-val').textContent=Math.round(this.value*100)+'%'" onchange="aivSet('bot_to_bot_ratio', Number(this.value))"></label>
                <div class="ovk-set-row gl-set-stack"><span class="ovk-set-text"><b>Look at the screen</b><small>When they see your stream's picture</small></span>${seg('Look at the screen', 'vision_policy', [['off', 'Never'], ['thumbnail', 'Thumbnail'], ['when_addressed', 'When you talk to chat'], ['periodic', 'Every so often']], s.vision_policy || 'when_addressed')}</div>
                ${row('Hear the stream', 'They react to what you say', 'hear_enabled', s.hear_enabled)}
                ${row('Read aloud (TTS)', 'Their lines are spoken on stream', 'tts_enabled', s.tts_enabled)}
                ${row('Send to PowerChat', 'Their lines show on your PowerChat overlay', 'powerchat_forward', s.powerchat_forward)}
                ${row('Reply to relayed chat', 'They answer viewers from Twitch, Kick and others', 'reply_to_relay_chat', s.reply_to_relay_chat)}
                <div class="ai-bot-actions" style="margin-top:8px">
                    <button class="btn btn-small btn-outline" onclick="aivCommand('${st.paused ? 'resume' : 'pause'}', this)"><i class="fa-solid ${st.paused ? 'fa-play' : 'fa-pause'}"></i> ${st.paused ? 'Resume' : 'Pause'}</button>
                    <button class="btn btn-small btn-outline" onclick="aivCommand('nudge', this)" ${st.running ? '' : 'disabled'}><i class="fa-solid fa-hand-point-right"></i> Nudge</button>
                    <a class="btn btn-small btn-outline" href="/dashboard#chatai" onclick="if(typeof navigate==='function'){event.preventDefault();navigate('/dashboard');(window.ov?ov.route('/dashboard'):Promise.resolve()).then(()=>{const b=document.querySelector('#dash-tabs .ch-tab[data-dtab=chatai]'); if(b) b.click();});}"><i class="fa-solid fa-sliders"></i> All settings, roster &amp; activity feed</a>
                </div>
                <div class="muted" style="font-size:0.78rem;margin-top:6px">Mods can type <code>/ai pause</code>, <code>/ai resume</code>, <code>/ai mute name</code> in chat. The bots always answer you when you address chat or say a viewer's name.</div>`;
        } catch (e) { if (current()) container.innerHTML = `<span class="muted">AI viewers unavailable: ${esc(e.message)}</span>`; }
    };
    window.aivSetSlot = function aivSetSlot(msId, on) { aivSet('slots', { [String(msId)]: !!on }); };
    // Route teardown needs a way to stop these: the log and status polls (5s and 10s) used to
    // keep running for the rest of the session once you left the dashboard.
    window.stopAiViewerActivity = stopActivity;
})();

/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Live — Emote System (Client)
   Loads emotes from FFZ, BTTV, 7TV, defaults, and custom
   (global + channel). Provides emote picker UI and inline
   parsing for chat messages.
   ═══════════════════════════════════════════════════════════════ */

/** All available emotes for the current stream context, keyed by code */
let emoteMap = new Map();
/** Categorised arrays for the picker */
let emoteCategories = { defaults: [], channel: [], global: [], ffz: [], bttv: [], '7tv': [] };
/** Whether emotes have been loaded */
let emotesLoaded = false;
let _emotePickerOpen = false;
let _emotePickerTarget = null; // which picker element is active
let _emoteSearchTimeout = null;

/* ── Load emotes for a stream context ─────────────────────────── */
let _emoteLoadPromise = null;
let _emoteLoadContext = null;

/**
 * Load (and dedupe) emotes for a stream context. Returns a promise so callers can
 * AWAIT emote readiness before rendering — e.g. chat history must wait for emotes or
 * historical messages render raw codes ("PepeD") instead of the emote image. Concurrent
 * or repeat calls for the same context share a single in-flight fetch.
 */
async function loadEmotes(streamId) {
    const key = String(streamId || 0);
    if (emotesLoaded && _emoteLoadContext === key && !_emoteLoadPromise) return;
    if (_emoteLoadPromise && _emoteLoadContext === key) return _emoteLoadPromise;
    _emoteLoadContext = key;
    _emoteLoadPromise = _doLoadEmotes(streamId).finally(() => { _emoteLoadPromise = null; });
    return _emoteLoadPromise;
}

async function _doLoadEmotes(streamId) {
    try {
        const data = await api(`/emotes/all/${streamId || 0}`);
        emoteCategories = {
            defaults: data.defaults || [],
            channel: data.channel || [],
            global: data.global || [],
            ffz: data.ffz || [],
            bttv: data.bttv || [],
            '7tv': data['7tv'] || [],
        };

        // Build lookup map — higher priority sources overwrite lower
        emoteMap.clear();
        for (const e of emoteCategories.bttv)     emoteMap.set(e.code, e);
        for (const e of emoteCategories['7tv'])    emoteMap.set(e.code, e);
        for (const e of emoteCategories.ffz)       emoteMap.set(e.code, e);
        for (const e of emoteCategories.defaults)  emoteMap.set(e.code, e);
        for (const e of emoteCategories.global)    emoteMap.set(e.code, e);
        for (const e of emoteCategories.channel)   emoteMap.set(e.code, e);

        emotesLoaded = true;
        const total = emoteMap.size;
        const cats = emoteCategories;
        console.log(`[Emotes] Loaded ${total} emotes (${cats.defaults.length} defaults, ${cats.channel.length} channel, ${cats.global.length} custom, ${cats.ffz.length} FFZ, ${cats.bttv.length} BTTV, ${cats['7tv'].length} 7TV)`);
    } catch (e) {
        console.warn('[Emotes] Failed to load emotes', e);
    }
}

/* ── Channel sound commands (for the picker's "Channel Sounds" section) ── */
let channelSounds = [];         // [{ command, url, emote_code, count }]
let _soundsLoadContext = null;  // streamId string this list was loaded for

/** Load the channel's !sound commands for a stream context, grouped by command. */
async function loadChannelSounds(streamId) {
    const key = String(streamId || 0);
    if (key === '0') { channelSounds = []; _soundsLoadContext = key; return; }
    try {
        const r = await fetch(`/api/sounds/all/${key}`);
        const d = await r.json();
        const map = new Map();
        for (const s of (d.sounds || [])) {
            if (!s.command) continue;
            let g = map.get(s.command);
            if (!g) { g = { command: s.command, url: s.url, emote_code: s.emote_code || '', count: 0 }; map.set(s.command, g); }
            g.count++;
            if (!g.emote_code && s.emote_code) g.emote_code = s.emote_code;
        }
        channelSounds = [...map.values()].sort((a, b) => a.command.localeCompare(b.command));
        _soundsLoadContext = key;
    } catch (e) {
        console.warn('[Sounds] Failed to load channel sounds', e);
        channelSounds = [];
    }
}

/** Force a live refresh of emotes (used by the 'emotes-updated' WS event + post-upload). */
async function reloadChannelEmotes(streamId) {
    emotesLoaded = false;
    _emoteLoadContext = null;
    await loadEmotes(streamId);
    _refreshOpenEmotePicker();
}
/** Force a live refresh of channel sounds (used by 'sounds-updated' + post-upload). */
async function reloadChannelSounds(streamId) {
    _soundsLoadContext = null;
    await loadChannelSounds(streamId);
    _refreshOpenEmotePicker();
}
/** Re-render the emote picker if it's open on the Emotes tab. */
function _refreshOpenEmotePicker() {
    if (_emotePickerOpen && _emoteMenuMode === 'emotes') {
        try { renderEmotePicker('emotes'); } catch { /* */ }
    }
}

/* ── URL detection regex ───────────────────────────────────────── */
const _URL_RE = /^(https?:\/\/[^\s<>"'`]+|www\.[^\s<>"'`]+\.[^\s<>"'`]+)$/i;

/* ── Kick inline emote format: [emote:<id>:<name>] → img tag ─────── */
/* Kick sends the NUMERIC id first, then the name, e.g. [emote:5747992:collectiblespepega]. */
/* The name group used to be [^\]:]+ — anything but ] and :, which includes quotes, < and >.
   An emote name is a name; restricting it here means a malformed token renders as plain text
   instead of reaching the markup builder at all. */
const _KICK_EMOTE_RE = /\[emote:(\d+):([A-Za-z0-9_\-.]{1,64})\]/g;

/** Replace Kick inline [emote:id:name] tokens with <img> tags, return segments */
function _substituteKickEmotes(text) {
    // Returns an array of strings (plain text or img HTML) for eventual joining
    const parts = [];
    let last = 0;
    let m;
    _KICK_EMOTE_RE.lastIndex = 0;
    while ((m = _KICK_EMOTE_RE.exec(text)) !== null) {
        if (m.index > last) parts.push({ type: 'text', value: text.slice(last, m.index) });
        const id   = m[1];
        const name = m[2];
        // Validate: id must be purely numeric (already matched \d+), name must be short
        if (id.length <= 12 && name.length <= 64) {
            const url = `https://files.kick.com/emotes/${id}/fullsize`;
            parts.push({ type: 'html', value: `<img class="chat-emote" src="${_escEmote(url)}" alt="${_escEmote(':' + name + ':')}" title="${_escEmote(':' + name + ':')}" loading="lazy" draggable="false">` });
        } else {
            parts.push({ type: 'text', value: m[0] });
        }
        last = m.index + m[0].length;
    }
    if (last < text.length) parts.push({ type: 'text', value: text.slice(last) });
    return parts;
}

/* ── Parse emote codes + linkify URLs in a message string → HTML (||spoilers|| through chat-spoilers.js) ── */
function parseEmotes(text) {
    const sp = window.OpenVibeSpoilers;
    return chatMarkdown(sp ? sp.withSpoilers(text, _parseEmotesPart) : _parseEmotesPart(String(text ?? '')));
}

/*
 * Simple markdown in chat (12-02, the owner: "make it so simple markdown is parsed … it should bold it … same with other
 * markdown like italic"): **bold** and __bold__, *italic* and _italic_, ~~struck~~ and `code`, on the text between tags
 * only, never inside a tag, an attribute or a link's text (a URL's underscores stay a URL). Nested marks work from the
 * inside out; a lone * or _ inside words (snake_case, 5*3) stays as typed. TTS reads the words without the marks (Chat's
 * stripMarkdown).
 */
function _mdText(s) {
    let out = s;
    for (let i = 0; i < 3; i++) {
        const next = out
            .replace(/`([^`]+)`/g, '<code class="chat-md-code">$1</code>')
            .replace(/(\*\*|__)(?=\S)([^]*?\S)\1/g, '<strong>$2</strong>')
            .replace(/(^|[^\w*])\*(?=[^\s*])([^*]*?[^\s*])\*(?![\w*])/g, '$1<em>$2</em>')
            .replace(/(^|[^\w_&#])_(?=[^\s_])([^_]*?[^\s_])_(?![\w_])/g, '$1<em>$2</em>')
            .replace(/~~(?=\S)([^]*?\S)~~/g, '<s>$1</s>');
        if (next === out) break;
        out = next;
    }
    return out;
}
function chatMarkdown(html) {
    const parts = String(html ?? '').split(/(<[^>]*>)/);
    let inLink = 0;
    let inCode = 0;
    for (let i = 0; i < parts.length; i++) {
        const p = parts[i];
        if (i % 2 === 1) {
            if (/^<a[\s>]/i.test(p)) inLink++;
            else if (/^<\/a>/i.test(p)) inLink = Math.max(0, inLink - 1);
            else if (/^<code[\s>]/i.test(p)) inCode++;
            else if (/^<\/code>/i.test(p)) inCode = Math.max(0, inCode - 1);
            continue;
        }
        if (!inLink && !inCode && /[*_~`]/.test(p)) parts[i] = _mdText(p);
    }
    return parts.join('');
}
function _parseEmotesPart(text) {
    // First pass: expand Kick inline [emote:name:id] tags regardless of loaded state
    const segments = _substituteKickEmotes(text);

    let result;
    if (!emotesLoaded || emoteMap.size === 0) {
        result = segments.map(seg => seg.type === 'html' ? seg.value : _linkifyPlain(seg.value)).join('');
    } else {
        result = segments.map(seg => {
            if (seg.type === 'html') return seg.value;
            const tokens = seg.value.split(/(\s+)/);
            return tokens.map(token => {
                if (/^\s+$/.test(token)) return token;
                const emote = emoteMap.get(token);
                if (emote) {
                    const cls = emote.animated ? 'chat-emote chat-emote-animated' : 'chat-emote';
                    // Per-emote size (percent of base). Multiplies onto the channel scale var.
                    const sz = Number(emote.size);
                    const sizeStyle = (sz && sz !== 100) ? ` style="height:calc(1.6em * var(--chat-emote-scale,1) * ${Math.max(0.25, Math.min(4, sz / 100))})"` : '';
                    return `<img class="${cls}" src="${_escEmote(emote.url)}"${sizeStyle} alt="${_escEmote(token)}" title="${_escEmote(token)}" loading="lazy" draggable="false">`;
                }
                if (_URL_RE.test(token)) return _makeChatLink(token);
                return _escEmote(token);
            }).join('');
        }).join('');
    }

    // Render [gif:url] tags as inline images
    if (typeof renderGifTags === 'function') result = renderGifTags(result);
    return result;
}

/** Linkify plain text (fallback when emotes not loaded) */
function _linkifyPlain(text) {
    return text.split(/(\s+)/).map(token => {
        if (/^\s+$/.test(token)) return token;
        if (_URL_RE.test(token)) return _makeChatLink(token);
        return _escEmote(token);
    }).join('');
}

/** Build a clickable chat link element string */
function _makeChatLink(raw) {
    // Strip trailing punctuation that's unlikely to be part of the URL
    let url = raw;
    let trailing = '';
    const trailingMatch = url.match(/[)}\].,;:!?]+$/);
    if (trailingMatch) {
        const stripped = trailingMatch[0];
        const openParens = (url.match(/\(/g) || []).length;
        const closeParens = (url.match(/\)/g) || []).length;
        if (closeParens > openParens && stripped.includes(')')) {
            trailing = stripped;
            url = url.slice(0, -stripped.length);
        } else if (!stripped.includes(')')) {
            trailing = stripped;
            url = url.slice(0, -stripped.length);
        }
    }
    const href = url.startsWith('www.') ? 'https://' + url : url;
    const escaped = _escEmote(url);
    const escapedHref = _escEmote(href);
    return `<a class="chat-link" href="${escapedHref}" data-url="${escapedHref}" onclick="handleChatLinkClick(event)" oncontextmenu="showLinkContextMenu(event)" title="${escapedHref}">${escaped}</a>${_escEmote(trailing)}`;
}
/**
 * Escape a value for interpolation into an HTML attribute.
 *
 * This used a textContent -> innerHTML round-trip, which per the HTML serialisation spec escapes
 * only & < > and the non-breaking space — NOT quotes. Every caller here interpolates into a
 * double-quoted attribute (alt, title, href, src), so a quote in the value closed the attribute
 * and everything after it became markup.
 *
 * That was reachable from ordinary chat: the Kick inline-emote token [emote:<id>:<name>] accepts
 * any character except ] and : in the name, so a message of the form
 *     [emote:1:x" onerror=... y="]
 * put a live event handler into the <img> tag rendered in every viewer's browser. The emote id
 * 404s, so the handler fired immediately. Auth tokens live in localStorage, so that is account
 * takeover for anyone who reads the channel.
 *
 * Nothing upstream escapes it either — the server relays chat text verbatim, by design.
 */
function _escEmote(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/* ══════════════════════════════════════════════════════════════
   EMOTE PICKER — supports both channel chat and broadcast chat
   ══════════════════════════════════════════════════════════════ */

/**
 * Detect which picker + grid to use based on the target input.
 * Returns { picker, grid, search } DOM elements.
 */
function _getPickerEls(inputId) {
    const isBc = inputId && inputId.startsWith('bc-');
    const isGlobal = inputId === 'global-chat-input';
    const isOffline = inputId === 'offline-chat-input';
    const prefix = isBc ? 'bc-' : isGlobal ? 'gc-' : isOffline ? 'oc-' : '';
    return {
        picker: document.getElementById(prefix + 'emote-picker'),
        grid:   document.getElementById(prefix + 'emote-picker-grid'),
        search: prefix
            ? document.querySelector('#' + prefix + 'emote-picker .emote-search')
            : document.getElementById('emote-search'),
    };
}

let _emoteMenuMode = 'emotes'; // 'emotes' | 'gif'
let _gifProviderCache = null;

// Slack-style category order — channel (the stream's own) emotes pinned at top.
const EMOTE_CATEGORY_ORDER = [
    { key: 'channel', label: 'Channel Emotes', icon: 'fa-star' },
    // The global list starts with OpenVibe's own set (Chat's /api/emotes/ov, plan 6.1), then staff-made global emotes.
    { key: 'global', label: 'OpenVibe', icon: 'fa-face-grin-stars' },
    { key: 'defaults', label: 'Popular', icon: 'fa-fire' },
    { key: 'ffz', label: 'FrankerFaceZ', icon: '' },
    { key: '7tv', label: '7TV', icon: '' },
    { key: 'bttv', label: 'BetterTTV', icon: '' },
];

// Rebuild the top tab bar into two tabs: Emotes | GIF.
function _buildEmoteMenuTabs(picker) {
    const tabs = picker.querySelector('.emote-picker-tabs');
    if (!tabs) return;
    tabs.innerHTML = `
        <button class="emote-tab-btn ${_emoteMenuMode === 'emotes' ? 'active' : ''}" data-tab="emotes" onclick="renderEmotePicker('emotes')"><i class="fa-solid fa-face-smile"></i> Emotes</button>
        <button class="emote-tab-btn ${_emoteMenuMode === 'gif' ? 'active' : ''}" data-tab="gif" onclick="renderEmotePicker('gif')"><i class="fa-solid fa-film"></i> GIF</button>
        <button class="emote-picker-close" type="button" onclick="closeEmotePicker()" aria-label="Close emotes" title="Close"><i class="fa-solid fa-xmark"></i></button>`;
    const searchEl = picker.querySelector('.emote-search');
    if (searchEl) searchEl.placeholder = 'Search emotes or GIFs…';
}

// On a touch screen the emote menu leaves the keyboard as it was (12-14, the owner of the studio's chat box: "the user can use
// emote menu even when not focused … just dont show keyboard or force focus on text area so then the user can easily do
// emote menu -> spam some shit a few times -> send button with ease"): an emote goes into the box without focusing it,
// unless the box had focus when the menu opened (typing) or a mouse is in use.
let _emoteKeepFocus = true;
function _emoteTouch() { try { return window.matchMedia('(pointer: coarse)').matches; } catch { return false; } }

function toggleEmotePicker(inputId) {
    const { picker } = _getPickerEls(inputId);
    if (!picker) return;
    _emoteKeepFocus = !_emoteTouch() || document.activeElement === document.getElementById(inputId || 'chat-input');
    // A finger in the menu leaves focus where it is too (its search field excepted), so typing keeps its keyboard and an
    // emote picked without typing raises none.
    if (!picker._ovKeepFocus && typeof picker.addEventListener === 'function') {
        picker._ovKeepFocus = true;
        picker.addEventListener('pointerdown', (e) => { if (e.pointerType !== 'mouse' && !e.target.closest('input, textarea, select')) e.preventDefault(); });
    }

    // Close any other open picker first
    if (_emotePickerTarget && _emotePickerTarget !== inputId) {
        const prev = _getPickerEls(_emotePickerTarget);
        if (prev.picker) prev.picker.style.display = 'none';
    }

    _emotePickerOpen = !_emotePickerOpen || _emotePickerTarget !== inputId;
    _emotePickerTarget = inputId;
    picker.style.display = _emotePickerOpen ? 'flex' : 'none';
    picker.dataset.targetInput = inputId || 'chat-input';
    if (_emotePickerOpen) _placeEmotePicker(picker);

    if (_emotePickerOpen) {
        _emoteMenuMode = 'emotes';
        _buildEmoteMenuTabs(picker);
        // Lazy-load this channel's sound commands the first time the menu opens for it.
        const _sid = (typeof chatStreamId !== 'undefined') ? chatStreamId : 0;
        // A chat whose page never loaded the emotes (the broadcast studio, an offline channel): load them now.
        if (!emotesLoaded && typeof loadEmotes === 'function') Promise.resolve(loadEmotes(_sid)).then(_refreshOpenEmotePicker).catch(() => {});
        if (typeof loadChannelSounds === 'function' && _soundsLoadContext !== String(_sid || 0)) {
            loadChannelSounds(_sid).then(_refreshOpenEmotePicker);
        }
        renderEmotePicker('emotes');
    }
}

/**
 * On phones the picker is a fixed sheet (style.css, max-width 768px). Pinned to the bottom it covered the message box and
 * the buttons under it; it now sits just above the box, so what you type stays in view. Desktop (absolute, above the box
 * already) and a box that is off-screen keep the stylesheet's placement.
 */
function _placeEmotePicker(picker) {
    picker.style.bottom = ''; picker.style.maxHeight = '';
    if (getComputedStyle(picker).position !== 'fixed') return;
    const area = picker.closest('.chat-input-area');
    const row = area && area.querySelector('.chat-input-row');
    if (!row) return;
    const top = row.getBoundingClientRect().top;
    if (!(top > 120 && top < innerHeight)) return;
    picker.style.bottom = `${Math.round(innerHeight - top + 4)}px`;
    picker.style.maxHeight = `${Math.round(Math.min(top - 64, innerHeight * 0.5))}px`;
}
window.addEventListener('resize', () => {
    if (!_emotePickerOpen) return;
    const { picker } = _getPickerEls(_emotePickerTarget);
    if (picker) _placeEmotePicker(picker);
});

function renderEmotePicker(mode) {
    // Accept legacy tab names ('all'/'channel'/…) → treat as the emotes list.
    if (mode !== 'gif') mode = 'emotes';
    _emoteMenuMode = mode;
    const { grid, search, picker } = _getPickerEls(_emotePickerTarget);
    if (!grid) return;
    if (picker) picker.querySelectorAll('.emote-tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === mode));
    grid.classList.toggle('emote-grid-list', mode === 'emotes');

    if (mode === 'gif') { _renderGifTab(grid, search); return; }

    const query = (search?.value || '').toLowerCase().trim();
    const soundsHtml = _renderChannelSoundsSection(query);
    let soundsInserted = false;
    let html = '';
    for (const cat of EMOTE_CATEGORY_ORDER) {
        let list = emoteCategories[cat.key] || [];
        if (query) list = list.filter(e => e.code.toLowerCase().includes(query));
        if (list.length) {
            html += `<div class="emote-cat-header">${cat.icon ? `<i class="fa-solid ${cat.icon}"></i> ` : ''}${cat.label}<span class="emote-cat-count">${list.length}</span></div>`;
            html += '<div class="emote-cat-grid">' + list.slice(0, 200).map(e => {
                const cls = e.animated ? 'emote-picker-item emote-animated' : 'emote-picker-item';
                return `<div class="${cls}" title="${_escEmote(e.code)}" onclick="insertEmote('${_escEmote(e.code).replace(/'/g, "\\'")}')"><img src="${e.url}" alt="${_escEmote(e.code)}" loading="lazy" draggable="false"></div>`;
            }).join('') + '</div>';
        }
        // "Channel Sounds" sits directly under "Channel Emotes".
        if (cat.key === 'channel') { html += soundsHtml; soundsInserted = true; }
    }
    if (!soundsInserted) html += soundsHtml;
    grid.innerHTML = html || `<div class="emote-picker-empty">${emotesLoaded || query ? 'No emotes found' : 'Loading emotes…'}</div>`;
}

/** Render the "Channel Sounds" section: click a tile to send its !command. */
function _renderChannelSoundsSection(query) {
    let list = channelSounds || [];
    if (query) {
        const q = query.replace(/^!/, '');
        list = list.filter(s => s.command.toLowerCase().includes(q));
    }
    if (!list.length) return '';
    let h = `<div class="emote-cat-header"><i class="fa-solid fa-volume-high"></i> Channel Sounds<span class="emote-cat-count">${list.length}</span></div>`;
    h += '<div class="emote-sound-grid">' + list.slice(0, 200).map(s => {
        const cmd = _escEmote(s.command);
        const cmdArg = cmd.replace(/'/g, "\\'");
        const emote = (s.emote_code && emoteMap && emoteMap.get) ? emoteMap.get(s.emote_code) : null;
        let inner;
        if (emote) {
            const cls = emote.animated ? 'emote-sound-img emote-animated' : 'emote-sound-img';
            inner = `<span class="emote-sound-bang">!</span><img class="${cls}" src="${emote.url}" alt="!${cmd}" loading="lazy" draggable="false">`;
        } else {
            inner = `<span class="emote-sound-cmd">!${cmd}</span>`;
        }
        return `<div class="emote-sound-tile" title="Send !${cmd}" onclick="sendChannelSound('${cmdArg}')">${inner}</div>`;
    }).join('') + '</div>';
    return h;
}

/** Send a channel sound command (!cmd) chosen from the picker. */
function sendChannelSound(command) {
    const picker = _getPickerEls(_emotePickerTarget).picker;
    const inputId = picker?.dataset.targetInput || _emotePickerTarget || 'chat-input';
    const input = document.getElementById(inputId);
    if (!input) return;
    input.value = '!' + command;
    if (picker) picker.style.display = 'none';
    _emotePickerOpen = false;
    if (typeof sendChat === 'function') sendChat(input);
}

// ── GIF tab (folded into the emote menu) ──────────────────────
async function _gifDefaultProvider() {
    if (_gifProviderCache !== null) return _gifProviderCache;
    try {
        const r = await fetch('/api/chat/gif/providers');
        const d = await r.json();
        _gifProviderCache = d.defaultProvider || null;
    } catch { _gifProviderCache = null; }
    return _gifProviderCache;
}

async function _renderGifTab(grid, search) {
    grid.innerHTML = '<div class="emote-picker-empty">Loading GIFs…</div>';
    const provider = await _gifDefaultProvider();
    if (!provider) { grid.innerHTML = '<div class="emote-picker-empty">GIF search isn’t configured.</div>'; return; }
    const q = (search?.value || '').trim();
    const url = (q.length >= 2)
        ? `/api/chat/gif/search?provider=${provider}&q=${encodeURIComponent(q)}`
        : `/api/chat/gif/trending?provider=${provider}`;
    try {
        const r = await fetch(url);
        const d = await r.json();
        const gifs = d.results || [];
        if (!gifs.length) { grid.innerHTML = '<div class="emote-picker-empty">No GIFs found</div>'; return; }
        grid.innerHTML = '<div class="emote-gif-grid">' + gifs.map(g =>
            `<div class="emote-gif-item" title="${_escEmote(g.title || 'GIF')}" onclick="_insertGifFromMenu('${_escEmote(g.full_url).replace(/'/g, "\\'")}')"><img src="${_escEmote(g.preview_url)}" loading="lazy" alt="GIF"></div>`
        ).join('') + '</div>';
    } catch { grid.innerHTML = '<div class="emote-picker-empty">GIFs unavailable</div>'; }
}

function _insertGifFromMenu(url) {
    const picker = _getPickerEls(_emotePickerTarget).picker;
    const inputId = picker?.dataset.targetInput || _emotePickerTarget || 'chat-input';
    const input = document.getElementById(inputId);
    if (!input) return;
    input.value = `[gif:${url}]`;
    if (picker) picker.style.display = 'none';
    _emotePickerOpen = false;
    if (typeof sendChat === 'function') sendChat(input);
}

function insertEmote(code) {
    const picker = _getPickerEls(_emotePickerTarget).picker;
    const inputId = picker?.dataset.targetInput || _emotePickerTarget || 'chat-input';
    const input = document.getElementById(inputId);
    if (!input) return;

    const focused = document.activeElement === input;
    const cursor = focused ? (input.selectionStart || input.value.length) : input.value.length;   // not typing: at the end
    const before = input.value.slice(0, cursor);
    const after = input.value.slice(cursor);
    const space = before.length > 0 && !before.endsWith(' ') ? ' ' : '';
    const trailing = after.startsWith(' ') || after.length === 0 ? '' : ' ';
    input.value = before + space + code + trailing + after;
    if (_emoteKeepFocus || focused) {
        input.focus();
        const newPos = cursor + space.length + code.length + trailing.length;
        input.setSelectionRange(newPos, newPos);
    }
    // The composer hears it: its send button wakes (it starts disabled) and the box grows to fit.
    input.dispatchEvent(new Event('input', { bubbles: true }));
}

function onEmoteSearch(value) {
    clearTimeout(_emoteSearchTimeout);
    _emoteSearchTimeout = setTimeout(() => {
        if (!_getPickerEls(_emotePickerTarget).picker) return;
        renderEmotePicker(_emoteMenuMode);
    }, 150);
}

/* ── FFZ Search (remote) ──────────────────────────────────────── */
async function searchFFZEmotes(query) {
    if (!query || query.length < 2) return;
    const { grid } = _getPickerEls(_emotePickerTarget);
    if (!grid) return;
    grid.innerHTML = '<div class="emote-picker-empty"><span class="ov-mark" data-state="busy" data-size="16" data-tone="ink" aria-hidden="true"></span> Searching FFZ...</div>';

    try {
        const data = await api(`/emotes/search?q=${encodeURIComponent(query)}`);
        const emotes = data.emotes || [];
        if (!emotes.length) {
            grid.innerHTML = '<div class="emote-picker-empty">No FFZ emotes found</div>';
            return;
        }
        grid.innerHTML = emotes.map(e => {
            const cls = e.animated ? 'emote-picker-item emote-animated' : 'emote-picker-item';
            return `<div class="${cls}" title="${_escEmote(e.code)}" onclick="insertEmote('${_escEmote(e.code).replace(/'/g, "\\'")}')">
                <img src="${e.url}" alt="${_escEmote(e.code)}" loading="lazy" draggable="false">
            </div>`;
        }).join('');
    } catch {
        grid.innerHTML = '<div class="emote-picker-empty">Search failed</div>';
    }
}

/* ══════════════════════════════════════════════════════════════
   DASHBOARD — Manage My Emotes
   ══════════════════════════════════════════════════════════════ */

async function loadDashEmotes() {
    const container = document.getElementById('dash-emotes-list');
    if (!container) return;

    // Load source preferences
    loadDashEmoteSources();

    try {
        const data = await api('/emotes/mine');
        const emotes = data.emotes || [];
        const count = data.count || 0;
        const max = data.max || 50;

        const countEl = document.getElementById('dash-emote-count');
        if (countEl) countEl.textContent = `${count} / ${max}`;

        if (!emotes.length) {
            container.innerHTML = '<p class="muted">No custom emotes yet. Upload your first emote!</p>';
            return;
        }

        container.innerHTML = emotes.map(e => `
            <div class="dash-emote-item">
                <img src="${e.url}" alt="${_escEmote(e.code)}" class="${e.animated ? 'emote-animated' : ''}">
                <span class="dash-emote-code">${_escEmote(e.code)}</span>
                ${e.is_global ? '<span class="badge badge-accent">Global</span>' : ''}
                <button class="btn btn-small btn-danger" onclick="deleteDashEmote(${e.id})">
                    <i class="fa-solid fa-trash"></i>
                </button>
            </div>
        `).join('');
    } catch {
        container.innerHTML = '<p class="muted">Failed to load emotes</p>';
    }
}

async function loadDashEmoteSources() {
    try {
        const data = await api('/emotes/sources');
        const src = data.sources || {};
        const ids = { defaults: 'emote-src-defaults', custom: 'emote-src-custom', ffz: 'emote-src-ffz', bttv: 'emote-src-bttv', '7tv': 'emote-src-7tv' };
        for (const [key, elId] of Object.entries(ids)) {
            const el = document.getElementById(elId);
            if (el) el.checked = src[key] !== false;
        }
    } catch { /* silent */ }
}

async function saveEmoteSources() {
    const sources = {
        defaults: document.getElementById('emote-src-defaults')?.checked ?? true,
        custom:   document.getElementById('emote-src-custom')?.checked ?? true,
        ffz:      document.getElementById('emote-src-ffz')?.checked ?? true,
        bttv:     document.getElementById('emote-src-bttv')?.checked ?? true,
        '7tv':    document.getElementById('emote-src-7tv')?.checked ?? true,
    };
    try {
        await api('/emotes/sources', { method: 'PUT', body: sources });
        toast('Emote sources saved', 'success');
    } catch (e) {
        toast(e.message || 'Failed to save', 'error');
    }
}

async function uploadDashEmote() {
    const codeInput = document.getElementById('emote-upload-code');
    const fileInput = document.getElementById('emote-upload-file');
    if (!codeInput || !fileInput) return;

    const code = codeInput.value.trim();
    if (!code) return toast('Enter an emote code', 'error');
    if (!fileInput.files.length) return toast('Select an image file', 'error');

    const formData = new FormData();
    formData.append('code', code);
    formData.append('image', fileInput.files[0]);

    try {
        const tok = localStorage.getItem('token');
        const res = await fetch('/api/emotes', {
            method: 'POST',
            headers: { Authorization: `Bearer ${tok}` },
            body: formData,
        });
        const data = await res.json();
        if (!res.ok) throw { message: data.error };
        toast(`Emote "${code}" uploaded!`, 'success');
        codeInput.value = '';
        fileInput.value = '';
        loadDashEmotes();
    } catch (e) {
        toast(e.message || 'Upload failed', 'error');
    }
}

async function deleteDashEmote(id) {
    if (!confirm('Delete this emote?')) return;
    try {
        await api(`/emotes/${id}`, { method: 'DELETE' });
        toast('Emote deleted', 'success');
        loadDashEmotes();
    } catch (e) { toast(e.message, 'error'); }
}

/* ── Closing the picker ───────────────────────────────────────── */
/** Close every emote picker (main / broadcast / offline / global): its ×, a tap outside it, Escape, the phone studio. */
function closeEmotePicker() {
    _emotePickerOpen = false;
    ['emote-picker', 'bc-emote-picker', 'oc-emote-picker', 'gc-emote-picker'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.style.display = 'none';
    });
}
// pointerdown, not click: a phone sends no click for a tap on plain text (chat lines), so the picker stayed open there.
document.addEventListener('pointerdown', (e) => {
    if (!_emotePickerOpen) return;
    const t = e.target && e.target.closest ? e.target : null;
    // Its own button toggles it (the shared box's emote tool, or an old row's): a press there is left to that button.
    if (t && (t.closest('.emote-picker') || t.closest('.emote-picker-btn') || t.closest('.ovc-t-emote'))) return;
    closeEmotePicker();
}, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && _emotePickerOpen) closeEmotePicker(); });

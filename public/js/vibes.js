/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Live — Vibes (Virtual Currency UI)
   Bit-style: integer bucks. 100 Vibes = $1.00 streamer cashout.
   ═══════════════════════════════════════════════════════════════ */

/* ── Channel subscriptions ─────────────────────────────────── */
function openvibeSubscribeModal(username, displayName) {
    return `
        <h3><i class="fa-solid fa-star"></i> Subscribe to ${escHb(displayName || username || 'this channel')}</h3>
        <p class="muted" id="sub-price-line" style="margin-bottom:16px">Monthly channel subscription.</p>
        <div id="subscribe-options" data-streamer="${escHb(username || '')}">
            <p class="muted" style="font-size:0.85rem;text-align:center"><span class="ov-mark" data-state="busy" data-size="16" data-tone="ink" aria-hidden="true"></span> Loading…</p>
        </div>`;
}

const PAYMENTS_UNKNOWN = { unknown: true, title: 'We can’t check payments right now', message: 'Nothing is for sale until we can. Try again in a few minutes.' };
/** The words in place of what sells, or null while Billing says payments are open. No answer is not a yes. */
const _paymentsClosed = (cfg) => { const p = cfg && cfg.payments; return p && p.open === true ? null : p && p.title ? p : PAYMENTS_UNKNOWN; };

/**
 * Billing takes no payments for now (/payments/config `payments`): its own words, in place of what sells, with the
 * ways to pay struck out and the two things a person can do meanwhile; only the words when nobody can say (`unknown`).
 * Styles: css/features/money.css.
 */
function _paymentsClosedNote(p) {
    const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; };
    const icon = (name) => { const i = el('i'); i.dataset.ovIcon = name; i.setAttribute('aria-hidden', 'true'); return i; };
    const box = el('section', 'payments-closed');
    const badge = el('span', 'payments-closed-badge'); badge.append(icon(p.unknown ? 'clock' : 'hammer'));
    if (p.unknown) { box.append(badge, el('h4', '', p.title), el('p', '', p.message)); return box; }
    const off = el('ul', 'payments-closed-off'); off.setAttribute('aria-label', 'Switched off');
    for (const [name, label] of [['card', 'Cards'], ['wallet', 'PayPal'], ['coin', 'Crypto']]) {
        const li = el('li'); li.append(icon(name), el('span', '', label)); off.append(li);
    }
    const go = el('div', 'payments-closed-go');
    for (const [name, label, href] of [['code', 'Read the code', 'https://github.com/OpenVibers'], ['bug', 'Report a bug', 'https://openvibe.help']]) {
        const a = el('a'); a.href = href; a.target = '_blank'; a.rel = 'noopener'; a.append(icon(name), el('span', '', label)); go.append(a);
    }
    box.append(badge, el('h4', '', p.title), el('p', '', p.message), off, go);
    if (p.note) box.append(el('small', '', p.note));
    return box;
}

/** $5, $5.50: whole dollars without the cents. */
const _usd = (n) => `$${Number(n).toFixed(2).replace(/\.00$/, '')}`;

async function _initSubscribe() {
    const box = document.getElementById('subscribe-options');
    if (!box) return;
    // The heading and the options belong to this dialog: both are taken before the wait, and nothing is written once
    // the dialog was replaced (a reply for the channel opened before must not price the one open now).
    const priceLine = document.getElementById('sub-price-line');
    const username = box.dataset.streamer;
    let cfg, info;
    // The config only says what can be bought: without it a membership someone has still shows, and nothing is for sale.
    try { [cfg, info] = await Promise.all([api('/payments/config').catch(() => ({})), api(`/payments/channel/${encodeURIComponent(username)}`)]); }
    catch { if (box.isConnected) box.innerHTML = '<p class="muted">Subscriptions unavailable.</p>'; return; }
    if (!box.isConnected) return;
    box.dataset.subject = info.subject_id || '';
    const closed = _paymentsClosed(cfg);
    if (priceLine) priceLine.hidden = !!closed && !info.subscribed;   // no price beside "not taking your money"
    // Only a price Billing confirmed can be bought: it is the price Billing charges. The site's fallback stays visible.
    const confirmedCents = info.priceConfirmed && Number(info.priceCents) > 0 ? Number(info.priceCents) : 0;
    box.dataset.priceCents = confirmedCents ? String(confirmedCents) : '';
    // An archived tier 1 is not for sale (Billing refuses it): no price at all, rather than the fallback.
    // A member pays their own membership's price (Billing renews at it): that one, when Billing named it. Otherwise the
    // channel's price is only the price for new members, and a price Billing did not confirm is marked, member or not.
    const memberCents = info.subscribed && Number(info.memberPriceCents) > 0 ? Number(info.memberPriceCents) : 0;
    const channelPrice = `${_usd(info.priceUsd || cfg.subPriceUsd || 5)}/month`;
    const priceText = memberCents ? `${_usd(memberCents / 100)}/month (your membership)`
        : info.notSold ? 'Memberships not sold right now'
            : `${channelPrice}${!confirmedCents ? ' (not confirmed)' : info.subscribed ? ' for new members' : ''}`;
    if (priceLine) priceLine.textContent = `${priceText} · ${info.subscriberCount || 0} subscriber${info.subscriberCount === 1 ? '' : 's'}`;
    if (info.subscribed) { box.innerHTML = '<p style="text-align:center;color:#53fc18"><i class="fa-solid fa-circle-check"></i> You’re subscribed!</p>'; if (!closed && typeof _appendTiers === 'function') _appendTiers(box, username); return; }
    const pc = info.powerchat || {};
    const price = confirmedCents / 100;
    const anyPowerchat = !!(pc.direct || pc.site);
    if (!cfg.enabled && !anyPowerchat && !closed) { box.innerHTML = '<p class="muted" style="text-align:center">Subscriptions aren’t available right now.</p>'; return; }
    if (!closed && !confirmedCents) {
        box.innerHTML = info.notSold
            ? '<p class="muted" style="text-align:center">This channel doesn’t sell memberships right now.</p>'
            : '<p class="muted" style="text-align:center">This channel’s price couldn’t be confirmed right now, so subscribing is paused. Try again in a moment.</p>';
        if (typeof _appendTiers === 'function') _appendTiers(box, username);
        return;
    }
    let html = '';
    const name = (typeof esc === 'function' ? esc(username) : String(username || ''));
    if (!closed && cfg.paymentsMaster && cfg.providers && cfg.providers.stripe) {
        html += `<button class="btn btn-lg btn-primary" style="width:100%;margin-top:8px;justify-content:center" onclick="doSubscribe('${username}','stripe')"><i class="fa-solid fa-credit-card"></i> Subscribe with Card — $${price.toFixed(2).replace(/\.00$/, '')}/mo (auto-renews)</button>`;
    }
    // PowerChat — the streamer's own page first (100% to them, no fee); OpenVibe's
    // account as the fallback/alternative with a small platform fee on top.
    if (!closed && pc.direct) {
        html += `<button class="btn btn-lg" style="width:100%;margin-top:8px;justify-content:center;background:#8b5cf6;color:#fff;border:none" onclick="doSubscribe('${username}','powerchat')"><i class="fa-solid fa-bolt"></i> Subscribe via ${name}’s PowerChat — $${price.toFixed(2)}</button>
            <div class="muted" style="font-size:0.78rem;text-align:center;margin-top:4px"><i class="fa-solid fa-star" style="color:#f59e0b"></i> Recommended — no fee, the money goes straight to ${name}.</div>`;
    }
    box.dataset.siteTotalCents = '';
    if (!closed && pc.site) {
        const total = Number(pc.siteTotalUsd || price);
        box.dataset.siteTotalCents = String(Math.round(total * 100));   // what this button says is paid, sent with it
        html += `<button class="btn btn-lg" style="width:100%;margin-top:8px;justify-content:center;background:${pc.direct ? 'var(--bg-tertiary)' : '#8b5cf6'};color:${pc.direct ? 'var(--text-primary)' : '#fff'};border:1px solid var(--border)" onclick="doSubscribe('${username}','powerchat_site')"><i class="fa-solid fa-bolt"></i> Subscribe via OpenVibe’s PowerChat — $${total.toFixed(2)}</button>
            <div class="muted" style="font-size:0.78rem;text-align:center;margin-top:4px">Includes a ${Number(pc.feePct || 0)}% platform fee${pc.direct ? ` — subscribe through ${name}’s own PowerChat above to avoid it` : ''}.</div>`;
    }
    // Payments closed: Vibes cannot be bought, so this is only for someone who has enough of them, at Billing's rate.
    const bal = closed && currentUser ? await api('/funds/balance').catch(() => null) : null;
    const rate = Number(cfg.vibesPerUsd) || 0, inVibes = Math.round(confirmedCents * (rate || 100) / 100);
    box.dataset.priceUnits = rate ? String(inVibes) : '';   // what the Vibes button says, sent with it: that many leave the balance, or none
    if (closed && !(confirmedCents && bal && Number(bal.balance) >= inVibes)) {
        box.replaceChildren(_paymentsClosedNote(closed));   // OpenVibe.VIP's tiers are joined with the same money: not offered either
        return;
    }
    if (rate) {   // the units a wallet shows (500 of them read as 5.00 Vibes), also when only this balance could say
        await window.ovVibes.ready();
        window.ovVibes.learn(bal && bal.scale);
    }
    const count = rate && window.ovVibes.known ? ` (${vibesText(inVibes)} Vibes)` : '';   // no scale known, no count: 500 units are never "500 Vibes" beside a wallet's 5.00
    html += `<button class="btn btn-lg" style="width:100%;margin-top:8px;justify-content:center;background:var(--accent);color:#111;border:none" onclick="doSubscribe('${username}','bucks')"><i class="fa-solid fa-coins"></i> Subscribe with Vibes: ${_usd(price)} a month${count}</button>`;   // the button names what it takes: closed, no other line does
    // Non-card methods can't be re-charged by the processor, so renewal draws from the
    // Vibes balance — this toggle covers the Vibes and PowerChat buttons.
    html += `<label style="display:flex;align-items:center;gap:8px;margin-top:12px;font-size:0.85rem;cursor:pointer">
        <input type="checkbox" id="sub-auto-renew" checked style="width:16px;height:16px;cursor:pointer">
        Auto-renew monthly from my Vibes balance${closed ? '' : ' (Vibes/PowerChat)'}
    </label>`;
    box.innerHTML = html;
    if (closed) box.prepend(_paymentsClosedNote(closed));   // Vibes someone already has still subscribe
    if (!closed && typeof _appendTiers === 'function') _appendTiers(box, username);   // channel-support.js (channel pages)
}

async function doSubscribe(username, provider) {
    if (!currentUser) return showModal('login');
    // One purchase at a time: a second click while one is on its way does nothing (each would be a debit of its own).
    if (_subscribeInFlight) return;
    const autoRenew = !!document.getElementById('sub-auto-renew')?.checked;
    _subscribeInFlight = true;
    try {
        const box = document.getElementById('subscribe-options');
        if (box?.dataset.streamer !== username) return;
        // The price this dialog showed; the server refuses it unless it is still what Billing charges.
        const priceCents = Number(box.dataset.priceCents) || 0;
        if (!priceCents) return toast('This channel’s price couldn’t be confirmed. Try again in a moment.', 'error');
        // And the total its button showed: the site's PowerChat adds a fee, every other way is the price itself.
        const totalCents = provider === 'powerchat_site' ? Number(box.dataset.siteTotalCents) || 0 : priceCents;
        if (!totalCents) return toast('This way to pay isn’t available right now.', 'error');
        const body = { provider, streamer: username, subject_id: box.dataset.subject || undefined, auto_renew: autoRenew, price_cents: priceCents, total_cents: totalCents,
            ...(provider === 'bucks' && Number(box.dataset.priceUnits) > 0 ? { price_units: Number(box.dataset.priceUnits) } : {}) };
        // One Idempotency-Key per purchase: pressing again after an unanswered request sends the same key, so Billing
        // applies it at most once; any other purchase (another channel, price or way to pay) gets a key of its own.
        const sig = JSON.stringify(body);
        if (!_subscribeAttempt || _subscribeAttempt.sig !== sig) _subscribeAttempt = { sig, key: _newRequestKey('subscribe') };
        const data = await api('/payments/subscribe', { method: 'POST', headers: { 'Idempotency-Key': _subscribeAttempt.key }, body });
        _subscribeAttempt = null;
        if (data.powerchat && data.url) {
            window.open(data.url, '_blank', 'noopener');
            toast(data.note || 'Complete your tip on PowerChat — your subscription activates automatically once it confirms.', 'success');
            closeModal();
            return;
        }
        if (data.url) { window.location.href = data.url; return; }
        if (data.ok) { toast(data.debit_mismatch ? data.note : 'Subscribed! 🎉', data.debit_mismatch ? 'warning' : 'success'); window.OpenVibeNavbar.refreshWallet(); closeModal(); }
    } catch (e) {
        // A refusal ends this purchase; no answer, or a 5xx, may have charged it: keep the key for the retry.
        if (e && e.status >= 400 && e.status < 500) _subscribeAttempt = null;
        toast(e.message || 'Subscription failed', 'error');
        if (e && e.data && (e.data.price_changed || e.data.not_sold || e.data.route_unavailable)) _initSubscribe();   // show what Billing sells now
    } finally {
        _subscribeInFlight = false;
    }
}
let _subscribeInFlight = false;
let _subscribeAttempt = null;

function showSubscribeModal(username, displayName) {
    const content = document.getElementById('modal-content');
    content.innerHTML = openvibeSubscribeModal(username, displayName);
    document.getElementById('modal-overlay').classList.add('show');
    _initSubscribe();
}

function openSubscribeForCurrentStream() {
    const d = (typeof currentStreamData !== 'undefined' && currentStreamData) || {};
    // Blank or whitespace-only values are missing: they never name or pick the channel.
    const clean = (v) => (v != null && String(v).trim()) || null;
    const owner = clean(d.username) || clean(d.user_username) || clean(d.streamer_username) || clean(d.channel_username) || clean(d.owner_username);
    const username = owner
        // Offline channel page / popout chat — the channel identity lives here instead.
        || (typeof currentChannelUsername !== 'undefined' && clean(currentChannelUsername))
        || (typeof chatChannel !== 'undefined' && clean(chatChannel)) || null;
    if (!username) return toast('No channel selected', 'error');
    // The heading names the channel the box pays (data-streamer): the stream's display name only when the handle came
    // from that stream, else the open channel's for that same handle (app-channel.js; not loaded in the pop-out chat).
    const displayName = (owner && clean(d.display_name))
        || (typeof channelDisplayNameFor === 'function' ? clean(channelDisplayNameFor(username)) : null);
    showSubscribeModal(username, displayName);
}

/**
 * Generate Donate modal HTML.
 */
function openvibeBucksDonateModal() {
    return `
        <h3><i class="fa-solid fa-gift"></i> Donate Vibes</h3>
        <p class="muted" style="margin-bottom:16px">Support this streamer!</p>

        <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-bottom:12px">
            ${[100, 250, 500, 1000, 2500, 5000].map((u) => `<button class="btn btn-outline" data-vibes-units="${u}" onclick="setDonateAmount(${u})">${vibesText(u)} Vibes</button>`).join('\n            ')}
        </div>

        <div class="form-group">
            <label>Amount (Vibes)</label>
            <input type="number" id="modal-donate-amount" class="form-input" placeholder="e.g. ${vibesText(500)}" min="${window.ovVibes.scale === 2 ? '0.01' : '1'}" step="${window.ovVibes.scale === 2 ? '0.01' : '1'}" inputmode="decimal">
        </div>
        <div class="form-group">
            <label>Message (optional)</label>
            <input type="text" id="modal-donate-message" class="form-input" placeholder="Say something nice..." maxlength="200">
        </div>

        <div class="form-group" id="donate-goal-wrap" style="display:none">
            <label>Put it toward a goal</label>
            <select id="modal-donate-goal" class="form-input"></select>
            <div class="muted" style="font-size:0.75rem;margin-top:3px">Applies to Vibes donations AND PowerChat tips.</div>
        </div>

        <div class="muted" id="donate-balance-line" style="font-size:0.82rem;margin:2px 0 6px"></div>
        <button class="btn btn-primary btn-lg" id="modal-donate-send" onclick="doDonate()" style="width:100%;margin-top:4px">
            <i class="fa-solid fa-coins"></i> Donate Vibes
        </button>
        <button class="btn btn-outline" id="modal-donate-buy" onclick="_openWalletFromDonate(this)" style="display:none;width:100%;margin-top:8px">
            <i class="fa-solid fa-cart-plus"></i> Buy Vibes
        </button>
        <!-- Only shown when THIS streamer has their own PowerChat (money goes to them
             directly, no Vibes involved). Populated by _initDonatePowerchat. -->
        <div id="donate-powerchat-direct" style="display:none">
            <div class="muted" style="text-align:center;font-size:0.75rem;margin:10px 0 4px">— or skip Vibes entirely —</div>
            <button class="btn btn-lg" onclick="doPowerchatTip()" style="width:100%;background:#8b5cf6;color:#fff;border:none">
                <i class="fa-solid fa-bolt"></i> Tip real money via PowerChat
            </button>
        </div>
        <div id="donate-elsewhere"></div>`;
}

// Donate modal boot: balance-first, but NEVER at the cost of the direct route.
//  - Balance ≥ 1: normal Vibes donate form (+ the direct-PowerChat option when the
//    streamer has their own PowerChat).
//  - Balance 0 + streamer HAS PowerChat: stay here and offer BOTH — tip them
//    directly (no Vibes needed) or go buy Vibes first.
//  - Balance 0 + no direct route: straight to Buy Vibes (any channel, all rails).
async function _initDonateModal() {
    // The replies below belong to this Donate dialog: one that comes back after it closed, was replaced (Sign Up) or was
    // opened again opens nothing and paints nothing (12-21 review of #1674: a late zero balance opened the Wallet over the
    // page, or wrote over a reopened Donate's newer balance)
    const shown = typeof ovDialogToken === 'function' ? ovDialogToken() : null;
    const mine = document.getElementById('modal-donate-send'), overlay = document.getElementById('modal-overlay');
    const current = () => (typeof ovDialogIsCurrent !== 'function' || ovDialogIsCurrent(shown))
        && !!mine && mine.isConnected && !(overlay && !overlay.classList.contains('show'));
    window.ovVibes.ready().then(() => { if (current()) _paintDonateScale(); });
    const streamerId = _donateStreamerId();
    const [reply, directAvailable, closed] = await Promise.all([
        // the scale goes in the moment the balance answers, for the Donate open now only: a typed amount is worth what the
        // balance says even while the optional PowerChat lookup is still out (12-22 review on 8327841d: boot scale 0, the
        // balance's 2, the lookup pending, a typed 5 sent 5 units where main sent 500)
        currentUser ? api('/funds/balance').then((d) => { if (d && current()) { _learnVibesScale(d); _paintDonateScale(); } return d; }).catch(() => null) : null,
        streamerId
            ? api(`/powerchat/donate-link?streamer_id=${streamerId}`).then(d => !!(d && d.mode === 'direct')).catch(() => false)
            : Promise.resolve(false),
        api('/payments/config').catch(() => null).then(_paymentsClosed),
    ]);
    // 12-21 review on cfd201fb: the reply's scale is the page's one currency (what doDonate turns a typed amount into),
    // so a reply for a Donate that is gone changes nothing at all: checked first, then scale and balance go in together
    if (!current()) return;
    const box = document.getElementById('donate-powerchat-direct');
    const buy = document.getElementById('modal-donate-buy');
    if (closed && buy) buy.replaceWith(_paymentsClosedNote(closed));
    else if (buy) buy.style.display = '';   // only once Billing said that payments are open
    if (box && directAvailable) box.style.display = '';
    if (typeof _appendSupport === 'function') _appendSupport(document.getElementById('donate-elsewhere'), _channelUsername());   // channel-support.js
    const line = document.getElementById('donate-balance-line');
    if (!reply) return; // not logged in / balance unavailable — leave the form as-is
    const bal = Math.round(reply.balance || 0);
    _paintDonateScale();
    if (line) line.innerHTML = `Your balance: <strong>${vibesText(bal)}</strong> Vibes${bal < 1 && !closed ? ' — <a href="#" onclick="_openWalletFromDonate(this);return false">buy some</a> to donate Vibes' : ''}`;
    if (closed) return;   // nothing to buy: the note says why, and a creator's own PowerChat stays above
    if (bal < 1 && !directAvailable) {
        // 12-21 review of #1674: the reason goes into the Wallet itself (Shared #968's note: shown at its top and read with
        // its name), not a toast or a line left behind the sheet; closed, the Wallet gives focus to "buy some" in the dialog
        _openWalletFromDonate(line && line.querySelector('a'), { note: `Donating needs Vibes. Your balance is ${vibesText(bal)}: add Vibes here, then donate.` });
    } else if (bal < 1 && directAvailable) {
        toast('No Vibes yet — tip this channel directly via PowerChat below, or buy Vibes first. ⚡', 'info');
    }
}

// DIRECT real-money tip — only offered when the streamer has their own PowerChat.
async function doPowerchatTip() {
    const streamerId = _donateStreamerId();
    if (!streamerId) return toast('No streamer selected', 'error');
    try {
        // Carry the donor's goal pick over — it rides in app_purpose and the webhook
        // credits that exact goal when the tip confirms.
        const goalSel = document.getElementById('modal-donate-goal');
        const goalId = goalSel && goalSel.value ? parseInt(goalSel.value, 10) : null;
        const data = await api(`/powerchat/donate-link?streamer_id=${streamerId}${goalId ? `&goal_id=${goalId}` : ''}`);
        if (!data.url) throw new Error('unavailable');
        window.open(data.url, '_blank', 'noopener');
        toast('Complete your tip on PowerChat — it lands in this channel automatically once confirmed. ⚡', 'success');
        closeModal();
    } catch (e) { toast('PowerChat tips aren’t available for this channel.', 'error'); }
}

// The checkout return page broadcasts completion — refresh balances so purchased
// Vibes/subs appear without a manual reload. (Webhook-confirmed server-side; this
// only refreshes the UI.)
try {
    const _pcCheckoutBc = new BroadcastChannel('powerchat-checkout');
    _pcCheckoutBc.onmessage = (e) => {
        if (!e.data || e.data.status !== 'completed') return;
        toast('PowerChat payment received — updating your balance… ⚡', 'success');
        // The webhook usually lands within a couple of seconds of the redirect.
        setTimeout(() => { window.OpenVibeNavbar.refreshWallet(); }, 2500);
    };
} catch { /* BroadcastChannel unsupported — balance updates on next reload */ }

/**
 * The Wallet from the Donate dialog: one of the dialog's own surfaces, so it opens above the dialog (app.js ovOverDialog;
 * nothing else that appears while a dialog is up is lifted over it), and its Close and Escape give focus back to `from`
 * in the dialog, never to the page behind it (12-21 review of #1674).
 */
function _openWalletFromDonate(from, opts) {
    if (typeof window.ovOverDialog !== 'function') return window.OpenVibeNavbar.openWallet(opts);
    // 12-21 review on cfd201fb: the surface is the window THIS call opens, not any Wallet-shaped window: another Wallet
    // already on its way (the #vibes link's, the menu's) is not Donate's and is never lifted in its place, whichever
    // arrives first; and Donate's own Wallet, arriving after Donate closed, was replaced or reopened, is closed
    // 12-21 review on f2cd69d8: better, it never opens at all. The call belongs to the dialog open now; once that dialog
    // is gone the call stops before the Wallet is on the page, in either renderer (the shared window, or ov-wallet.js's
    // own <dialog> where the window cannot load, which is modal and would leave a Sign Up that replaced Donate inert)
    const token = typeof ovDialogToken === 'function' ? ovDialogToken() : null;
    const call = { win: null, stale: () => !!token && typeof ovDialogIsCurrent === 'function' && !ovDialogIsCurrent(token) };
    const open = async () => {
        // 12-22 review on 8327841d: the navbar's own loader sends the page to openvibe.network/wallet when the Wallet's
        // script fails, whoever is waiting; for a Donate that closed, was replaced or reopened meanwhile that is a stale
        // navigation. Live loads the script for Donate's call, so a failure goes to the Donate open now only.
        if (!window.OpenVibeWallet && typeof currentUser !== 'undefined' && currentUser) {
            const loaded = await _loadWalletScript();
            if (call.stale()) return null;
            if (!loaded) { location.assign(_WALLET_PAGE); return null; }
        }
        _hookWalletOpen();
        // the navbar reads the note while it builds its call to OpenVibeWallet.open, so the open that follows is this one
        const tagged = {};
        Object.defineProperty(tagged, 'note', { enumerable: true, get() { _walletCallNow = call; queueMicrotask(() => { if (_walletCallNow === call) _walletCallNow = null; }); return opts && opts.note; } });
        return window.OpenVibeNavbar.openWallet(tagged);
    };
    const isSurface = (n) => !!(call.win && n && n.nodeType === 1
        && (n === call.win || (n.classList.contains('ovw-scrim') && n.nextElementSibling === call.win)));
    // closed the way its own Close closes it (ov-window: the window, its scrim, the Wallet's session, focus to its opener)
    const dismiss = () => {
        const w = call.win;
        const x = w && w.isConnected && !w.classList.contains('is-out') ? w.querySelector('.ovw-x, .ov-wallet-close') : null;
        if (x) x.click();
    };
    return window.ovOverDialog(open, from, isSurface, dismiss);
}
/**
 * The shared Wallet's windows on the page, in the order they were added: in the shared window (ov-window.js,
 * data-ov-window="ov-wallet"), or ov-wallet.js's own modal <dialog> where the window could not load.
 */
function _walletWindows() { return [...document.querySelectorAll('body > .ovw[data-ov-window="ov-wallet"], body > dialog.ov-wallet')]; }
/**
 * In ov-wallet.js's own <dialog> (where ov-window.js cannot load) a Wallet is a modal dialog: one that was open before
 * Donate's mounted sits between Donate and Donate's Wallet, and once Donate's closes it would hold the keyboard and leave
 * Donate inert, so focus went to that competing Wallet (12-22 review on 8327841d). It is closed through its own Close as
 * Donate's arrives: one Wallet at a time, as ov-wallet.js's own open() closes the one before it. A Wallet that opens after
 * Donate's is the one on top: it keeps the keyboard and its Escape (the browser's, on the topmost dialog) closes it.
 */
function _closeOlderNativeWallets(mine) {
    if (!mine || mine.tagName !== 'DIALOG') return;
    _walletWindows().forEach((w) => {
        if (w === mine || w.tagName !== 'DIALOG' || !w.open || !(w.compareDocumentPosition(mine) & Node.DOCUMENT_POSITION_FOLLOWING)) return;
        const x = w.querySelector('.ov-wallet-close');
        if (x) x.click();
    });
}
/** Where the navbar sends someone whose Wallet cannot load (navbar.js openWallet), and so does Donate's call. */
const _WALLET_PAGE = 'https://openvibe.network/wallet';
let _walletLoad = null;
/**
 * The shared Wallet's script and stylesheet, from beside the navbar's (as the navbar loads them), or the one already on
 * its way. Resolves true once window.OpenVibeWallet is there, false when it cannot load; it never navigates.
 */
function _loadWalletScript() {
    if (window.OpenVibeWallet) return Promise.resolve(true);
    if (_walletLoad) return _walletLoad;
    _walletLoad = new Promise((resolve) => {
        const done = (ok) => { _walletLoad = null; resolve(ok && !!window.OpenVibeWallet); };
        const pending = [...document.querySelectorAll('script[src*="/ov-wallet.js"]')].pop();
        if (pending) {   // the navbar's, still loading for another caller: wait for it rather than load it twice
            pending.addEventListener('load', () => done(true), { once: true });
            pending.addEventListener('error', () => done(false), { once: true });
            return;
        }
        const nav = [...document.querySelectorAll('script[src]')].map((x) => /^(https?:\/\/[^?#]*\/)navbar\.js(?:[?#]|$)/.exec(x.src)).find(Boolean);
        const base = nav ? nav[1] : 'https://openvibe.network/shared/';
        const css = document.createElement('link'); css.rel = 'stylesheet'; css.href = base + 'ov-wallet.css';
        const js = document.createElement('script'); js.src = base + 'ov-wallet.js';
        js.onload = () => done(true);
        js.onerror = () => { css.remove(); js.remove(); done(false); };
        document.head.append(css, js);
    });
    return _walletLoad;
}
let _walletCallNow = null;   // the Donate call the navbar is building into OpenVibeWallet.open right now
const _WALLET_STALE = new Error('The Donate dialog that asked for the Wallet is gone');
/**
 * OpenVibeWallet.open, watched for Donate's calls (installed when it loads, or at once if it has): the window a call
 * mounts is there before that call next asks for the sign-in (ov-wallet.js mounts it, then checks who is signed in,
 * in the same run), so the newest Wallet window that was not on the page when the call began is that call's. Every
 * other call is passed straight through.
 */
function _hookWalletOpen() {
    const wrap = (W) => {
        if (!W || typeof W.open !== 'function' || W.open._ovDonate) return W;
        const open = W.open;
        const watched = function (options) {
            const call = _walletCallNow;
            _walletCallNow = null;
            if (!call || !options || typeof options.getToken !== 'function') return open.apply(this, arguments);
            // its Donate went while the Wallet's script loaded: nothing opens (and no other Wallet is closed for it)
            if (call.stale && call.stale()) return Promise.resolve(null);
            const before = new Set(_walletWindows());
            const getToken = options.getToken, note = options.note;
            const asked = Object.assign({}, options, {
                getToken() {
                    if (!call.win) {
                        call.win = _walletWindows().filter((w) => !before.has(w)).pop() || null;
                        if (call.win) _closeOlderNativeWallets(call.win);
                    }
                    return getToken.apply(this, arguments);
                },
            });
            // ov-wallet.js reads the note once its renderer is ready (ov-window.js, loaded cold, or its own <dialog>) and
            // mounts right after, nothing awaited between: a Donate gone by then stops the open there, before anything is
            // on the page, holds focus or makes Sign Up inert (12-21 review on f2cd69d8)
            Object.defineProperty(asked, 'note', { enumerable: true, configurable: true,
                get() { if (call.stale && call.stale()) throw _WALLET_STALE; return note; } });
            return Promise.resolve(open.call(this, asked)).catch((e) => { if (e === _WALLET_STALE) return null; throw e; });
        };
        watched._ovDonate = true;
        W.open = watched;
        return W;
    };
    if (window.OpenVibeWallet) { wrap(window.OpenVibeWallet); return; }
    const d = Object.getOwnPropertyDescriptor(window, 'OpenVibeWallet');
    if (d && (d.get || d.configurable === false)) return;
    let held;
    Object.defineProperty(window, 'OpenVibeWallet', { configurable: true, enumerable: true, get: () => held, set: (v) => { held = wrap(v); } });
}

// Resolve the streamer being viewed (live stream data, else the channel page owner).
function _donateStreamerId() {
    if (typeof currentStreamData !== 'undefined' && currentStreamData && currentStreamData.user_id) return currentStreamData.user_id;
    if (typeof _activeChannelUserId !== 'undefined' && _activeChannelUserId) return _activeChannelUserId;
    return null;
}

// Populate the goal picker when the donate modal opens (called from showModal).
async function _loadDonateGoals() {
    const wrap = document.getElementById('donate-goal-wrap');
    const sel = document.getElementById('modal-donate-goal');
    if (!wrap || !sel) return;
    const streamerId = _donateStreamerId();
    if (!streamerId) { wrap.style.display = 'none'; return; }
    try {
        const data = await api(`/funds/goals/${streamerId}`);
        const goals = (data.goals || []).filter(g => g.is_active);
        if (!goals.length) { wrap.style.display = 'none'; return; }
        sel.innerHTML = `<option value="">General support (no specific goal)</option>` +
            goals.map(g => `<option value="${g.id}">${escHb(g.title)} — ${vibesText(g.current_amount)}/${vibesText(g.target_amount)} Vibes</option>`).join('');
        wrap.style.display = '';
        // Pre-select a goal if the donate modal was opened from a goal popover.
        if (window._pendingDonateGoalId) {
            const pid = String(window._pendingDonateGoalId);
            if ([...sel.options].some(o => o.value === pid)) sel.value = pid;
            window._pendingDonateGoalId = null;
        }
    } catch { wrap.style.display = 'none'; }
}
// Quote-safe, like every other escaper on the site: a textContent/innerHTML round-trip leaves " and ' alone.
function escHb(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'); }

function setDonateAmount(units) {
    document.getElementById('modal-donate-amount').value = window.ovVibes.input(units);
}

// One currency (D13): amounts through the page-wide window.ovVibes (app.js); the balance answer also says the scale.
function _learnVibesScale(d) { if (d) window.ovVibes.learn(d.scale); }
function vibesText(units) { return window.ovVibes.text(units); }
function vibesUnits(typed) { return window.ovVibes.units(typed); }
/** Repaint a donate window drawn before the scale was known. */
function _paintDonateScale() {
    document.querySelectorAll('[data-vibes-units]').forEach((b) => { b.textContent = `${vibesText(Number(b.getAttribute('data-vibes-units')))} Vibes`; });
    const input = document.getElementById('modal-donate-amount');
    if (input) { input.step = input.min = window.ovVibes.scale === 2 ? '0.01' : '1'; input.placeholder = `e.g. ${vibesText(500)}`; }
}

async function doDonate() {
    if (!currentUser) return showModal('login');
    const streamerId = _donateStreamerId();
    if (!streamerId) return toast('No streamer selected', 'error');

    await window.ovVibes.ready();
    const amount = vibesUnits(document.getElementById('modal-donate-amount').value);
    const message = document.getElementById('modal-donate-message').value.trim();
    const goalSel = document.getElementById('modal-donate-goal');
    const goalId = goalSel && goalSel.value ? parseInt(goalSel.value, 10) : null;

    if (!amount || amount < 1) return toast('Enter a valid amount', 'error');
    if (_donateInFlight) return;

    const body = { streamer_id: streamerId, stream_id: (typeof currentStreamId !== 'undefined' ? currentStreamId : null) || null, amount: Math.round(amount), message, goal_id: goalId };
    // One Idempotency-Key per donation: a second click while it is on its way does nothing, and trying the
    // same donation again after an unanswered request reuses the key, so the server sends it at most once.
    const sig = JSON.stringify(body);
    if (!_donateAttempt || _donateAttempt.sig !== sig) _donateAttempt = { sig, key: _newRequestKey() };
    const btn = document.getElementById('modal-donate-send');
    _donateInFlight = true;
    if (btn) btn.disabled = true;
    try {
        await api('/funds/donate', { method: 'POST', headers: { 'Idempotency-Key': _donateAttempt.key }, body });
        _donateAttempt = null;
        toast(`Donated ${vibesText(amount)} Vibes!`, 'success');
        window.OpenVibeNavbar.refreshWallet();
        closeModal();
    } catch (e) {
        // A refusal (no Vibes, bad amount) ends this attempt; no answer, or a 5xx, may have sent it: keep the key.
        if (e && e.status >= 400 && e.status < 500) _donateAttempt = null;
        toast(e.message || 'Donation failed', 'error');
    } finally {
        _donateInFlight = false;
        if (btn) btn.disabled = false;
    }
}
let _donateInFlight = false;
let _donateAttempt = null;
function _newRequestKey(kind = 'donate') {
    if (window.crypto && typeof crypto.randomUUID === 'function') return `${kind}-${crypto.randomUUID()}`;
    return `${kind}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
}

function _cashoutLede() {
    return `Draws from your <strong>cashout balance</strong> (Vibes sent to you). ${vibesText(100)} Vibes = $1.00. Minimum ${vibesText(500)} Vibes ($5.00). Held in escrow until admin approves.`;
}
/** The cashout window learns the scale with the balance and repaints its words and field. */
async function _initCashoutModal() {
    if (!currentUser) return;
    const d = await api('/funds/balance').catch(() => null);
    _learnVibesScale(d);
    const lede = document.getElementById('modal-cashout-lede');
    if (lede) lede.innerHTML = _cashoutLede();
    const input = document.getElementById('modal-cashout-amount');
    if (input) { input.min = window.ovVibes.scale === 2 ? '5' : '500'; input.step = window.ovVibes.scale === 2 ? '0.01' : '100'; input.placeholder = vibesText(500); }
}

/**
 * Generate Cashout modal HTML.
 */
function openvibeBucksCashoutModal() {
    return `
        <h3><i class="fa-solid fa-money-bill-transfer"></i> Cash Out</h3>
        <p class="muted" style="margin-bottom:16px" id="modal-cashout-lede">${_cashoutLede()}</p>

        <div class="form-group">
            <label>Amount (Vibes)</label>
            <input type="number" id="modal-cashout-amount" class="form-input" placeholder="${vibesText(500)}" min="${window.ovVibes.scale === 2 ? '5' : '500'}" step="${window.ovVibes.scale === 2 ? '0.01' : '100'}" inputmode="decimal">
        </div>
        <div class="form-group">
            <label>PayPal Email</label>
            <input type="email" id="modal-cashout-email" class="form-input" placeholder="your@paypal.com">
        </div>
        <div class="form-group" style="text-align:center;padding:8px;background:var(--bg-primary);border-radius:var(--radius)">
            You'll receive: <strong id="modal-cashout-usd">$0.00</strong>
        </div>

        <button class="btn btn-primary btn-lg" onclick="doCashout()" style="width:100%;margin-top:8px">
            <i class="fa-solid fa-money-bill-transfer"></i> Request Cashout
        </button>`;
}

document.addEventListener('input', (e) => {
    if (e.target.id === 'modal-cashout-amount') {
        const units = vibesUnits(e.target.value) || 0;
        const usd = document.getElementById('modal-cashout-usd');
        if (usd) usd.textContent = `$${(units / 100).toFixed(2)}`; // 100 units = $1, at any scale
    }
});

// Back from a hosted checkout: say what came of it, then clean the URL. This file loads after the page, so app.js calls it.
function showCheckoutOutcome() {
    const q = new URLSearchParams(location.search);
    const purchase = q.get('purchase'), sub = q.get('sub');
    if (!purchase && !sub) return;
    if (purchase === 'success' || sub === 'success') {
        toast(sub === 'success' ? 'Subscription active! 🎉' : 'Purchase complete — your Vibes are on the way!', 'success');
        setTimeout(() => window.OpenVibeNavbar.refreshWallet(), 1500);
    } else if (purchase === 'cancel' || sub === 'cancel') {
        toast('Checkout canceled.', 'info');
    } else if (purchase === 'closed') {
        toast('We’re not taking payments right now, on purpose. If your payment did go through, it is credited once the provider confirms it.', 'info');
    } else if (purchase === 'unconfirmed') {
        toast('PayPal hasn’t confirmed that payment yet. If it went through, your Vibes show up on their own; don’t pay again.', 'warning');
    } else if (purchase === 'error') {
        toast('That payment didn’t go through.', 'error');
    }
    q.delete('purchase'); q.delete('sub');
    history.replaceState(null, '', location.pathname + (q.toString() ? '?' + q.toString() : ''));
}

async function doCashout() {
    if (!currentUser) return showModal('login');
    await window.ovVibes.ready();
    const amount = vibesUnits(document.getElementById('modal-cashout-amount').value);
    const paypalEmail = document.getElementById('modal-cashout-email').value.trim();

    if (!amount || amount < 500) return toast(`Minimum cashout is ${vibesText(500)} Vibes ($5.00)`, 'error');
    if (!paypalEmail) return toast('PayPal email required', 'error');

    try {
        await api('/funds/cashout', {
            method: 'POST',
            body: { amount: Math.round(amount), paypalEmail }
        });
        toast('Cashout requested! Awaiting admin approval.', 'success');
        window.OpenVibeNavbar.refreshWallet();
        closeModal();
    } catch (e) { toast(e.message || 'Cashout failed', 'error'); }
}

// openvibe.live/#vibes opens the shared Wallet from js/app.js (openVibesLink), once the sign-in is known (12-08).

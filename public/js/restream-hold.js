/* The stream that never drops, in the Restream tab (server/openre/live-feed.js release; GET /api/restream/hold). While
 * OBS is away and OpenRestream holds the slot's session on its card, one line above the places says how long the places
 * keep showing "Back in a moment", with End now beside it, which ends it on every place at once. Nothing is drawn
 * otherwise. Asked again every 30 s while the panel is on screen, held or not, so a loss after the panel opened gets its
 * line, the minutes count down and the line goes when the stream is back or the hold is over; asked at once when the
 * Restreams fold is opened or the page comes back into view. Built with DOM nodes only.
 */
(function () {
    'use strict';
    const hold = { show, POLL_MS: 30000 };   // tests shorten POLL_MS
    const timers = new WeakMap();   // container → its next look
    const asked = new WeakMap();    // container → the number of its latest read: an older answer draws nothing
    const last = new WeakMap();     // container → the slot and isCurrent of its latest show: what a fold opened asks again
    const wired = new WeakSet();    // containers whose fold and page visibility ask again
    const say = (msg, kind) => (typeof toast === 'function' ? toast(msg, kind) : null);
    const minutes = (n) => `${n} more ${n === 1 ? 'minute' : 'minutes'}`;

    // On screen: the page is in view and the fold around the places (the Restreams <details>) is open.
    const visible = (container) => {
        if (document.hidden) return false;
        const fold = container.closest('details');
        return !fold || fold.open;
    };

    function again(container) {
        const l = last.get(container);
        if (l && container.isConnected && l.isCurrent()) show(container, l.slotId, { isCurrent: l.isCurrent });
    }

    function wire(container) {
        if (wired.has(container)) return;
        wired.add(container);
        const fold = container.closest('details');
        if (fold) fold.addEventListener('toggle', () => { if (fold.open) again(container); });
        const onView = () => {
            if (!container.isConnected) return document.removeEventListener('visibilitychange', onView);
            if (!document.hidden) again(container);
        };
        document.addEventListener('visibilitychange', onView);
    }

    function later(container, slotId, isCurrent) {
        clearTimeout(timers.get(container));
        timers.set(container, setTimeout(() => {
            if (!container.isConnected || !isCurrent()) return;   // another slot, or the panel went: no more looks
            if (visible(container)) show(container, slotId, { isCurrent });
            else later(container, slotId, isCurrent);   // out of view: no read now, the fold's toggle asks at once
        }, hold.POLL_MS));
    }

    async function show(container, slotId, { isCurrent = () => true } = {}) {
        if (!container || !container.parentElement) return;
        clearTimeout(timers.get(container));
        last.set(container, { slotId, isCurrent });
        wire(container);
        const mine = (asked.get(container) || 0) + 1;
        asked.set(container, mine);
        let h = null;
        try { h = await api(`/restream/hold?managed_stream_id=${encodeURIComponent(slotId)}`); } catch { h = null; }
        if (asked.get(container) !== mine || !isCurrent() || !container.isConnected) return;
        draw(container, slotId, h, isCurrent);
        later(container, slotId, isCurrent);   // held or not: OBS may be lost while the panel is open
    }

    function draw(container, slotId, h, isCurrent) {
        const parent = container.parentElement;
        const old = parent && parent.querySelector(':scope > .rs-hold');
        if (!h || !h.held) { if (old) old.remove(); return; }
        const text = document.createElement('span');
        text.className = 'rs-hold-text';
        // The minutes unread there (OpenRestream slow): the line still says it, without a number.
        text.textContent = h.minutes_left ? `Your places show "Back in a moment" for up to ${minutes(h.minutes_left)}` : 'Your places show "Back in a moment" for now';
        const end = document.createElement('button');
        end.type = 'button';
        end.className = 'btn btn-small btn-outline';
        end.textContent = 'End now';
        end.addEventListener('click', async () => {
            end.disabled = true;
            try {
                const r = await api('/restream/hold/end', { method: 'POST', body: { managed_stream_id: slotId } });
                clearTimeout(timers.get(container));
                row.remove();
                // ended false: nothing was held any more (OBS came back, or it ended there): no "Ended" for a running stream.
                if (r && r.ended === true) say('Ended on your places.', 'success');
                else say('Nothing was held any more: your stream is back or already ended.', 'info');
            } catch (e) {
                end.disabled = false;
                say((e && e.message) || 'Could not end it right now', 'error');
            }
            if (isCurrent()) show(container, slotId, { isCurrent });
        });
        const row = document.createElement('p');
        row.className = 'rs-hold';
        row.setAttribute('role', 'status');
        row.append(text, end);
        if (old) old.replaceWith(row);
        else (parent.querySelector(':scope > .rs-where') || parent.querySelector(':scope > .bc-ws-restream-places') || container).before(row);
    }

    window.ovRestreamHold = hold;
})();

/* The stream that never drops, in the Restream tab (server/openre/live-feed.js release; GET /api/restream/hold). While
 * OBS is away and OpenRestream holds the slot's session on its card, one line above the places says how long the places
 * keep showing "Back in a moment", with End now beside it, which ends it on every place at once. Nothing is drawn
 * otherwise. Asked again every 30 s while the line is there, so the minutes count down and the line goes when the
 * stream is back or the hold is over. Built with DOM nodes only.
 */
(function () {
    'use strict';
    const POLL_MS = 30000;
    const timers = new WeakMap();   // container → its next look
    const asked = new WeakMap();    // container → the number of its latest read: an older answer draws nothing
    const say = (msg, kind) => (typeof toast === 'function' ? toast(msg, kind) : null);
    const minutes = (n) => `${n} more ${n === 1 ? 'minute' : 'minutes'}`;

    async function show(container, slotId, { isCurrent = () => true } = {}) {
        if (!container || !container.parentElement) return;
        clearTimeout(timers.get(container));
        const mine = (asked.get(container) || 0) + 1;
        asked.set(container, mine);
        let h = null;
        try { h = await api(`/restream/hold?managed_stream_id=${encodeURIComponent(slotId)}`); } catch { h = null; }
        if (asked.get(container) !== mine || !isCurrent() || !container.isConnected) return;
        draw(container, slotId, h, isCurrent);
        if (h && h.held) timers.set(container, setTimeout(() => show(container, slotId, { isCurrent }), POLL_MS));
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
                await api('/restream/hold/end', { method: 'POST', body: { managed_stream_id: slotId } });
                clearTimeout(timers.get(container));
                row.remove();
                say('Ended on your places.', 'success');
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

    window.ovRestreamHold = { show, POLL_MS };
})();

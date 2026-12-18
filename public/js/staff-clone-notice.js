/* A private Live account notice. Not a Network bell, external alert, or public announcement. */
(() => {
    'use strict';
    const path = '/api/ai-viewers/clone-notice';
    const sessionKeys = new Set(['token', 'ov_token', 'openvibe_active_account', 'ov_live_session_epoch']);
    let active = null;
    let expected = '';
    let parked = false;
    let storageRefreshQueued = false;

    function clear() {
        // Discard the old DOM and abort the request even if the browser is about to freeze this page.
        active?.abort();
        active = null;
        document.getElementById('live-staff-clone-notice')?.remove();
    }

    function foreground() {
        // A second, separately focused window may still leave this document visible.
        return !parked && !document.hidden && document.hasFocus();
    }

    function sync(userId) {
        clear();
        expected = String(userId || '');
        return revalidate();
    }

    async function revalidate() {
        // The visible/focus/pageshow events can arrive together. Only revalidate once per return.
        const mount = document.getElementById('app');
        if (active || !foreground() || !mount || !/^[1-9][0-9]*$/.test(expected)) return;
        const controller = new AbortController();
        active = controller;
        const options = {
            credentials: 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store',
            signal: controller.signal, headers: { 'X-OV-Expected-Account': expected },
        };
        try {
            const response = await fetch(path, options);
            if (!response.ok) return;
            const body = await response.json();
            if (active !== controller || controller.signal.aborted || !foreground() || !body.notice?.id) return;

            if (!document.getElementById('live-staff-clone-notice-style')) {
                const styles = document.createElement('link');
                styles.id = 'live-staff-clone-notice-style';
                styles.rel = 'stylesheet';
                styles.href = '/css/staff-clone-notice.css';
                document.head.append(styles);
            }
            const box = document.createElement('aside');
            box.id = 'live-staff-clone-notice';
            box.className = 'container';
            box.setAttribute('aria-label', 'Private account notice');
            const label = document.createElement('p');
            label.setAttribute('role', 'status');
            label.textContent = 'OpenVibe.Live staff created an AI chat viewer based on your chat activity across channels. This notice is only for your account.';
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'btn btn-outline btn-sm';
            button.textContent = 'Dismiss';
            button.addEventListener('click', async () => {
                if (active !== controller || controller.signal.aborted || !foreground()) return;
                button.disabled = true;
                try {
                    const result = await fetch(path + '/dismiss', {
                        ...options, method: 'POST',
                        headers: { ...options.headers, 'Content-Type': 'application/json' },
                        body: JSON.stringify({ id: body.notice.id }),
                    });
                    if (!result.ok) throw new Error('dismiss failed');
                    box.remove();
                } catch {
                    if (active !== controller || controller.signal.aborted) return;
                    button.disabled = false;
                    button.textContent = 'Try dismissing again';
                }
            });
            box.append(label, button);
            mount.insertBefore(box, mount.querySelector(':scope > .page'));
        } catch { /* No notice on unavailable, expired session, or an account switch. */ }
    }

    document.addEventListener('visibilitychange', () => {
        if (document.hidden) clear();
        else revalidate();
    });
    window.addEventListener('storage', event => {
        // Other Live tabs can finish signing in without taking this tab's focus.
        // Keys (including clear()) are invalidation only. Never read either stored value.
        if (event.key !== null && !sessionKeys.has(event.key)) return;
        clear();
        if (storageRefreshQueued || !foreground()) return;
        storageRefreshQueued = true;
        requestAnimationFrame(() => {
            storageRefreshQueued = false;
            revalidate();
        });
    });
    window.addEventListener('blur', clear);
    window.addEventListener('focus', revalidate);
    window.addEventListener('pagehide', () => { parked = true; clear(); });
    window.addEventListener('pageshow', event => {
        if (!event.persisted) return;
        parked = false;
        revalidate();
    });

    window.LiveStaffCloneNotice = { sync };
})();

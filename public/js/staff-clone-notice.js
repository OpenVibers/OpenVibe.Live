/* A private Live account notice. Not a Network bell, external alert, or public announcement. */
(() => {
    'use strict';
    const path = '/api/ai-viewers/clone-notice';
    let active = null;

    async function sync(userId) {
        // Cancel the previous account's request AND ignore its response if it already crossed the wire.
        active?.abort();
        const controller = new AbortController();
        active = controller;
        document.getElementById('live-staff-clone-notice')?.remove();
        const mount = document.getElementById('app');
        const expected = String(userId || '');
        if (!mount || !/^[1-9][0-9]*$/.test(expected)) return;
        const options = {
            credentials: 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store',
            signal: controller.signal, headers: { 'X-OV-Expected-Account': expected },
        };
        try {
            const response = await fetch(path, options);
            if (!response.ok) return;
            const body = await response.json();
            if (active !== controller || controller.signal.aborted || !body.notice?.id) return;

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
                if (active !== controller || controller.signal.aborted) return;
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

    window.LiveStaffCloneNotice = { sync };
})();

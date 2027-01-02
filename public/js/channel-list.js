/*
 * A channel's videos, clips, clips taken or pastes (/@name?section=), drawn by the server in #page-channel-list
 * (server/seo/pages.js): whole without this file. Here Follow follows in place (without JavaScript it opens the
 * channel), and a paste's first lines open openvibe-shared's rich preview on hover and keyboard focus
 * (public/js/paste-preview.js, from what the card carries: hovering asks the server nothing).
 */
(function () {
    'use strict';
    const page = document.getElementById('page-channel-list');
    if (!page) return;
    if (typeof activatePrintedPasteCounts === 'function') activatePrintedPasteCounts(page);
    const btn = page.querySelector('.ch-list-follow[data-follow]');
    if (btn) {
        const name = encodeURIComponent(btn.getAttribute('data-follow'));
        const signedIn = () => typeof currentUser !== 'undefined' && !!currentUser;
        const show = (following) => {
            btn.classList.toggle('following', following);
            btn.setAttribute('aria-pressed', String(following));
            btn.querySelector('span').textContent = following ? 'Following' : 'Follow';
        };
        // A signed-in person's follow, from the channel's light read (the one its live poll makes).
        const read = async () => {
            if (!signedIn()) return show(false);
            try { const d = await api(`/streams/channel/${name}?pollOnly=1`); if (d && d.channel) show(!!d.channel.is_following); } catch { /* it stays Follow */ }
        };
        btn.setAttribute('role', 'button');
        btn.setAttribute('aria-pressed', 'false');
        btn.addEventListener('click', async (e) => {
            if (typeof isModifiedLinkClick === 'function' && isModifiedLinkClick(e)) return;
            e.preventDefault();
            if (!signedIn()) return showModal('login');
            try {
                const d = await api(`/streams/channel/${name}/follow`, { method: 'POST', body: {} });
                show(!!d.following);
                toast(d.following ? 'Followed!' : 'Unfollowed', 'info');
            } catch (err) { toast((err && err.message) || 'Could not follow', 'error'); }
        });
        window.addEventListener('openvibe-auth-changed', read);
        read();
    }
    if (window.ov && page.querySelector('[data-ov-preview]')) {
        Promise.all([ov.loadScript('/js/paste-preview.js'), ov.loadScript('/shared/ov-preview.js')]).then(() => {
            if (window.PastePreview) PastePreview.bind(page, typeof ov.url === 'function' ? ov.url('/shared/ov-preview.css') : '/shared/ov-preview.css');
        }, () => { /* the cards stay links */ });
    }
}());

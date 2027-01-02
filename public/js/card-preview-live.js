/**
 * card-preview-live.js — Live's side of the one moving preview every OpenVibe site shares (openvibe-shared
 * ov-card-preview.js, the owner's ask 57: one player and one preview everywhere; it took the place of Live's own
 * card-preview.js on 12-28).
 *
 * Media makes a 6-second, 320 px, muted preview beside each recording's and clip's thumbnail (preview_url MP4 and
 * preview_webm_url); a live row's preview_url is Media's DVR playlist of the recording in progress (HLS). previewAttrs(row)
 * writes the shared attributes on a card (its .stream-card-thumb carries data-ov-preview-box), and the shared navbar
 * loads ov-card-preview.js once such a card is on the page. That file plays it: a mouse resting on the card, keyboard
 * focus, or a finger holding the picture; one at a time, muted; a still under Calm, Off and Data Saver; the picture back
 * when it ends. A live card too (the owner, 2027-01-01: no live stream plays by itself on the home page, "use the
 * thumbnail"): until then each one on screen started a video player while somebody scrolled past it.
 *
 * This file names Live's hls.js for it, and counts a playing preview as a preview view in OpenVibe's two-count store
 * (OpenVibeViews.preview, plan views step 3) from the card's ov:card-preview event.
 */
(function () {
    'use strict';
    if (window.cardPreviewLive) return;
    const HLS_SRC = '/js/vendor/hls-1.7.4.min.js';
    const safe = (u) => typeof u === 'string' && /^(https:\/\/|\/(?!\/))/.test(u) ? u : '';
    const attr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

    /** The data attributes for a row's card (empty when it has no preview). */
    function previewAttrs(row) {
        const src = safe(row && row.preview_url);
        if (!src) return '';
        // A live row: its DVR playlist, for somebody who points at the card or holds it.
        if (/\.m3u8([?#]|$)/i.test(src)) return ` data-ov-preview-hls="${attr(src)}"`;
        const webm = safe(row.preview_webm_url);
        return ` data-ov-preview="${attr(src)}"${webm ? ` data-ov-preview-webm="${attr(webm)}"` : ''}`;
    }

    // Live's hls.js for a live card's playlist: named before ov-card-preview.js loads, or on it when it came first (a
    // paste card's tip can bring it before this file).
    const shared = window.OVCardPreview;
    if (shared && typeof shared.stop === 'function') { if (!shared.hlsSrc) shared.hlsSrc = HLS_SRC; }
    else window.OVCardPreview = Object.assign({}, shared, { hlsSrc: HLS_SRC });

    /** The card's view-store ref (`data-ov-view="service:kind:id"`), or null. */
    function viewRefOf(card) {
        const s = String((card && card.getAttribute && card.getAttribute('data-ov-view')) || '');
        const a = s.indexOf(':');
        const b = a < 0 ? -1 : s.indexOf(':', a + 1);
        if (a <= 0 || b <= a + 1 || b >= s.length - 1) return null;
        const ref = { service: s.slice(0, a), kind: s.slice(a + 1, b), id: s.slice(b + 1) };
        const site = card.getAttribute('data-ov-view-site');
        if (site) ref.site = site;
        const creator = card.getAttribute('data-ov-view-creator');
        if (creator) ref.creator = creator;
        return ref;
    }
    /** Only a looping preview jumping from near its end to near its start wrapped; a seek or HLS reset did not play. */
    function isLoopWrap(video, prev, t) {
        if (!video.loop) return false;
        const dur = Number(video.duration);
        if (!Number.isFinite(dur) || dur <= 0) return false;
        const slack = Math.min(1, Math.max(0.25, dur * 0.2));
        return prev >= dur - slack && t <= slack;
    }

    /** Counts the played seconds of one preview video; returns its end. */
    function count(card, video) {
        const ref = viewRefOf(card);
        if (!ref || !video || typeof video.addEventListener !== 'function') return null;
        const e = { ov: null, last: 0, seeking: false, played: false };
        const now = () => Number(video.currentTime) || 0;
        const open = () => {
            const views = window.OpenVibeViews;
            if (e.ov || !views || typeof views.preview !== 'function') return;
            const dur = Number(video.duration);
            e.ov = views.preview(ref, Number.isFinite(dur) && dur > 0 ? dur : undefined);
            e.last = now();
        };
        let end = null;
        const on = {
            playing: () => { e.played = true; open(); },
            // A seek (also Chromium's own loop, which seeks to zero) moves the playhead without playing: the ambiguous
            // tail before it is left out and the next loop counts its own seconds.
            seeking: () => { e.seeking = true; e.last = now(); },
            seeked: () => { e.seeking = false; e.last = now(); },
            timeupdate: () => {
                if (!e.played) return;   // a frame shown before playing (the still under Calm) never opens a view
                if (!e.ov) { open(); if (!e.ov) return; }   // the view client arrives lazily: attach from here on
                const t = now();
                if (video.seeking || e.seeking) { e.last = t; return; }
                let delta = t - e.last;
                if (delta < 0) delta = isLoopWrap(video, e.last, t) ? t : 0;
                else if (delta > 2) delta = 0;   // a forward seek without seek events, not played time
                e.last = t;
                if (delta > 0) { try { e.ov.tick(delta); } catch { /* counting is optional */ } }
            },
            // The preview ended while its card was off the page (the grid redrawn): no event reaches the document then.
            emptied: () => { if (!video.isConnected) end(); },
        };
        for (const t of Object.keys(on)) video.addEventListener(t, on[t]);
        end = () => {
            for (const t of Object.keys(on)) video.removeEventListener(t, on[t]);
            if (counting.get(card) === end) counting.delete(card);
            if (e.ov) { try { e.ov.stop(); } catch { /* */ } e.ov = null; }
        };
        return end;
    }
    const counting = new Map();   // card → the end of its preview's count
    document.addEventListener('ov:card-preview', (ev) => {
        const card = ev.target;
        const d = ev.detail || {};
        const was = counting.get(card);
        if (was) was();
        const end = d.on ? count(card, d.video) : null;
        if (end) counting.set(card, end);
    });

    window.cardPreviewLive = { previewAttrs };
    window.previewAttrs = previewAttrs;
})();

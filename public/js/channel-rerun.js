/*
 * OpenVibe.Live — a channel on a loop (Always on, LIVE_RERUNS). While the streamer is not live and the channel answer
 * carries `rerun`, the offline screen plays the recording OpenRestream plays again (GET
 * /api/streams/channel/:username/rerun.flv) with a plain "Rerun" chip, the day it was recorded and the rerun's own
 * viewers. Never "LIVE": a rerun is not a live stream. When the feed ends (the rerun ended, or the streamer went live)
 * the page draws its offline screen and checks the channel at once; a feed that fails is not tried again for a minute, the
 * offline screen shows instead. The offline page's status check (app-channel.js _followRerun) starts a rerun that began
 * after the page opened, drops one that is over, and keeps the day of the recording that plays now (update).
 */
(function () {
    'use strict';
    const RETRY_MS = 60 * 1000;
    const failedAt = new Map(); // channel (lower case) → when its feed last failed
    // One channel whatever the spelling (/@Rewinder and /@rewinder are one page): its state is kept under this.
    const nameKey = (username) => String(username || '').toLowerCase();
    let now = null; // { username, key, player, video, box, tags }

    /** "Recorded 20 December 2026" in the viewer's own words for a date, or '' when the day is not known. */
    function recordedLine(at) {
        const d = at ? new Date(at) : null;
        if (!d || Number.isNaN(d.getTime())) return '';
        return `Recorded ${d.toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })}`;
    }
    const watchingLine = (n) => (n > 0 ? `${n} watching the rerun` : '');

    /** The chip and the lines under the picture: "Rerun", the recording's day, the rerun's own viewers. */
    function fillTags(tags, rerun) {
        const chip = document.createElement('span');
        chip.className = 'ch-rerun-chip';
        chip.textContent = 'Rerun';
        const lines = [recordedLine(rerun.recorded_at), watchingLine(Number(rerun.viewers) || 0)].filter(Boolean).map((line) => {
            const s = document.createElement('span');
            s.className = 'ch-rerun-line';
            s.textContent = line;
            return s;
        });
        tags.replaceChildren(chip, ...lines);
    }

    /** Whether this channel's rerun plays on the page now. */
    const playing = (username) => Boolean(now && username && nameKey(now.username) === nameKey(username));
    /** Whether a rerun of this channel may be tried now (its feed did not fail in the last minute). */
    const mayPlay = (username) => Date.now() - (failedAt.get(nameKey(username)) || 0) >= RETRY_MS;

    /** Which rerun an answer names: its slot and when it began (one OpenRestream session; never the session's id). */
    const rerunKey = (rerun) => `${Number(rerun && rerun.managed_stream_id) || ''}|${(rerun && rerun.started_at) || ''}`;

    /**
     * A newer answer about the rerun that plays: the next recording's day, the viewers now. The picture goes on. → false
     * when nothing plays or the answer names another rerun (another slot, or a newer start): its feed is not this one,
     * so the caller starts it again (show) rather than put its lines under this picture.
     */
    function update(username, rerun) {
        if (!playing(username) || !rerun || rerun.rerun !== true || rerunKey(rerun) !== now.key) return false;
        fillTags(now.tags, rerun);
        return true;
    }

    function stop() {
        const p = now;
        now = null;
        if (!p) return;
        try { p.player.pause(); p.player.unload(); p.player.detachMediaElement(); p.player.destroy(); } catch { /* */ }
        try { p.video.removeAttribute('src'); p.video.load(); } catch { /* */ }
        if (p.box && p.box.parentNode) p.box.remove();
    }

    /**
     * Play the rerun in `host` (the offline screen). → true when it plays; false when it may not now (no flv.js, or
     * its feed failed a moment ago), and the caller draws the ordinary offline screen. onGone() once its feed ends.
     */
    function show(host, ch, rerun, onGone) {
        stop();
        const username = ch && ch.username;
        if (!host || !username || !rerun || rerun.rerun !== true) return false;
        if (!mayPlay(username)) return false;
        const box = document.createElement('div');
        box.className = 'ch-rerun';
        const video = document.createElement('video');
        video.className = 'ch-rerun-video';
        video.muted = true; video.autoplay = true; video.controls = true; video.playsInline = true;
        video.setAttribute('aria-label', `Rerun of ${ch.display_name || username}'s stream`);
        const tags = document.createElement('div');
        tags.className = 'ch-rerun-tags';
        fillTags(tags, rerun);
        box.append(video, tags);
        host.replaceChildren(box);
        const mine = { username, key: rerunKey(rerun), player: null, video, box, tags };
        now = mine;
        let gone = false;
        const began = Date.now();
        const end = (failed) => {
            if (gone || now !== mine) return;
            gone = true;
            // A feed that ends at once is taken as failed too, so the page never loads itself in a loop.
            if (failed || Date.now() - began < 10000) failedAt.set(nameKey(username), Date.now());
            stop();
            if (typeof onGone === 'function') onGone();
        };
        const start = () => {
            if (now !== mine) return;
            if (typeof flvjs === 'undefined' || !flvjs.isSupported()) return end(true);
            const player = flvjs.createPlayer({ type: 'flv', isLive: true, url: `/api/streams/channel/${encodeURIComponent(username)}/rerun.flv` },
                { enableStashBuffer: false, lazyLoad: false, autoCleanupSourceBuffer: true });
            mine.player = player;
            player.attachMediaElement(video);
            player.on(flvjs.Events.ERROR, () => end(true));
            player.on(flvjs.Events.LOADING_COMPLETE, () => end(false));
            player.load();
            Promise.resolve(player.play()).catch(() => { /* muted autoplay refused: the controls start it */ });
        };
        if (typeof flvjs !== 'undefined') start();
        else if (typeof loadExternalScriptOnce === 'function') loadExternalScriptOnce('/js/vendor/flv-1.6.2.min.js').then(start).catch(() => end(true));
        else end(true);
        return true;
    }

    // Leaving the channel page stops the picture and its sound.
    document.addEventListener('ov:page', (e) => { if (!e.detail || e.detail.page !== 'channel') stop(); });

    window.ChannelRerun = { show, stop, update, playing, mayPlay, recordedLine };
})();

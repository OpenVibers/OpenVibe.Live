/*
   OpenVibe.Live — deleting a video, and what came from it (feature "vodDelete", 12-12; the owner: "When deleting a VOD,
   it should check for any related clips, AI analysis, transcripts, timelines, thumbnails, pastes, feed, etc related to
   that VOD and then ask the user with a list of related stuff they can additionally delete along with it").

     VodDelete.ask(vodId, { title })  → Promise<{ with: ['clips', 'moments', 'pastes'] } | null>   null: kept
     VodDelete.said(answer)           → the toast's words for DELETE /api/vods/:id's answer
     VodDelete.checks(preview)        → [{ kind: 'fact' | 'warn' | 'block', text }]: Media's preview of the delete, in words

   The sheet says what always goes with the video (comments, AI notes, transcript and chapters, the Rundown's notes) and
   offers what may go too, counted by GET /api/vods/:id/related: the clips the streamer and the AI made from it, and the
   stream's AI moments, and the streamer's pastes from the stream (screenshots and notes on OpenVibe.Community). Clips
   other people made stay theirs, and it says so. A phone gets it as a sheet from the bottom.

   Plan 16: with LIVE_VOD_DELETE_PREVIEW=1 the same answer carries Media's own preview (`preview`): the sheet then names the
   owner and the exact UTC time the video was made, says it cannot be undone, and warns of a hold that blocks the delete
   (Delete is then off), a recording the delete would stop, and clips that would stop playing or could not finish.
*/
(function () {
    'use strict';
    function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
    const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

    /** Media's preview (GET /api/vods/:id/related → preview) as the sheet's lines; none without one. */
    function checks(p) {
        if (!p || typeof p !== 'object') return [];
        const out = [];
        const who = p.owner && p.owner.username ? `@${p.owner.username}` : (p.owner && p.owner.id ? `account ${p.owner.id}` : 'unknown');
        const iso = typeof p.created_at === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(p.created_at) ? p.created_at : '';
        const when = iso ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : 'unknown';
        out.push({ kind: 'fact', text: `Owner: ${who} · Made: ${when}` });
        out.push({ kind: 'warn', text: 'This can’t be undone.' });
        if (p.held || p.can_delete === false) out.push({ kind: 'block', text: 'It’s on hold, so it can’t be deleted now.' });
        if (p.stops_on_delete === true) out.push({ kind: 'warn', text: 'It’s still recording: deleting stops the recording.' });
        else if (p.stops_on_delete === null && p.recording && p.recording !== 'none') out.push({ kind: 'warn', text: 'It may still be recording: deleting would stop it.' });
        const c = p.clips || {};
        const stops = Number(c.stops_playing) || 0;
        if (stops) out.push({ kind: 'warn', text: `${plural(stops, 'clip', 'clips')} will stop playing: ${stops === 1 ? 'it plays' : 'they play'} from this video.` });
        const unfinished = Number(c.cannot_finish) || 0;
        if (unfinished) out.push({ kind: 'warn', text: `${plural(unfinished, 'clip', 'clips')} still being made can’t finish.` });
        return out;
    }

    function ask(vodId, opts = {}) {
        return new Promise((resolve) => {
            const dlg = el('dialog', 'vod-del');
            dlg.setAttribute('aria-labelledby', 'vod-del-h');
            const form = el('form', 'vod-del-form');
            const h = el('h2', 'vod-del-h', `Delete ${opts.title ? `“${opts.title}”` : 'this video'}?`);
            h.id = 'vod-del-h';
            const lead = el('p', 'vod-del-lead', 'It goes from your channel and OpenVibe.Video for good.');
            const facts = el('ul', 'vod-del-checks');
            facts.hidden = true;
            const goes = el('p', 'vod-del-goes', 'Goes with it: its comments, its AI notes, transcript and chapters, and what the Rundown wrote from it.');
            const also = el('fieldset', 'vod-del-also');
            also.append(el('legend', 'vod-del-legend', 'Also delete'));
            const wait = el('p', 'vod-del-wait', 'Looking for what came from it…');
            also.append(wait);
            const keep = el('p', 'vod-del-keep');
            keep.hidden = true;
            // 12-12 (plan 10m F: "an export … offered before a delete"): keep a copy first. The file comes from Media as a
            // download (GET /api/vods/:id/download-url, signed for a private video), named after the video; the sheet stays.
            const copy = el('button', 'btn btn-outline vod-del-copy', 'Download a copy first');
            copy.type = 'button';
            copy.addEventListener('click', async () => {
                copy.disabled = true; copy.textContent = 'Getting the file…';
                try {
                    const r = await window.api(`/vods/${encodeURIComponent(vodId)}/download-url?name=${encodeURIComponent(opts.title || h.textContent.replace(/^Delete “|”\?$/g, '') || 'video')}`);
                    if (!r || !r.url) throw new Error('no link');
                    const a = document.createElement('a'); a.href = r.url; a.rel = 'noopener'; a.download = '';
                    document.body.append(a); a.click(); a.remove();
                    copy.textContent = 'Downloading: delete when it has saved';
                } catch {
                    copy.textContent = 'Could not get the file: try again'; copy.disabled = false;
                }
            });
            const actions = el('div', 'vod-del-actions');
            const cancel = el('button', 'btn btn-outline', 'Keep it');
            cancel.type = 'button';
            const go = el('button', 'btn btn-danger', 'Delete');
            go.type = 'submit';
            actions.append(cancel, go);
            form.append(h, lead, facts, goes, also, keep, copy, actions);
            dlg.append(form);
            document.body.append(dlg);
            const boxes = [];
            let done = false;
            const finish = (v) => {
                if (done) return;
                done = true;
                try { dlg.close(); } catch { /* */ }
                dlg.remove();
                resolve(v);
            };
            cancel.addEventListener('click', () => finish(null));
            dlg.addEventListener('cancel', (e) => { e.preventDefault(); finish(null); });
            dlg.addEventListener('click', (e) => { if (e.target === dlg) finish(null); });   // a tap outside the card
            form.addEventListener('submit', (e) => { e.preventDefault(); finish({ with: boxes.filter((b) => b.checked).map((b) => b.value) }); });
            try { dlg.showModal(); } catch { dlg.setAttribute('open', ''); }
            cancel.focus();

            const add = (value, label, sub) => {
                const l = el('label', 'vod-del-opt');
                const b = document.createElement('input');
                b.type = 'checkbox';
                b.className = 'vod-del-switch';
                b.setAttribute('role', 'switch');
                b.value = value;
                b.checked = true;
                boxes.push(b);
                const t = el('span', 'vod-del-opt-t');
                t.append(el('b', '', label));
                if (sub) t.append(el('small', '', sub));
                l.append(t, b);
                also.append(l);
            };
            (async () => {
                let r = null;
                try { r = await window.api(`/vods/${encodeURIComponent(vodId)}/related`); } catch { /* the delete still works without the list */ }
                if (done) return;
                wait.remove();
                if (r && r.title && !opts.title) h.textContent = `Delete “${r.title}”?`;
                for (const line of checks(r && r.preview)) facts.append(el('li', `vod-del-check is-${line.kind}`, line.text));
                facts.hidden = !facts.children.length;
                if (r && r.preview && (r.preview.held || r.preview.can_delete === false)) go.disabled = true;   // Media would refuse it (409)
                const yours = r && r.clips ? Number(r.clips.yours) || 0 : 0;
                if (yours) add('clips', `${plural(yours, 'clip', 'clips')} made from it`, 'Yours and the AI’s: each one goes from your channel and OpenVibe.Video too.');
                const moments = r ? Number(r.moments) || 0 : 0;
                if (moments) add('moments', `${plural(moments, 'AI moment', 'AI moments')} from the stream`, 'The timeline of what happened, with its pictures.');
                const pastes = r ? Number(r.pastes) || 0 : 0;
                if (pastes) add('pastes', `${plural(pastes, 'paste', 'pastes')} from the stream`, 'Screenshots and notes made while it was live, on OpenVibe.Community.');
                if (!boxes.length) also.append(el('p', 'vod-del-none', r ? 'Nothing else came from it.' : 'Could not check what came from it: only the video goes.'));
                const others = r && r.clips ? Number(r.clips.others) || 0 : 0;
                if (others) { keep.textContent = `${plural(others, 'clip', 'clips')} other people made from it stay theirs.`; keep.hidden = false; }
            })();
        });
    }

    function said(answer) {
        const rm = (answer && answer.removed) || {};
        const bits = [];
        if (rm.clips) bits.push(plural(rm.clips, 'clip', 'clips'));
        if (rm.moments) bits.push(plural(rm.moments, 'AI moment', 'AI moments'));
        if (rm.pastes) bits.push(plural(rm.pastes, 'paste', 'pastes'));
        return bits.length ? `Video deleted, with ${bits.join(' and ')}` : 'Video deleted';
    }

    window.VodDelete = { ask, said, checks };
})();

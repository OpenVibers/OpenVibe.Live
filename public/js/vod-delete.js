/*
   OpenVibe.Live — deleting a video, and what came from it (feature "vodDelete", 12-12; the owner: "When deleting a VOD,
   it should check for any related clips, AI analysis, transcripts, timelines, thumbnails, pastes, feed, etc related to
   that VOD and then ask the user with a list of related stuff they can additionally delete along with it").

     VodDelete.ask(vodId, { title })  → Promise<{ with: ['clips', 'moments', 'pastes', 'keep:unnamed'] } | null>   null: kept
     VodDelete.said(answer)           → the toast's words for DELETE /api/vods/:id's answer
     VodDelete.checks(preview)        → [{ kind: 'fact' | 'warn' | 'block', text }]: Media's preview of the delete, in words
     VodDelete.copies(deletion)       → [{ label, said, tone }]: one line per stored copy Media reported (plan 16)
     VodDelete.after(answer, { noun }) → Promise: when Media is still deleting a stored copy (retrying, in progress,
                                        not done), the sheet opens again and lists each copy: gone, or still going and why

   The sheet says what always goes with the video (comments, AI notes, transcript and chapters, the Rundown's notes) and
   offers what may go too, counted by GET /api/vods/:id/related: the clips the streamer and the AI made from it, and the
   stream's AI moments, and the streamer's pastes from the stream (screenshots and notes on OpenVibe.Community). Clips
   other people made stay theirs, and so do the stream's clips that name no video while it has another recording; it says
   how many. A phone gets it as a sheet from the bottom.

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
            let keepUnnamed = false;   // the sheet said the stream's clips that name no video stay: the delete is told so
            form.addEventListener('submit', (e) => {
                e.preventDefault();
                const chosen = boxes.filter((b) => b.checked).map((b) => b.value);
                finish({ with: keepUnnamed ? chosen.concat('keep:unnamed') : chosen });
            });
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
                const unnamed = r && r.clips ? Number(r.clips.unnamed) || 0 : 0;
                const stays = [];
                if (others) stays.push(`${plural(others, 'clip', 'clips')} other people made from it stay theirs.`);
                if (unnamed) keepUnnamed = true;
                if (unnamed) stays.push(`${plural(unnamed, 'clip', 'clips')} of the stream ${unnamed === 1 ? 'is' : 'are'} not tied to one video, so ${unnamed === 1 ? 'it stays' : 'they stay'}.`);
                if (stays.length) { keep.textContent = stays.join(' '); keep.hidden = false; }
            })();
        });
    }

    function said(answer) {
        const rm = (answer && answer.removed) || {};
        const bits = [];
        if (rm.clips) bits.push(plural(rm.clips, 'clip', 'clips'));
        if (rm.moments) bits.push(plural(rm.moments, 'AI moment', 'AI moments'));
        if (rm.pastes) bits.push(plural(rm.pastes, 'paste', 'pastes'));
        const base = bits.length ? `Video deleted, with ${bits.join(' and ')}` : 'Video deleted';
        const d = answer && answer.deletion;
        return d && d.state === 'deleted' && Array.isArray(d.copies) && d.copies.length ? `${base}. Every stored copy is gone.` : base;
    }

    // Media's account of the stored copies (DELETE /api/vods/:id `deletion`, from OpenVibe.Media): which went, which it is
    // still trying again, and which stayed. Plain words; the provider's name only in brackets.
    function copies(deletion) {
        const list = deletion && Array.isArray(deletion.copies) ? deletion.copies : [];
        return list.map((c) => {
            const where = String(c.where || '');
            let label = c.file === 'master' ? 'Original file on our server' : where === 'local' ? 'Copy on our server' : `Cloud copy (${where.toUpperCase()})`;
            if (c.primary) label += ', the one that played';
            const secs = Number(c.retry_in_s) || 0;
            const wait = secs >= 120 ? `${Math.round(secs / 60)} min` : `${secs} s`;
            if (c.result === 'deleted') return { label, said: 'Deleted', tone: 'done' };
            if (c.result === 'not_there') return { label, said: 'Was not there', tone: 'done' };
            if (c.result === 'retrying') return { label, said: secs ? `Still deleting: next try in ${wait}` : 'Still deleting: trying again', tone: 'wait' };
            if (c.reason === 'not_configured') return { label, said: 'Not deleted: this server cannot reach it', tone: 'stuck' };
            return { label, said: 'Not deleted yet: the daily clean-up removes it', tone: 'stuck' };
        });
    }
    const LEADS = {
        retrying: 'Some stored copies are still being deleted. We keep trying on our own.',
        in_progress: 'Its stored copies are still being deleted.',
        incomplete: 'A stored copy was not deleted.',
        held: 'Its stored files are kept under a hold.',
    };

    function after(answer, opts = {}) {
        const d = answer && answer.deletion;
        if (!d || !LEADS[d.state]) return Promise.resolve();
        return new Promise((resolve) => {
            const dlg = el('dialog', 'vod-del vod-del-after');
            dlg.setAttribute('aria-labelledby', 'vod-del-after-h');
            const form = el('form', 'vod-del-form');
            const h = el('h2', 'vod-del-h', `${opts.noun || 'Video'} deleted`);
            h.id = 'vod-del-after-h';
            const lead = el('p', 'vod-del-lead', `It is gone from your channel. ${LEADS[d.state]}`);
            form.append(h, lead);
            const lines = copies(d);
            if (lines.length) {
                const ul = el('ul', 'vod-del-copies');
                for (const c of lines) {
                    const li = el('li', `vod-del-copy-row is-${c.tone}`);
                    li.append(el('b', '', c.label), el('span', '', c.said));
                    ul.append(li);
                }
                form.append(ul);
            }
            const actions = el('div', 'vod-del-actions');
            const ok = el('button', 'btn btn-primary', 'OK');
            ok.type = 'submit';
            actions.append(ok);
            form.append(actions);
            dlg.append(form);
            document.body.append(dlg);
            let done = false;
            const finish = () => { if (done) return; done = true; try { dlg.close(); } catch { /* */ } dlg.remove(); resolve(); };
            form.addEventListener('submit', (e) => { e.preventDefault(); finish(); });
            dlg.addEventListener('cancel', (e) => { e.preventDefault(); finish(); });
            dlg.addEventListener('click', (e) => { if (e.target === dlg) finish(); });
            try { dlg.showModal(); } catch { dlg.setAttribute('open', ''); }
            ok.focus();
        });
    }

    window.VodDelete = { ask, said, checks, copies, after };
})();

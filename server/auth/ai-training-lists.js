'use strict';
// Keep only author references alongside a listing; the answer's training decision is made at send time.
const aiTraining = require('./ai-training');
const TRAIN_SUBJECTS = Symbol('listing authors');
const subject = (s) => typeof s === 'string' && s ? s : null;
const pasteSubject = (p) => subject(p?.subject_id || p?.owner_subject);
function feedSubjects(items) {
    return (items || []).flatMap(it => {
        if (it.kind === 'vod') return [subject(it.creator_subject_id)];
        if (it.kind === 'clip') return it.ai ? [subject(it.channel_subject_id)] : [subject(it.channel_subject_id), subject(it.creator_subject_id)];
        return [subject(it._trainSubject || it.channel?.subject_id)];
    });
}
function refs(kind, row) {
    if (kind === 'paste') return [pasteSubject(row)];
    if (kind === 'vod') return [{ id: row.user_id }];
    return [{ id: row.channel_user_id ?? row.user_id }, { id: row.user_id }];
}
async function resolve(references) {
    if (!aiTraining.enabled()) return references.map(() => null);
    const ids = references.filter(r => r && typeof r === 'object' && r.id != null).map(r => r.id);
    let byId = new Map();
    if (ids.length) {
        let timer;
        try {
            const mapped = await Promise.race([
                require('./identity-sync').subjectsOf(ids),
                new Promise(ok => { timer = setTimeout(() => ok(new Map()), 1500); }),
            ]);
            if (mapped && typeof mapped.get === 'function') byId = mapped;
        } catch { /* an unknown author is not a yes */ }
        finally { clearTimeout(timer); }
    }
    return references.map(r => subject(r && typeof r === 'object' ? (r.id == null ? null : byId.get(Number(r.id))) : r));
}
function trainOf(subjects) {
    if (!aiTraining.enabled()) return undefined;
    return [...new Set(subjects)].map(s => aiTraining.trainNow(s)).every(on => on === true);
}
function signal(res, subjects) {
    if (!aiTraining.enabled()) return;
    // Content may be kept, but a browser must ask again for the current training answer.
    res.set('Cache-Control', 'private, no-store');
    if (trainOf(subjects) === false) {
        const layer = require('openvibe-shared/agent-layer');
        res.set('Content-Signal', layer.NO_TRAIN_SIGNAL);
        layer.noTraining(res);
    }
}
async function signalMedia(res, groups, additional = []) {
    if (!aiTraining.enabled()) return;
    const subjects = await resolve([...additional, ...groups.flatMap(([kind, rows]) => rows.flatMap(row => refs(kind, row)))]);
    signal(res, subjects);
}
module.exports = { TRAIN_SUBJECTS, pasteSubject, feedSubjects, refs, resolve, trainOf, signal, signalMedia };

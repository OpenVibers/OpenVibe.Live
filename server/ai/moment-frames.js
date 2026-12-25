'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const express = require('express');
const { dir } = require('../paths');

const prefix = '/data/ai-moments/';
const frameRoot = () => dir('AI_MOMENTS_PATH', 'ai-moments');
const stateKey = 'home_hero_moments';
const heroFrameUrl = /^\/data\/ai-moments\/hero\/[1-9]\d*-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.jpg$/;
const isHeroFrameUrl = url => typeof url === 'string' && heroFrameUrl.test(url);

function numericId(value) {
    const n = typeof value === 'string' && !/^\d+$/.test(value) ? NaN : Number(value);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
}

async function currentPublicVod(media, id, timeoutMs = 4000) {
    try {
        const vod = await media.getVod(id, { signal: AbortSignal.timeout(timeoutMs), headers: { 'Cache-Control': 'no-cache' } });
        if (!vod || Number(vod.id) !== id || [1, '1', true].includes(vod.is_recording) || vod.status === 'recording') return null;
        // lookups.isPublic also leaves out a recording share.v1 gives to named people only (Media still says 'public').
        if (!require('../media-proxy/lookups').isPublic(vod)) return null;
        return (vod.visibility != null ? vod.visibility === 'public' : [1, '1', true].includes(vod.is_public)) ? vod : null;
    } catch { return null; }
}

function storeHeroFrame(vodId, screenshot) {
    const id = numericId(vodId);
    if (!id) return null;
    const folder = path.join(frameRoot(), 'hero');
    const name = id + '-' + randomUUID() + '.jpg';
    fs.mkdirSync(folder, { recursive: true });
    fs.copyFileSync(screenshot, path.join(folder, name), fs.constants.COPYFILE_EXCL);
    return prefix + 'hero/' + name;
}

async function currentHero(db, url, vodId) {
    const data = JSON.parse(await db.getState(stateKey) || '{}');
    return Array.isArray(data.moments) && data.moments.some(m => m?.thumbnail === url && Number(m.vodId) === vodId);
}

// Shared by first paint, collage, pulse and the actual JPEG route. Never cache this
// result with the Home shell: file availability, consent and publication can change.
async function currentHeroFrame({ db, media }, url, vodId, { read = false, timeoutMs } = {}) {
    const id = numericId(vodId);
    if (!id || !isHeroFrameUrl(url) || !url.startsWith(prefix + 'hero/' + id + '-')) return null;
    try {
        if (!await currentHero(db, url, id)) return null;
        const vod = await currentPublicVod(media, id, timeoutMs);
        if (!vod || !await db.isAiDerivationEnabledStrict(vod.user_id)) return null;
        const file = await fs.promises.open(path.join(frameRoot(), 'hero', path.basename(url)), 'r');
        let result;
        try {
            const info = await file.stat();
            if (!info.isFile() || !info.size) return null;
            result = read ? await file.readFile() : true;
        } finally { await file.close(); }
        if ((read && !result.length) || !await currentHero(db, url, id)) return null;
        return result;
    } catch { return null; }
}

// hidden: media-proxy/hidden-streams.js. A stream's frames leave with its recording (private, deleted, taken down),
// and when that cannot be known now (Media silent) nothing is shown.
function createRoutes({ db, media, hidden = require('../media-proxy/hidden-streams') }) {
    const router = express.Router();
    // No general static mount. Even a prepared JPEG with a known name is invisible
    // until its exact committed pointer exists, and after that pointer retires.
    router.get(/^\/(\d+|hero)\/((?:0|[1-9]\d*)(?:-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})?\.jpg)$/, async (req, res) => {
        res.set('Cache-Control', 'private, no-store').set('X-Content-Type-Options', 'nosniff');
        const group = req.params[0], file = req.params[1];
        const url = prefix + group + '/' + file;
        const missing = () => res.status(404).end();
        try {
            const id = numericId(group === 'hero' ? file.split('-')[0] : group);
            if (!id || (group === 'hero' && !file.includes('-'))) return missing();
            if (group === 'hero') {
                const bytes = await currentHeroFrame({ db, media }, url, id, { read: true });
                return bytes ? res.type('image/jpeg').send(bytes) : missing();
            }
            const bytes = await fs.promises.readFile(path.join(frameRoot(), group, file));
            if (!await db.canReadStreamMemoryFrame(id, url)) return missing();
            if (await hidden.isHidden(id).catch(() => true)) return missing();
            return res.type('image/jpeg').send(bytes);
        } catch { return missing(); }
    });
    router.use((_req, res) => res.set('Cache-Control', 'private, no-store').status(404).end());
    return router;
}

module.exports = { createRoutes, currentPublicVod, storeHeroFrame, isHeroFrameUrl, currentHeroFrame };

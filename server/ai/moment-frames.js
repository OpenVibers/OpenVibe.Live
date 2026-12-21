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

async function currentPublicVod(media, id) {
    try {
        const vod = await media.getVod(id, { signal: AbortSignal.timeout(4000), headers: { 'Cache-Control': 'no-cache' } });
        if (!vod || Number(vod.id) !== id || [1, '1', true].includes(vod.is_recording) || vod.status === 'recording') return null;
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

function createRoutes({ db, media }) {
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
            const bytes = await fs.promises.readFile(path.join(frameRoot(), group, file));
            if (group === 'hero') {
                if (!await currentHero(db, url, id)) return missing();
                const vod = await currentPublicVod(media, id);
                if (!vod || !await db.isAiDerivationEnabledStrict(vod.user_id) || !await currentHero(db, url, id)) return missing();
            } else if (!await db.canReadStreamMemoryFrame(id, url)) return missing();
            return res.type('image/jpeg').send(bytes);
        } catch { return missing(); }
    });
    router.use((_req, res) => res.set('Cache-Control', 'private, no-store').status(404).end());
    return router;
}

module.exports = { createRoutes, currentPublicVod, storeHeroFrame, isHeroFrameUrl };

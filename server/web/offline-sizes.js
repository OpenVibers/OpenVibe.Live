'use strict';
/**
 * Sized copies of a channel's offline picture (2026-11-29). The picture is an offline channel page's largest paint, and
 * the uploads were kept up to 1920 px (one was 1632x1216, 308 KB): a phone fetched all of it at high priority beside the
 * page's scripts, and its largest paint landed at ~8.9 s (RUM p75, lab 8.6 s on slow 4G). Each picture now has copies
 * 480, 828 and 1280 px wide beside it (<name>.w<width>.webp), made at upload and, for pictures uploaded before, the first
 * time a copy is asked for; the page offers them as a srcset and the preload matches it.
 *
 *   WIDTHS, SIZES                 the copies and the sizes attribute the page uses
 *   isPicture(url)                a /data/offline/<name>.webp picture this applies to
 *   srcset(url)                   "<url.w480> 480w, …"
 *   makeCopies(sharp, file)       write the copies beside an uploaded picture (never wider than it)
 *   middleware({ dir, sharp })    GET /data/offline/<name>.w<width>.webp: make a missing copy, then let the files answer
 */
const fs = require('fs');
const path = require('path');

const WIDTHS = [480, 828, 1280];
// The picture fills the player: the whole width on a phone or tablet, the width beside the chat on a desktop.
const SIZES = '(max-width: 900px) 100vw, calc(100vw - 360px)';
const PICTURE = /^\/data\/offline\/(off-[A-Za-z0-9_-]{1,100})\.webp$/;
const COPY = /^\/(off-[A-Za-z0-9_-]{1,100})\.w(480|828|1280)\.webp$/;

const isPicture = (url) => PICTURE.test(String(url || ''));
const copyUrl = (url, w) => String(url).replace(/\.webp$/, `.w${w}.webp`);
const srcset = (url) => (isPicture(url) ? WIDTHS.map((w) => `${copyUrl(url, w)} ${w}w`).join(', ') : '');

async function makeCopy(sharp, src, w, out) {
    const tmp = `${out}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    await sharp(src).resize({ width: w, withoutEnlargement: true }).webp({ quality: 74 }).toFile(tmp);
    fs.renameSync(tmp, out);
}
/** The copies beside an uploaded picture file (best effort: a picture without copies still shows, full size). */
async function makeCopies(sharp, file) {
    if (!sharp) return 0;
    let n = 0;
    for (const w of WIDTHS) {
        try { await makeCopy(sharp, file, w, file.replace(/\.webp$/, `.w${w}.webp`)); n++; } catch { /* the full picture stands */ }
    }
    return n;
}
/** The copies of a picture, for removing them with it. */
const copiesOf = (file) => WIDTHS.map((w) => String(file).replace(/\.webp$/, `.w${w}.webp`));

/** Mounted at /data/offline before the static files: a copy asked for and missing is made once, then served by them. */
function middleware({ dir, sharp }) {
    const making = new Map();
    return async (req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') return next();
        const m = COPY.exec(req.path);
        if (!m) return next();
        const out = path.join(dir, `${m[1]}.w${m[2]}.webp`);
        if (fs.existsSync(out)) return next();
        const src = path.join(dir, `${m[1]}.webp`);
        if (!sharp || !fs.existsSync(src)) return res.redirect(302, `/data/offline/${m[1]}.webp`);
        try {
            if (!making.has(out)) making.set(out, makeCopy(sharp, src, Number(m[2]), out).finally(() => making.delete(out)));
            await making.get(out);
        } catch {
            return res.redirect(302, `/data/offline/${m[1]}.webp`);
        }
        return next();
    };
}

module.exports = { WIDTHS, SIZES, isPicture, srcset, copyUrl, makeCopies, copiesOf, middleware };

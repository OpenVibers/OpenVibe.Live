'use strict';
// The home's hero is drawn from last visit's copy, then again when the fresh one lands; the collage places its cards at
// random, so the same pictures drawn twice jumped and cost a tablet ~30 ms (11-28). It is drawn again only when its
// pictures change, or when the collage is empty.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-home.js'), 'utf8');
const start = src.indexOf("let _heroMediaKey = '';");
const end = src.indexOf('\n}\n', src.indexOf('function _renderHeroData(')) + 3;
assert.ok(start > 0 && end > start, 'the guard and _renderHeroData are in app-home.js');
const vm = require('vm');
let drawn = 0;
let collageHasCards = false;
const backgrounds = [], collages = [];
const ctx = {
    startHeroRotation() {}, startHeroQuips() {}, startSloganCountdown() {}, renderHeroStats() {}, _cleanAudiences: (a) => a,
    renderHeroBackground(media, moments) { backgrounds.push({ media, moments }); },
    renderHeroCollage(media) { drawn++; collageHasCards = !!media.length; collages.push(media); },
    document: { querySelector: () => (collageHasCards ? {} : null) },
    setTimeout() { return 0; }, clearTimeout() {},   // the AI moments' deadlines (none among these pictures)
};
vm.createContext(ctx);
vm.runInContext(src.slice(start, end), ctx);
// _renderHeroData(data, at, ask, cached): a kept copy is drawn with cached = true.
const render = (d, cached) => vm.runInContext('_renderHeroData', ctx)(d, undefined, undefined, cached);
const media = [{ kind: 'live', thumbnail: 'https://a.example/1.jpg', href: '/@a' }];
// A moment still within its deadline (expires_in, main's #1734): even so, a kept copy does not paint it.
const moment = { kind: 'moment', href: '/v/1?t=42', thumbnail: '/data/ai-moments/hero/fixture.jpg', expires_in: 600_000 };
render({ media: [moment, ...media], moments: [moment] }, true);
assert.strictEqual(drawn, 1, 'the cached copy draws the ordinary collage');
assert.equal(collages[0].length, 1, 'warm storage cannot repaint a possibly retired frame');
assert.equal(collages[0][0].thumbnail, media[0].thumbnail);
assert.equal(backgrounds.length, 0, 'warm storage does not overwrite verified server first paint');
render({ media: media.map((m) => ({ ...m })), moments: [] });
assert.strictEqual(drawn, 1, 'the fresh copy with the same pictures does not redraw it');
render({ media: [...media, { kind: 'clip', thumbnail: 'https://a.example/2.jpg', href: '/c/2' }], moments: [] });
assert.strictEqual(drawn, 2, 'new pictures redraw it');
collageHasCards = false;
render({ media: [...media, { kind: 'clip', thumbnail: 'https://a.example/2.jpg', href: '/c/2' }], moments: [] });
assert.strictEqual(drawn, 3, 'an empty collage (a rebuilt page) is drawn again');
render(null);
assert.strictEqual(drawn, 3, 'no data: nothing drawn');
render({ media: [moment, ...media], moments: [moment] });
assert.equal(collages.at(-1)[0].thumbnail, moment.thumbnail, 'a fresh response paints the verified frame');
assert.equal(backgrounds.at(-1).moments[0].thumbnail, moment.thumbnail);
render({ media: [], moments: [] });
assert.equal(collages.at(-1).length, 0, 'a fresh empty response clears the previous tiles');
assert.equal(backgrounds.at(-1).moments.length, 0);
// A new visit withholds the earlier answer's AI frames (_withholdHeroCollageMoments), and that answer's deadline timers
// (main's #1734) go with them: a retire firing later would draw its other moments again before this visit's answer.
{
    const timers = [];
    ctx.setTimeout = (fn) => timers.push(fn);   // the id is its place + 1
    ctx.clearTimeout = (id) => { if (id) timers[id - 1] = null; };
    ctx._heroRenewMoments = () => {};   // the renew a minute before the deadline (not in this slice)
    const later = { ...moment, href: '/v/2?t=7', thumbnail: '/data/ai-moments/hero/later.jpg', expires_in: 1_200_000 };
    render({ media: [moment, later, ...media], moments: [moment, later] });
    assert.ok(collages.at(-1).some((m) => m.kind === 'moment') && timers.some(Boolean), 'a fresh answer paints its moments and their deadlines');
    vm.runInContext('_withholdHeroCollageMoments', ctx)();
    assert.ok(!collages.at(-1).some((m) => m.kind === 'moment'), 'the next visit takes the frames out of the collage');
    const drawnBefore = collages.length;
    for (const fn of timers.filter(Boolean)) fn();
    assert.equal(collages.length, drawnBefore, 'no deadline timer of the earlier answer is left to draw its moments again');
    ctx.setTimeout = () => 0; ctx.clearTimeout = () => {};
}
const pulseStart = src.indexOf('async function loadHomePulse()');
const pulseEnd = src.indexOf('function _renderHomePulse(', pulseStart);
const renders = [];
let update;
Object.assign(ctx, {
    apiSWR: async (_path, onData, { onFresh } = {}) => {
        onData({ moments: [moment], dailyFinished: 3 }, true);
        if (update) onFresh(update);
        else throw new Error('ordinary outage');
    },
    _renderHomePulse: p => renders.push(p),
});
ctx.document.getElementById = () => null;
const fnSrc = (name) => {
    const at = src.indexOf(`function ${name}(`);
    return src.slice(at, src.indexOf('\n}\n', at) + 3);
};
vm.runInContext(`let _homePulseRequest = 0;\n${fnSrc('_homeMomentPickCards')}${fnSrc('homeMomentsWithhold')}${fnSrc('_homeLater')}${src.slice(pulseStart, pulseEnd)}`, ctx);
(async () => {
    const loadPulse = vm.runInContext('loadHomePulse', ctx);
    await loadPulse();
    assert.equal(renders[0].moments.length, 0, 'warm outage keeps activity but not an old moment');
    assert.equal(renders[0].dailyFinished, 3);
    update = { moments: [moment], dailyFinished: 3 };
    await loadPulse();
    assert.equal(renders.at(-1).moments[0].thumbnail, moment.thumbnail, 'byte-identical fresh pulse may paint the verified frame');
    console.log('hero-collage-same-media: warm activity, first paint and collage dedup; fresh picks and empty fallback');
})().catch(err => { console.error(err); process.exitCode = 1; });

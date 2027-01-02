'use strict';
// A Moments card can display its own explicitly supplied public count ref without borrowing the recording's ref.
// No live feed, view store, data collection or network. The DOM is just a synthetic display fixture.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');
const read = f => fs.readFileSync(path.join(__dirname, '..', 'public/js', f), 'utf8');
function fn(src, name) {
    const start = src.indexOf('function ' + name + '(');
    assert.ok(start >= 0, name + ' is a production function');
    let depth = 0;
    for (let i = src.indexOf('{', src.indexOf(')', start)); i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
    }
    throw new Error('unbalanced ' + name);
}
const { window, document } = parseHTML('<html><body><div id="row"></div></body></html>');
const ref = 'live:moment:abcdefghijklmnopqrstuvwx';
const item = { counted:true, view_ref:ref, title:'Paint study', href:'/example', created_at:'2027-01-01T10:00:00Z' };
const ctx = { window, document, handleLinkClick:() => false, timeAgo:() => 'a minute ago',
    homeMomentsStart:() => {}, S:{feed:'moments'}, compact:String, ago:() => 'a minute ago',
    el(tag, attrs, ...kids) { const e=document.createElement(tag); for (const [k,v] of Object.entries(attrs||{})) k==='text'?e.textContent=v:e.setAttribute(k,v); e.append(...kids); return e; },
};
vm.createContext(ctx);
const app=read('app.js'), home=read('app-home.js'), feed=read('content-feed.js');
vm.runInContext([app.includes('function ovMomentCountPlace(') ? fn(app,'ovMomentCountPlace') : '', fn(home,'homeMomentCard'),fn(home,'homeMomentWho'),home.includes('function homeMomentCount(') ? fn(home,'homeMomentCount') : '',
    fn(home,'homeMomentsPicks'),fn(home,'_homeMomentPickCards'),fn(home,'homeMomentsWithhold'),fn(feed,'meta')].join('\n'),ctx);
const row=document.getElementById('row');
const slot=e=>e.querySelector('[data-ov-view-count]');
ctx.homeMomentsPicks(row,[item]);
const card=row.firstElementChild;
assert.equal(slot(card)?.getAttribute('data-ov-view-count'),ref,'a supplied own ref gets a count place on the home card');
assert.equal(card.querySelector('time')?.textContent,'a minute ago');
assert.equal(card.hasAttribute('data-ov-view'),false,'the count display does not itself admit tracking');
assert.equal(slot(ctx.meta({...item,kind:'paste',views:42}))?.getAttribute('data-ov-view-count'),ref,'the same ref is used beside the Moments list time');
assert.equal(slot(ctx.meta({...item,kind:'paste',views:42}))?.previousElementSibling?.tagName,'TIME');
ctx.homeMomentsPicks(row,[{...item,counted:false}]);
assert.equal(row.firstElementChild,card,'same card keeps its focus and position');
assert.equal(slot(card),null,'removed explicit count metadata clears the old slot');
ctx.homeMomentsPicks(row,[item]);
assert.equal(slot(card)?.getAttribute('data-ov-view-count'),ref,'a later supported display restores the slot');
ctx.homeMomentsWithhold(row);
assert.equal(slot(card),null,'withheld cards do not keep a count place');
assert.equal(card.hidden,true);
for (const absent of [{...item,counted:false},{...item,view_ref:null},{...item,view_ref:'media:vod:4'},{...item,nsfw:true}]) {
    assert.equal(slot(ctx.homeMomentCard(absent)),null,'missing or unsuitable display metadata stays absent');
    assert.equal(slot(ctx.meta({...absent,kind:'paste',views:42})),null);
}
// hero-stamp: the same instant as ISO shows the time beside the count; no stamp shows the count alone.
const hero=ctx.homeMomentCard({title:'Frame',href:'/v/7?t=25',image:''});
ctx.homeMomentCount(hero,{counted:true,view_ref:ref,created_at:new Date(1798797600000).toISOString()});
assert.equal(hero.querySelector('time')?.dateTime,'2027-01-01T10:00:00.000Z');
assert.equal(slot(hero)?.previousElementSibling?.tagName,'TIME','the hero time sits beside its count');
ctx.homeMomentCount(hero,{counted:true,view_ref:ref});
assert.equal(hero.querySelector('time'),null,'absent stamp: no time');
assert.equal(slot(hero)?.getAttribute('data-ov-view-count'),ref,'the count stays');
ctx.S.feed='content';
assert.equal(slot(ctx.meta({...item,kind:'paste',views:42})),null,'ordinary Content cards keep their existing presentation');
console.log('moment-count-display: all synthetic display checks passed');

// A kept card is only a candidate. Real wiring with a held eligibility reply, no network or view collection.
(async () => {
    let report, pending, optedOut = false;
    const timers = new Map();
    Object.assign(ctx, {
        IntersectionObserver: class { constructor(fn) { report = fn; } observe() {} unobserve() {} },
        MutationObserver: window.MutationObserver, AbortSignal,
        ovViewsOptedOut: () => optedOut,
        setTimeout(fn, delay) { timers.set(delay, fn); return delay; },
        clearTimeout(delay) { timers.delete(delay); },
        api: async (path, opts) => {
            assert.equal(path, '/content/moments/views/check');
            return new Promise(resolve => { pending = () => resolve({ items: [{ ...item, key: opts.body.keys[0] }] }); });
        },
    });
    vm.runInContext(app.slice(app.indexOf('const ovWatchMoment ='), app.indexOf('function handleLinkClick(')), ctx);
    const show = () => report([{ target: card, isIntersecting: true, intersectionRatio: .5 }]);
    const hide = () => report([{ target: card, isIntersecting: false, intersectionRatio: 0 }]);
    ctx.homeMomentsPicks(row, [{ title: 'Frame', href: '/example', thumbnail: undefined }]);
    show();
    const first = timers.get(0)();
    hide();
    pending(); await first;
    assert.equal(card.hasAttribute('data-ov-view'), false, 'late answer cannot arm an offscreen card');
    show();
    const second = timers.get(0)();
    pending(); await second;
    assert.equal(card.getAttribute('data-ov-view'), ref);
    assert.equal(slot(card).getAttribute('data-ov-view-count'), ref);
    ctx.homeMomentsWithhold(row);
    assert.equal(card.hasAttribute('data-ov-view'), false);
    assert.equal(slot(card), null);
    optedOut = true;
    timers.clear();
    ctx.homeMomentsPicks(row, [{ title: 'Frame', href: '/example' }]);
    show();
    assert.equal(timers.size, 0);
    console.log('moment visibility: held reply, on-screen grant, withdrawal and opt-out passed');

    // A direct, cold visit to /moments: no card carries a marker yet (AI clip cards have none of their own), so the
    // navbar fetches Shared's ov-views.js only after Live arms one. Shared counts a marker that stays in sight for one
    // second from when it is there; Live's marker must outlast that second and still leave a parked page.
    optedOut = false;
    let clock = 0, seq = 0;
    const queue = [];
    ctx.Date = class extends Date { static now() { return clock; } };
    ctx.setTimeout = (fn, delay) => { queue.push({ id: ++seq, at: clock + (delay || 0), fn }); return seq; };
    ctx.clearTimeout = id => { const i = queue.findIndex(t => t.id === id); if (i >= 0) queue.splice(i, 1); };
    ctx.api = async (path, opts) => ({ items: opts.body.keys.map(key => ({ ...item, key })) });
    async function visit(lateMs, steps) {
        delete window.OpenVibeViews;
        clock = 0;
        queue.length = 0;
        let impressions = 0, sharedTimer = 0;
        const c = ctx.homeMomentCard({ ...item, key: 'late:' + lateMs, href: '/late/' + lateMs, title: 'Late' });
        document.body.append(c);
        // Shared (ov-views.js track): one second in sight after it has loaded, cancelled when the marker goes.
        const shared = () => {
            if (!window.OpenVibeViews) return;
            const marked = c.getAttribute('data-ov-view') === ref;
            if (marked && !sharedTimer) sharedTimer = ctx.setTimeout(() => { sharedTimer = -1; impressions++; }, 1000);
            else if (!marked && sharedTimer > 0) { ctx.clearTimeout(sharedTimer); sharedTimer = 0; }
        };
        const see = on => { report([{ target: c, isIntersecting: on, intersectionRatio: on ? 1 : 0 }]); shared(); };
        ctx.setTimeout(() => { window.OpenVibeViews = {}; }, lateMs);
        const until = async end => {
            while (queue.length) {
                queue.sort((a, b) => a.at - b.at || a.id - b.id);
                if (queue[0].at > end) break;
                const t = queue.shift();
                clock = t.at;
                await t.fn();
                shared();
            }
            clock = end;
        };
        see(true);
        for (const [at, on] of steps || []) { await until(at); see(on); }
        await until(lateMs + 20000);
        assert.equal(c.hasAttribute('data-ov-view'), false, 'no marker is left on a parked page');
        see(false); see(true);
        await until(clock + 20000);
        assert.equal(c.hasAttribute('data-ov-view'), false, 'a card already counted is not armed again');
        c.remove();
        return impressions;
    }
    // Shared after whenOpenVibeViews has stopped looking (12 s): the marker goes; the next sight counts once.
    assert.equal(await visit(12001), 1, 'Shared after the polling stopped leaves no marker behind');
    for (const late of [0, 300, 800, 5000]) assert.equal(await visit(late), 1, `Shared ${late} ms after the marker: one impression`);
    assert.equal(await visit(800, [[400, false], [1000, true]]), 1, 'out of sight before Shared came: the next sight counts once');
    console.log('moment visibility: Shared loaded after the marker still counts one impression');
})().catch(err => { console.error(err); process.exitCode = 1; });

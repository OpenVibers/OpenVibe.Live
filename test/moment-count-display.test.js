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
    vm.runInContext(app.slice(app.indexOf('const ovWatchMoment ='), app.indexOf('// OpenVibeViews arrives')), ctx);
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
})().catch(err => { console.error(err); process.exitCode = 1; });

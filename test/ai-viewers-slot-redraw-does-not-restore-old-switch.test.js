'use strict';
// Isolate the existing slot renderer. Only invented display snapshots and in-memory timing;
// no service, user, viewer, writes, commands, or actual media.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../public/js/ai-viewers'), 'utf8');
const start = source.indexOf('// ── Broadcast workspace: compact per-slot section');
const end = source.indexOf('    window.aivSetSlot =', start);
assert.ok(start >= 0 && end > start);
const deferred = () => { let resolve, reject; const promise = new Promise((a,b) => { resolve=a; reject=b; }); return {promise,resolve,reject}; };
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture() {
    const reads = [];
    let idle = null;
    let account = 'fictional';
    const context = { window: {}, _cfg: null, _writesOut: 0, _writesSent: 0,
        esc: String, whoAmI: () => account,
        writesDone: () => idle ? idle.promise : Promise.resolve(),
        api: () => { const d = deferred(); reads.push(d); return d.promise; },
    };
    vm.runInNewContext(source.slice(start,end), context);
    const box = { innerHTML: 'waiting for display' };
    const render = (slot='sample') => context.window.aivRenderSlotSection(box,slot);
    return {box,reads,render,
        begin() { idle = deferred(); context._writesOut++; context._writesSent++; },
        settle() { const old=idle; idle=null; context._writesOut=0; old.resolve(); },
        switchAccount() { account='another-fictional'; },
    };
}
const snapshot = (enabled) => ({ config:{enabled},settings:{},status:{} });
const checked = box => /data-aiv-enabled\s+checked\s/.test(box.innerHTML);
(async()=>{
    // A read begun before the newer display generation cannot repaint the old switch.
    const a=fixture(), old=a.render();
    await tick(); assert.equal(a.reads.length,1);
    a.begin(); a.settle();
    a.reads[0].resolve(snapshot(false));
    await tick();
    assert.ok(a.box.innerHTML==='waiting for display','an older snapshot must not replace the display');
    assert.equal(a.reads.length,2,'the render must obtain a post-change snapshot');
    a.reads[1].resolve(snapshot(true)); await old;
    assert.equal(checked(a.box),true);

    // If a change is already outstanding, do not draw from an intermediate snapshot.
    const b=fixture(); b.begin(); const pending=b.render();
    await tick(); assert.equal(b.reads.length,0);
    b.settle(); await tick(); b.reads[0].resolve(snapshot(false)); await pending;
    assert.equal(checked(b.box),false);

    // A replacement render owns the same container, not the old held result.
    const c=fixture(), first=c.render('first');
    await tick(); const next=c.render('second'); await tick();
    c.reads[1].resolve(snapshot(true)); await next;
    c.reads[0].resolve(snapshot(false)); await first;
    assert.equal(checked(c.box),true); assert.ok(c.box.innerHTML.includes('data-slot="second"'));

    const d=fixture(), stale=d.render(); await tick(); d.switchAccount();
    d.reads[0].resolve(snapshot(true)); await stale;
    assert.ok(d.box.innerHTML==='waiting for display','old account snapshot does not repaint');

    // An ordinary stable read still paints; a failure is not confused with a false switch.
    const e=fixture(), normal=e.render(); await tick();
    e.reads[0].resolve(snapshot(false)); await normal;
    assert.equal(checked(e.box),false); assert.ok(e.box.innerHTML.includes('data-aiv-enabled'));
    const f=fixture(), failed=f.render(); await tick();
    f.reads[0].reject(new Error('fixture unavailable')); await failed;
    assert.match(f.box.innerHTML,/AI viewers unavailable/);
    // A failed superseded read has no right to replace a newer confirmed display with an error.
    const g=fixture(), rejected=g.render(); await tick(); g.begin(); g.settle();
    g.reads[0].reject(new Error('superseded fixture read')); await tick();
    assert.ok(g.box.innerHTML==='waiting for display');
    assert.equal(g.reads.length,2);
    g.reads[1].resolve(snapshot(true)); await rejected;
    assert.equal(checked(g.box),true);

    const h=fixture(), held=h.render('first'); await tick();
    const replacement=h.render('second'); await tick();
    h.reads[1].resolve(snapshot(false)); await replacement;
    h.reads[0].reject(new Error('superseded fixture read')); await held;
    assert.ok(h.box.innerHTML.includes('data-slot="second"'));
    assert.equal(checked(h.box),false);
    console.log('ai-viewers-slot-redraw-does-not-restore-old-switch: 8 isolated display cases passed');
})().catch(e=>{console.error(e);process.exitCode=1;});

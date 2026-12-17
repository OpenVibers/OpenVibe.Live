'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createDueWake } = require('../server/streaming/auto-title-v2-wake');
const flush = () => new Promise((resolve) => setImmediate(resolve));

function clock(initial = 0) {
    let now = initial, id = 0;
    const timers = new Map();
    return {
        now: () => now,
        setTimer(fn, delay) { const k = ++id; timers.set(k,{ at: now+delay,fn }); return k; },
        clearTimer(k) { timers.delete(k); },
        armed() { return [...timers.values()].map((t)=>t.at); },
        async to(t) {
            now=t;
            const ready = [...timers].filter(([,v])=>v.at<=t);
            for (const [k, v] of ready) { timers.delete(k); v.fn(); }
            await flush();
        },
    };
}

test('an early signal wake arms exact eligibility, and duplicate signals do not move the deadline', async () => {
    const c = clock(4000), runs = [];
    let due = 120000;
    const s = createDueWake({ ...c,nextDue:async()=>due,run:async()=>{runs.push(c.now()); due=null; return []; } });
    s.wake();
    await flush();
    assert.deepEqual(c.armed(),[120000]);
    await c.to(47000);
    s.wake();
    await flush();
    assert.deepEqual(c.armed(),[120000]);
    await c.to(119999);
    assert.deepEqual(runs,[]);
    await c.to(120000);
    assert.deepEqual(runs,[120000]);
    assert.deepEqual(c.armed(),[]);
});

test('earlier durable work re-arms one timer and stop cancels it', async () => {
    const c = clock(), runs = [];
    let due = 120000;
    const s = createDueWake({ ...c,nextDue:async()=>due,run:async()=>{runs.push(c.now()); due=null; return []; } });
    s.wake();
    await flush();
    due=90000; s.wake(); s.wake();
    await flush();
    assert.deepEqual(c.armed(),[90000]);
    await c.to(90000);
    assert.deepEqual(runs,[90000]);
    due=126000; s.wake();
    await flush();
    assert.deepEqual(c.armed(),[126000]);
    s.stop();
    await c.to(130000);
    assert.deepEqual(runs,[90000]);
});

test('overdue no-op yields instead of spinning; a busy batch coalesces repeated wakes', async () => {
    const c = clock(3000), runs = [];
    let due = 2000, finish;
    const s = createDueWake({ ...c,nextDue:async()=>due,retryMs:250,run:async()=>{
        runs.push(c.now());
        if (runs.length === 1) await new Promise((resolve)=>{finish=resolve;});
        else due=null;
        return [];
    } });
    s.wake();
    await flush();
    await c.to(3000);
    for (let i=0;i<10;i++) s.wake();
    await flush();
    assert.deepEqual(runs,[3000]);
    assert.deepEqual(c.armed(),[]);
    finish();
    await flush();
    assert.deepEqual(c.armed(),[3250]);
    await c.to(3249);
    assert.deepEqual(runs,[3000]);
    await c.to(3250);
    assert.deepEqual(runs,[3000,3250]);
    assert.deepEqual(c.armed(),[]);
});

test('transient exceptions do not permanently stop future wakes', async () => {
    const c = clock(1000);
    let due = 1000, attempts = 0;
    const s = createDueWake({ ...c, nextDue: async () => due, retryMs: 250, run: async () => {
        if (++attempts === 1) throw Error('temporary database unavailable');
        due = null;
        return [];
    } });
    s.wake();
    await flush();
    await c.to(1000);
    assert.equal(attempts,1);
    assert.deepEqual(c.armed(),[1250]);
    await c.to(1250);
    assert.equal(attempts,2);
    assert.deepEqual(c.armed(),[]);
});

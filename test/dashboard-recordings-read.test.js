#!/usr/bin/env node
'use strict';
/**
 * Dashboard, Recordings card: the menus and "Save for every slot" stay off until the saved values are read. A failed or
 * timed-out read says so in dash-recordings-status and leaves Save off (it used to leave both menus at Public, and Save
 * then wrote Public over every slot). A read that works shows the saved values and turns Save on. Runs the real
 * functions from public/js/dashboard.js against a stub api().
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '../public/js/dashboard.js'), 'utf8');
const start = src.indexOf("/* ── Recordings: the account's VOD and clip visibility");
const end = src.indexOf("/* ── AI Moments from my streams: the channel's AI derivation switch");
assert.ok(start > 0 && end > start, 'the Recordings section is in dashboard.js');

const html = fs.readFileSync(path.join(__dirname, '../public/fragments/dashboard.html'), 'utf8');
for (const id of ['dash-vod-visibility', 'dash-clip-visibility', 'dash-recordings-save']) {
    assert.ok(new RegExp(`id="${id}"[^>]*\\sdisabled[\\s>]`).test(html), `${id} starts off in the page, before any read`);
}

function Select(value) {
    return { value, disabled: true, options: [{ text: 'Public' }, { text: 'Unlisted (link only)' }, { text: 'Private' }],
        get selectedIndex() { return ['public', 'unlisted', 'private'].indexOf(this.value); } };
}

function page() {
    const els = {
        'dash-vod-visibility': Select('public'),
        'dash-clip-visibility': Select('public'),
        'dash-recordings-save': { disabled: true },
        'dash-recordings-status': { textContent: '' },
    };
    const calls = [];
    const ctx = {
        currentUser: { id: 7 },
        toasts: [],
        document: { getElementById: (id) => els[id] || null },
        toast(msg, kind) { ctx.toasts.push([msg, kind]); },
        answer: null,
        api(p, opts) { calls.push([p, opts]); return ctx.answer(p, opts); },
    };
    vm.createContext(ctx);
    vm.runInContext(`${src.slice(start, end)}\nthis.load = loadRecordingVisibility; this.save = saveRecordingVisibility;`, ctx);
    return { els, calls, ctx };
}
const puts = (calls) => calls.filter(([, o]) => o && o.method === 'PUT');
const deferred = () => { let resolve, reject; const p = new Promise((a, b) => { resolve = a; reject = b; }); return { p, resolve, reject }; };

let failures = 0;
async function check(name, fn) {
    try { await fn(); console.log('  ✓', name); }
    catch (e) { failures++; console.log('  ✗', name, '\n     ', e.stack.split('\n').slice(0, 3).join('\n      ')); }
}

(async () => {
    await check('a failed read says it could not load, and Save cannot be pressed or send', async () => {
        const { els, calls, ctx } = page();
        ctx.answer = () => Promise.reject({ status: 500, message: 'Failed to get channel' });
        await ctx.load();
        assert.match(els['dash-recordings-status'].textContent, /Could not load/);
        assert.strictEqual(els['dash-recordings-save'].disabled, true, 'Save is off');
        assert.strictEqual(els['dash-vod-visibility'].disabled, true, 'the menus are off');
        els['dash-clip-visibility'].value = 'private';
        await ctx.save(); // pressed anyway (an old onclick, a script)
        assert.strictEqual(puts(calls).length, 0, 'nothing is written');
    });

    await check('a timed-out read is a failed read', async () => {
        const { els, calls, ctx } = page();
        ctx.answer = () => Promise.reject(Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' }));
        await ctx.load();
        assert.match(els['dash-recordings-status'].textContent, /Could not load/);
        assert.strictEqual(els['dash-recordings-save'].disabled, true);
        await ctx.save();
        assert.strictEqual(puts(calls).length, 0);
    });

    await check('an answer with no channel row is not read as Public', async () => {
        const { els, ctx } = page();
        ctx.answer = () => Promise.resolve({});
        await ctx.load();
        assert.match(els['dash-recordings-status'].textContent, /Could not load/);
        assert.strictEqual(els['dash-recordings-save'].disabled, true);
    });

    await check('a read that works shows the saved values, turns Save on, and Save sends them', async () => {
        const { els, calls, ctx } = page();
        ctx.answer = (p, o) => Promise.resolve(o && o.method === 'PUT' ? { slots_following: 2 } : { user_id: 7, default_vod_visibility: 'private', default_clip_visibility: 'unlisted' });
        await ctx.load();
        assert.strictEqual(els['dash-vod-visibility'].value, 'private');
        assert.strictEqual(els['dash-clip-visibility'].value, 'unlisted');
        assert.strictEqual(els['dash-recordings-save'].disabled, false);
        assert.strictEqual(els['dash-recordings-status'].textContent, '');
        els['dash-clip-visibility'].value = 'private';
        await ctx.save();
        const sent = puts(calls);
        assert.strictEqual(sent.length, 1);
        assert.strictEqual(sent[0][1].body.default_vod_visibility, 'private', 'the saved VOD choice is kept');
        assert.strictEqual(sent[0][1].body.default_clip_visibility, 'private');
        assert.strictEqual(els['dash-recordings-save'].disabled, false, 'Save is on again after it saved');
    });

    await check('a row made before the setting existed (NULL) reads as Public, as the server reads it', async () => {
        const { els, ctx } = page();
        ctx.answer = () => Promise.resolve({ user_id: 7, default_vod_visibility: null, default_clip_visibility: 'private' });
        await ctx.load();
        assert.strictEqual(els['dash-vod-visibility'].value, 'public');
        assert.strictEqual(els['dash-clip-visibility'].value, 'private');
        assert.strictEqual(els['dash-recordings-save'].disabled, false);
    });

    await check('a second read that fails turns Save off again', async () => {
        const { els, ctx } = page();
        ctx.answer = () => Promise.resolve({ default_vod_visibility: 'private', default_clip_visibility: 'private' });
        await ctx.load();
        assert.strictEqual(els['dash-recordings-save'].disabled, false);
        ctx.answer = () => Promise.reject({ status: 503 });
        await ctx.load();
        assert.strictEqual(els['dash-recordings-save'].disabled, true);
        assert.match(els['dash-recordings-status'].textContent, /Could not load/);
    });

    await check('an older read that answers late changes nothing', async () => {
        const { els, ctx } = page();
        const first = deferred();
        ctx.answer = () => first.p;
        const a = ctx.load();
        ctx.answer = () => Promise.resolve({ default_vod_visibility: 'private', default_clip_visibility: 'private' });
        await ctx.load();
        first.reject({ status: 504 });
        await a;
        assert.strictEqual(els['dash-recordings-save'].disabled, false, 'the newer, working read stands');
        assert.strictEqual(els['dash-recordings-status'].textContent, '');
        assert.strictEqual(els['dash-vod-visibility'].value, 'private');
    });

    await check('a read that answers after the account changed fills nothing in', async () => {
        const { els, ctx } = page();
        const slow = deferred();
        ctx.answer = () => slow.p;
        const a = ctx.load();
        ctx.currentUser = { id: 8 };
        slow.resolve({ default_vod_visibility: 'unlisted', default_clip_visibility: 'unlisted' });
        await a;
        assert.strictEqual(els['dash-recordings-save'].disabled, true);
        assert.strictEqual(els['dash-vod-visibility'].value, 'public', 'the other account\'s values are not shown');
    });

    await check('a double press sends once', async () => {
        const { calls, ctx } = page();
        const put = deferred();
        ctx.answer = (p, o) => (o && o.method === 'PUT' ? put.p : Promise.resolve({ default_vod_visibility: 'private', default_clip_visibility: 'private' }));
        await ctx.load();
        const one = ctx.save();
        const two = ctx.save();
        put.resolve({ slots_following: 1 });
        await Promise.all([one, two]);
        assert.strictEqual(puts(calls).length, 1);
    });

    if (failures) { console.log(`\n${failures} failed`); process.exit(1); }
    console.log('\nall passed');
})();

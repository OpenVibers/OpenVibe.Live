'use strict';
// AI viewers settings (the owner, follow-up): a save that fails puts the switch back and clears "Saving…".
//   - the dashboard's switches, sliders and choices and the Broadcast slot section's twins go back to what the server
//     holds (read again: a lost answer may hide a save that landed);
//   - when that cannot be read either, the switch goes back to the last saved state and says it is not known;
//   - a later change of the same switch, waiting or on its way, is newer and is not put back; nor is anything after
//     another account signed in;
//   - "Enable AI chat viewers" (dashboard and slot section) goes back the same way.
// The page's own code (public/js/ai-viewers.js) runs here on a small fake page built from the markup it writes.
//   node test/ai-viewers-save-failed-puts-back.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public/js/ai-viewers.js'), 'utf8');
const tick = () => new Promise((r) => setImmediate(r));
const settle = async () => { for (let i = 0; i < 10; i++) await tick(); };

function makePage() {
    const els = [];
    const byId = {};
    const camel = (s) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    const make = (tag, attrs) => {
        const el = { tag, type: attrs.type || '', id: attrs.id || '', dataset: {}, value: attrs.value || '', checked: 'checked' in attrs, indeterminate: false, disabled: false, hidden: false, textContent: '', className: '', style: {}, classList: { contains: () => false, add() {}, remove() {}, toggle() {} } };
        for (const [k, v] of Object.entries(attrs)) if (k.startsWith('data-')) el.dataset[camel(k.slice(5))] = v;
        return el;
    };
    // Every tag with an id or a form control in the markup becomes an element; the HTML is the page's own.
    const parse = (html) => {
        for (const m of html.matchAll(/<(input|select|textarea|b|span|output|div|p|details)\b([^>]*)>/g)) {
            const attrs = {};
            for (const a of m[2].matchAll(/([\w-]+)(?:="([^"]*)")?/g)) attrs[a[1]] = a[2] === undefined ? '' : a[2];
            if (!attrs.id && !['input', 'select', 'textarea'].includes(m[1])) continue;
            const el = make(m[1], attrs);
            els.push(el); if (el.id) byId[el.id] = el;
        }
    };
    const container = (id) => {
        let html = '';
        const el = make('div', { id });
        Object.defineProperty(el, 'innerHTML', { get: () => html, set: (v) => { html = v; parse(v); } });
        byId[id] = el;
        return el;
    };
    const matches = (el, sel) => {
        sel = sel.trim();
        let m;
        if ((m = /^\[data-skey="([^"]+)"\]$/.exec(sel))) return el.dataset.skey === m[1];
        if (sel === 'input[data-aiv-enabled]') return el.tag === 'input' && el.dataset.aivEnabled !== undefined;
        if ((m = /^#([\w-]+)$/.exec(sel))) return el.id === m[1];
        throw new Error(`the fake page does not know the selector ${sel}`);
    };
    const document = {
        getElementById: (id) => byId[id] || null,
        querySelectorAll: (sel) => els.filter((el) => sel.split(',').some((s) => matches(el, s))),
        addEventListener() {},
    };
    return { els, byId, container, document };
}

function boot() {
    const page = makePage();
    page.container('dash-aibot-card');
    page.container('aiv-settings-root');
    const slot = page.container('bc-ws-aiv');
    const timers = [];
    const toasts = [];
    const server = {
        config: { enabled: 0, use_shared_key: 1, daily_budget_cents: 20 },
        settings: { hear_enabled: false, vision_policy: 'when_addressed', roster_size: 3, bot_to_bot_ratio: 0.3, count_ai_viewers: true, slots: {} },
    };
    const calls = [];
    const net = { put: null, get: null };   // per-test answers: a function (body) → data, or one that throws
    const answer = () => JSON.parse(JSON.stringify({ config: server.config, settings: server.settings, local_ai: { on: false, sentence: '' }, schema: SCHEMA, status: {}, budget: null }));
    const ctx = {
        document: page.document,
        addEventListener() {},
        currentUser: { id: 7 },
        toast: (msg, kind) => toasts.push([kind, msg]),
        esc: (s) => String(s),
        console,
        setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
        clearTimeout: () => {},
        setInterval: () => 0,
        clearInterval: () => {},
        api: async (p, opts = {}) => {
            const method = opts.method || 'GET';
            calls.push([method, p, opts.body]);
            const h = method === 'PUT' ? net.put : net.get;
            if (h) return h(opts.body, answer);
            if (method === 'PUT') {
                if (opts.body.settings) Object.assign(server.settings, opts.body.settings);
                if (opts.body.enabled !== undefined) server.config.enabled = opts.body.enabled;
            }
            return answer();
        },
    };
    ctx.window = ctx;
    vm.createContext(ctx);
    vm.runInContext(SOURCE, ctx);
    // The debounce: the 600 ms save timers run when the test says so.
    const flush = async () => { const due = timers.splice(0).filter((t) => t.ms === 600); for (const t of due) t.fn(); await settle(); };
    return { ctx, page, slot, server, net, calls, toasts, flush };
}

const SCHEMA = [
    { key: 'hear_enabled', type: 'bool' },
    { key: 'vision_policy', type: 'enum', values: ['off', 'thumbnail', 'when_addressed', 'periodic'] },
    { key: 'roster_size', type: 'int', min: 0, max: 12 },
    { key: 'bot_to_bot_ratio', type: 'num', min: 0, max: 0.8 },
];
const failingPut = () => { throw new Error('Failed to save AI viewer config'); };

(async () => {
    const open = async () => {
        const t = boot();
        await t.ctx.loadAiViewers();
        await t.ctx.aivRenderSlotSection(t.slot, 42);
        return t;
    };
    const controls = (t, key) => t.ctx.document.querySelectorAll(`[data-skey="${key}"]`);
    const state = (t) => t.page.byId['aiv-save-state'].textContent;
    // The streamer flips a switch on every place that shows it (as the browser does on the one they touched).
    const flip = (t, key, on) => { for (const el of controls(t, key)) el.checked = on; t.ctx.aivSet(key, on); };

    // ── The switch the card names: "Hear the stream", saved and refused ──
    {
        const t = await open();
        const hear = controls(t, 'hear_enabled');
        assert.strictEqual(hear.length, 2, 'the dashboard and the slot section both show "Hear the stream"');
        assert.ok(hear.every((el) => el.checked === false), 'off as the server holds it');
        flip(t, 'hear_enabled', true);
        assert.strictEqual(state(t), 'Saving…');
        t.net.put = failingPut;
        await t.flush();
        assert.ok(t.toasts.some(([k]) => k === 'error'), 'the failed save says so');
        assert.ok(hear.every((el) => el.checked === false && !el.indeterminate), `a failed save leaves the switch where the streamer moved it (${hear.map((el) => el.checked)})`);
        assert.strictEqual(state(t), '', 'a failed save still says "Saving…"');
        assert.strictEqual(t.server.settings.hear_enabled, false);
        const putAt = t.calls.findIndex(([m]) => m === 'PUT');
        assert.ok(t.calls.slice(putAt + 1).some(([m, p]) => m === 'GET' && p === '/ai-viewers/config'), 'what the server holds is read again after the failed save');
    }

    // ── Sliders and choices go back too, with the number beside them ──
    {
        const t = await open();
        for (const el of controls(t, 'roster_size')) el.value = '9';
        t.ctx.aivSet('roster_size', 9);
        for (const el of controls(t, 'vision_policy')) el.checked = el.value === 'periodic';
        t.ctx.aivSet('vision_policy', 'periodic');
        for (const el of controls(t, 'bot_to_bot_ratio')) el.value = '0.7';
        t.ctx.aivSet('bot_to_bot_ratio', 0.7);
        t.net.put = failingPut;
        await t.flush();
        assert.ok(controls(t, 'roster_size').every((el) => String(el.value) === '3'), 'the viewers slider goes back to 3');
        assert.strictEqual(String(t.page.byId['aivs-roster_size-val'].textContent), '3', 'the dashboard number beside it says 3');
        assert.strictEqual(String(t.page.byId['aivslot-roster-val'].textContent), '3', 'the slot section number beside it says 3');
        assert.strictEqual(t.page.byId['aivslot-ratio-val'].textContent, '30%', 'the slot section ratio says 30%');
        const picked = controls(t, 'vision_policy').filter((el) => el.type === 'radio' && el.checked).map((el) => el.value);
        assert.deepStrictEqual(picked, ['when_addressed'], 'the slot section choice goes back');
    }

    // ── The slot switch goes back ──
    {
        const t = await open();
        const box = controls(t, 'slots')[0];
        assert.ok(box && box.checked, 'the slot is on');
        box.checked = false; t.ctx.aivSetSlot(42, false);
        t.net.put = failingPut;
        await t.flush();
        assert.strictEqual(box.checked, true, 'a failed slot save leaves the slot switch off');
    }

    // ── LATE: the answer was lost but the save landed: the switch shows what the server holds ──
    {
        const t = await open();
        flip(t, 'hear_enabled', true);
        t.net.put = (body) => { Object.assign(t.server.settings, body.settings); throw new Error('Network error'); };
        await t.flush();
        assert.ok(controls(t, 'hear_enabled').every((el) => el.checked === true), 'a save that landed is not shown as undone');
        assert.strictEqual(state(t), '');
    }

    // ── AN ERROR READ AS "NONE": the save failed and the server cannot be read either ──
    {
        const t = await open();
        flip(t, 'hear_enabled', true);
        t.net.put = failingPut;
        t.net.get = () => { throw new Error('offline'); };
        await t.flush();
        assert.ok(controls(t, 'hear_enabled').every((el) => el.checked === false && el.indeterminate === true), 'back to the last saved state, marked as not known');
        assert.ok(/Not known right now/.test(state(t)), `the line says it is not known (${state(t)})`);
    }

    // ── TWICE: a newer change of the same switch is on its way when the older save fails ──
    {
        const t = await open();
        flip(t, 'hear_enabled', true);
        let release;
        const held = new Promise((r) => { release = r; });
        let n = 0;
        t.net.put = async (body, answer) => { n++; if (n === 1) { await held; throw new Error('timeout'); } Object.assign(t.server.settings, body.settings); return answer(); };
        const first = t.flush();
        await settle();
        flip(t, 'hear_enabled', false); flip(t, 'hear_enabled', true);   // off, then on again: waiting to be sent
        release(); await first;
        assert.ok(controls(t, 'hear_enabled').every((el) => el.checked === true), 'the older failed save put back a newer change');
        assert.strictEqual(state(t), 'Saving…', 'the newer change is still waiting: "Saving…" stays');
        await t.flush();
        assert.strictEqual(t.server.settings.hear_enabled, true);
        assert.strictEqual(state(t), 'Saved ✓');
    }

    // ── CHANGED WHILE IT WAITED: another account signed in before the failure came back ──
    {
        const t = await open();
        flip(t, 'hear_enabled', true);
        t.net.put = async () => { t.ctx.currentUser = { id: 8 }; throw new Error('timeout'); };
        await t.flush();
        assert.ok(controls(t, 'hear_enabled').every((el) => el.checked === true), 'a failure for the last account changed this one\'s fields');
    }

    // ── THE TWIN PATH: "Enable AI chat viewers" on the dashboard and the slot section ──
    {
        const t = await open();
        const boxes = t.ctx.document.querySelectorAll('#aiv-enabled, input[data-aiv-enabled]');
        assert.strictEqual(boxes.length, 2, 'both Enable switches are found');
        for (const el of boxes) el.checked = true;
        t.net.put = failingPut;
        await t.ctx.aivSetEnabled(true);
        assert.ok(boxes.every((el) => el.checked === false && !el.indeterminate), `a failed Enable leaves the switch on (${boxes.map((el) => el.checked)})`);
        // Two clicks: the first fails after the second went out; the second one's answer stands.
        let release;
        const held = new Promise((r) => { release = r; });
        let n = 0;
        t.net.put = async (body, answer) => { n++; if (n === 1) { await held; throw new Error('timeout'); } t.server.config.enabled = body.enabled; return answer(); };
        for (const el of boxes) el.checked = true;
        const first = t.ctx.aivSetEnabled(true);
        await settle();
        await t.ctx.aivSetEnabled(true);
        release(); await first; await settle();
        assert.ok(boxes.every((el) => el.checked === true), 'an older failed Enable put back a newer one that was saved');
        // Unreadable after a failure: marked as not known.
        t.net.put = failingPut; t.net.get = () => { throw new Error('offline'); };
        for (const el of boxes) el.checked = false;
        await t.ctx.aivSetEnabled(false);
        assert.ok(boxes.every((el) => el.checked === true && el.indeterminate === true), 'an unreadable Enable is marked as not known');
    }

    console.log('ai-viewers-save-failed-puts-back: ok');
})().catch((e) => { console.error(e); process.exit(1); });

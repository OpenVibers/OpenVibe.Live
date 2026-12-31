'use strict';
// AI viewers settings (the owner, follow-up): a save that fails puts the switch back and clears "Saving…".
//   - the dashboard's switches, sliders and choices and the Broadcast slot section's twins go back to what the server
//     holds (read again: a lost answer may hide a save that landed);
//   - when that cannot be read either, the switch goes back to the last saved state and says it is not known;
//   - a later change of the same switch, waiting or on its way, is newer and is not put back; nor is anything after
//     another account signed in;
//   - "Enable AI chat viewers" (dashboard and slot section) goes back the same way;
//   - a field typed into while the failed save's read was out is a newer draft and stays (typing-during-recovery);
//   - an older Enable success that lands after a newer click was settled paints nothing (late-enable-success);
//   - a read sent before a later save's answer does not become the last saved state (stale-baseline);
//   - "Nothing leaves this computer" turned off while a failed save's read is out stays off (local-during-recovery);
//   - a confirmed save whose answer lands after a failed Enable's reread stays the last saved state (enable-between-saves);
//   - an older save's late success does not replace a newer save's "Not known…" with "Saved ✓" (late-saved-label);
//   - "Nothing leaves this computer" turned off and answered after an Enable that still showed it on stays off (local-before-commit);
//   - "Nothing leaves this computer" turned off while a refused save's recovery read, sent after it, still saw it on
//     stays off, whether that read comes back before or after the local save's answer (recovery-straddles-commit);
//   - a refused Enable or setting while an older one is still on its way reads the server only once that older one
//     answered, and shows what it landed (older-write-lands-after);
//   - an Enable that saved while an older one was still on its way reads the server once both answered, and shows
//     what landed last; the older answer paints nothing (older-write-lands-after::both-success).
// The page's own code (public/js/ai-viewers.js) runs here on a small fake page built from the markup it writes.
//   node test/ai-viewers-save-failed-puts-back.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public/js/ai-viewers.js'), 'utf8');
// The dashboard's "Nothing leaves this computer" block, as the page's fragment has it.
const LOCAL_HTML = (() => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public/fragments/dashboard.html'), 'utf8');
    const m = /<select id="aiv-keymode"[\s\S]*?<\/select>[\s\S]*?<div id="aiv-local"[\s\S]*?id="aiv-local-rests"[^>]*>/.exec(html);
    if (!m) throw new Error('the dashboard fragment has no local-only block');
    return m[0];
})();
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
    const listeners = [];
    const document = {
        getElementById: (id) => byId[id] || null,
        querySelectorAll: (sel) => els.filter((el) => sel.split(',').some((s) => matches(el, s))),
        addEventListener: (type, fn) => listeners.push([type, fn]),
    };
    // The browser's input event: what the streamer's typing or dragging sends before any change event.
    const input = (el) => { for (const [type, fn] of listeners) if (type === 'input') fn({ target: el }); };
    return { els, byId, container, document, input };
}

function boot() {
    const page = makePage();
    page.container('dash-aibot-card');
    page.container('aiv-settings-root');
    const slot = page.container('bc-ws-aiv');
    page.container('aiv-panel-budget').innerHTML = LOCAL_HTML;
    const timers = [];
    const toasts = [];
    const server = {
        config: { enabled: 0, use_shared_key: 1, daily_budget_cents: 20 },
        settings: { hear_enabled: false, vision_policy: 'when_addressed', roster_size: 3, bot_to_bot_ratio: 0.3, count_ai_viewers: true, channel_personality: 'old', slots: {} },
    };
    const calls = [];
    const net = { put: null, get: null };   // per-test answers: a function (body) → data, or one that throws
    const answer = () => JSON.parse(JSON.stringify({ config: server.config, settings: server.settings, local_ai: { on: !!server.settings.local_only, sentence: server.settings.local_only ? 'Nothing leaves this computer.' : 'Some jobs may use the site.' }, schema: SCHEMA, status: {}, budget: null }));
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
    { key: 'channel_personality', type: 'str' },
];
const failingPut = () => { throw new Error('Failed to save AI viewer config'); };

// A promise that never settles empties the event loop and node exits 0 with nothing checked: that is a failure.
let finished = false;
process.on('exit', (code) => { if (!finished && code === 0) { console.error('ai-viewers-save-failed-puts-back: stopped before the end (a promise never settled)'); process.exitCode = 1; } });

(async () => {
    const open = async (prep) => {
        const t = boot();
        if (prep) prep(t);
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
        const second = t.ctx.aivSetEnabled(true);                              // saved; it reads again once the first answered
        await settle();
        release(); await first; await second; await settle();
        assert.ok(boxes.every((el) => el.checked === true), 'an older failed Enable put back a newer one that was saved');
        // Unreadable after a failure: marked as not known.
        t.net.put = failingPut; t.net.get = () => { throw new Error('offline'); };
        for (const el of boxes) el.checked = false;
        await t.ctx.aivSetEnabled(false);
        assert.ok(boxes.every((el) => el.checked === true && el.indeterminate === true), 'an unreadable Enable is marked as not known');
    }

    // A promise the test lets go of when it says so.
    const gate = () => { let release; const held = new Promise((r) => { release = r; }); return { held, release }; };

    // ── typing-during-recovery: a text setting typed into while the failed save's read is out stays as typed ──
    for (const typed of [true, false]) {
        const t = await open();
        const box = t.page.byId['aivs-channel_personality'];
        assert.ok(box && box.dataset.skey === 'channel_personality', 'the personality field is on the page');
        box.value = 'first'; t.ctx.aivSet('channel_personality', 'first');          // typed "first" and left the field
        t.net.put = failingPut;
        const read = gate();
        t.net.get = async (body, answer) => { const a = answer(); await read.held; return a; };
        await t.flush();                                                         // the save failed; the read is held
        if (typed) { box.value = 'second'; t.page.input(box); }                  // typing again, no blur yet
        read.release(); await settle();
        if (typed) {
            assert.strictEqual(box.value, 'second', 'a newer draft typed while the read was out was replaced by the old saved text');
            t.net.put = null; t.net.get = null;
            t.ctx.aivSet('channel_personality', 'second');                         // now the field is left: it is sent
            await t.flush();
            assert.strictEqual(t.server.settings.channel_personality, 'second', 'the draft is saved once the field is left');
        } else {
            assert.strictEqual(box.value, 'old', 'an untouched field goes back to the saved text');
        }
    }

    // ── late-enable-success: On landed but its answer was held; Off landed with its answer lost ──
    for (const newerClick of [true, false]) {
        const t = await open();
        const boxes = t.ctx.document.querySelectorAll('#aiv-enabled, input[data-aiv-enabled]');
        const on = gate();
        let n = 0;
        t.net.put = async (body, answer) => {
            n++;
            t.server.config.enabled = body.enabled;
            if (n === 1) { const a = answer(); await on.held; return a; }
            throw new Error('Network error');
        };
        for (const el of boxes) el.checked = true;
        const first = t.ctx.aivSetEnabled(true);
        await settle();
        let second = null;
        if (newerClick) {
            for (const el of boxes) el.checked = false;
            second = t.ctx.aivSetEnabled(false);                                    // landed, answer lost: read again once On answered
            await settle();
            assert.ok(boxes.every((el) => el.checked === false), 'off as the streamer moved it while On is still out');
        }
        t.toasts.length = 0;
        on.release(); await first; await second; await settle();
        const enabledToast = t.toasts.some(([k, m]) => k === 'success' && /enabled/.test(m));
        if (newerClick) {
            assert.strictEqual(t.server.config.enabled, 0);
            assert.ok(boxes.every((el) => el.checked === false), `an older Enable answer turned both switches back on (${boxes.map((el) => el.checked)})`);
            assert.ok(!enabledToast, 'an older Enable answer said "enabled" while the server has them off');
        } else {
            assert.ok(boxes.every((el) => el.checked === true && !el.indeterminate), 'with no newer click the Enable answer stands');
            assert.ok(enabledToast, 'with no newer click it says so');
        }
    }

    // ── stale-baseline: a read sent before a later save's answer is not the last saved state ──
    for (const savedFive of [true, false]) {
        const t = await open();
        const move = (v) => { for (const el of controls(t, 'roster_size')) el.value = String(v); t.ctx.aivSet('roster_size', v); };
        let n = 0, g = 0;
        const read = gate();
        t.net.put = (body, answer) => {
            n++;
            if (n === 1 || (n === 2 && !savedFive) || n === 3) throw new Error('Failed to save AI viewer config');
            Object.assign(t.server.settings, body.settings); return answer();
        };
        t.net.get = async (body, answer) => { g++; if (g === 1) { const a = answer(); await read.held; return a; } throw new Error('offline'); };
        move(9); await t.flush();                                                // refused; its read (roster 3) is held
        if (savedFive) { move(5); await t.flush(); assert.strictEqual(t.server.settings.roster_size, 5); }
        read.release(); await settle();                                          // the old read comes back now
        n = 2;
        move(7); await t.flush();                                                // refused, and the server cannot be read
        const want = savedFive ? '5' : '3';
        assert.ok(controls(t, 'roster_size').every((el) => String(el.value) === want), `the sliders go back to the last confirmed ${want} (${controls(t, 'roster_size').map((el) => el.value)})`);
        assert.strictEqual(String(t.page.byId['aivs-roster_size-val'].textContent), want);
        assert.strictEqual(String(t.page.byId['aivslot-roster-val'].textContent), want);
        assert.ok(/Not known right now/.test(state(t)), `the line says it is not known (${state(t)})`);
    }

    const fails = (msg) => { throw new Error(msg); };

    // ── local-during-recovery: "Nothing leaves this computer" turned off while a failed save's read is out ──
    for (const local of ['answered', 'on its way', 'none']) {
        const computer = (t) => { t.server.config.use_shared_key = 0; Object.assign(t.server.settings, { byo: { provider: 'node', machine: 'any' }, local_only: true }); };
        const t = await open(computer);
        const box = t.page.byId['aiv-local-only'];
        assert.strictEqual(t.page.byId['aiv-keymode'].value, 'computer');
        assert.ok(box.checked, 'on as the server holds it');
        const read = gate();
        t.net.put = failingPut;
        t.net.get = async (body, answer) => { const a = answer(); await read.held; return a; };   // the read says: on
        for (const el of controls(t, 'roster_size')) el.value = '9';
        t.ctx.aivSet('roster_size', 9);
        await t.flush();                                                         // refused; its read is held
        let saving = null;
        const putLocal = gate();
        if (local !== 'none') {
            t.net.put = async (body, answer) => {
                Object.assign(t.server.settings, body.settings);
                const a = answer();
                if (local === 'on its way') await putLocal.held;
                return a;
            };
            box.checked = false;
            saving = t.ctx.aivSetLocalOnly(box);
            await settle();
        }
        read.release(); await settle();                                          // the old read comes back now
        if (local === 'none') {
            assert.ok(box.checked && !box.indeterminate, 'with no local change the read stands: on');
            continue;
        }
        assert.strictEqual(t.server.settings.local_only, false);
        assert.strictEqual(box.checked, false, `an older read turned "Nothing leaves this computer" back on while the server has it off (${local})`);
        putLocal.release(); await saving; await settle();
        assert.strictEqual(box.checked, false, `off as the server holds it (${local})`);
        assert.strictEqual(t.page.byId['aiv-local-sends'].textContent, 'Some jobs may use the site.');
        assert.ok(controls(t, 'roster_size').every((el) => String(el.value) === '3'), 'the refused slider is back at 3');
    }

    // ── local-before-commit: "Nothing leaves this computer" turned off, held before (or after) the server applies it,
    //    while an Enable is answered with the switch still on; the local save's own answer then comes last ──
    for (const hold of ['before', 'before, read fails', 'after', 'none']) {
        const computer = (t) => { t.server.config.use_shared_key = 0; Object.assign(t.server.settings, { byo: { provider: 'node', machine: 'any' }, local_only: true }); };
        const t = await open(computer);
        const box = t.page.byId['aiv-local-only'];
        assert.ok(box.checked, 'on as the server holds it');
        const putLocal = gate();
        t.net.put = async (body, answer) => {
            if (body.enabled !== undefined) { t.server.config.enabled = body.enabled; return answer(); }
            if (hold.startsWith('before')) await putLocal.held;                 // not applied yet
            Object.assign(t.server.settings, body.settings);
            const a = answer();
            if (hold === 'after') await putLocal.held;                           // applied, its answer held
            return a;
        };
        let saving = null;
        if (hold !== 'none') { box.checked = false; saving = t.ctx.aivSetLocalOnly(box); await settle(); }
        const enabling = t.ctx.aivSetEnabled(true);                              // answered first; reads again once the local save answered
        await settle();
        if (hold === 'before, read fails') t.net.get = () => fails('offline');
        putLocal.release(); await saving; await enabling; await settle();
        const sends = t.page.byId['aiv-local-sends'].textContent;
        if (hold === 'none') {
            assert.ok(box.checked && !box.indeterminate, 'with no local change the switch stays on');
            assert.strictEqual(sends, 'Nothing leaves this computer.');
            continue;
        }
        assert.strictEqual(t.server.settings.local_only, false);
        assert.ok(!box.checked && !box.indeterminate, `the Enable answer sent after the local save turned the switch back on (${hold})`);
        assert.strictEqual(sends, 'Some jobs may use the site.', `the words still say nothing leaves (${hold})`);
        assert.ok(t.ctx.document.querySelectorAll('#aiv-enabled, input[data-aiv-enabled]').every((el) => el.checked), 'Enable stays on');
    }

    // ── recovery-straddles-commit: "Nothing leaves this computer" turned off and held before the server applies it;
    //    a refused save's recovery read, sent after it, reads the switch still on and comes back before (or after) the
    //    local save is applied and answered ──
    for (const release of ['after', 'before', 'none']) {
        const computer = (t) => { t.server.config.use_shared_key = 0; Object.assign(t.server.settings, { byo: { provider: 'node', machine: 'any' }, local_only: true }); };
        const t = await open(computer);
        const box = t.page.byId['aiv-local-only'];
        assert.ok(box.checked, 'on as the server holds it');
        const putLocal = gate(), read = gate();
        t.net.put = async (body, answer) => {
            if (body.settings.local_only === undefined) fails('Failed to save AI viewer config');
            await putLocal.held;                                                 // not applied yet
            Object.assign(t.server.settings, body.settings);
            return answer();
        };
        let g = 0;
        t.net.get = async (body, answer) => { g++; const a = answer(); if (g === 1) await read.held; return a; };
        let saving = null;
        if (release !== 'none') { box.checked = false; saving = t.ctx.aivSetLocalOnly(box); await settle(); }
        for (const el of controls(t, 'roster_size')) el.value = '9';
        t.ctx.aivSet('roster_size', 9);
        await t.flush();                                                         // refused; its read (switch on) is held
        if (release !== 'after') { read.release(); await settle(); }
        putLocal.release(); await saving; await settle();                        // applied, and its success delivered
        if (release === 'after') { read.release(); await settle(); }
        const sends = t.page.byId['aiv-local-sends'].textContent;
        assert.ok(controls(t, 'roster_size').every((el) => String(el.value) === '3'), `the refused slider is back at 3 (${release})`);
        if (release === 'none') {
            assert.ok(box.checked && !box.indeterminate, 'with no local change the read stands: on');
            assert.strictEqual(sends, 'Nothing leaves this computer.');
            continue;
        }
        assert.strictEqual(t.server.settings.local_only, false);
        assert.ok(!box.checked && !box.indeterminate, `a recovery read from before the local save turned the switch back on (${release})`);
        assert.strictEqual(sends, 'Some jobs may use the site.', `the words still say nothing leaves (${release})`);
    }

    // ── enable-between-saves:a confirmed 5 whose answer lands after a failed Enable's reread stays confirmed ──
    for (const savedFive of [true, false]) {
        const t = await open();
        const move = (v) => { for (const el of controls(t, 'roster_size')) el.value = String(v); t.ctx.aivSet('roster_size', v); };
        const five = gate();
        t.net.put = async (body, answer) => {
            if (body.enabled !== undefined) fails('Failed to save AI viewer config');
            if (body.settings.roster_size === 5) { Object.assign(t.server.settings, body.settings); const a = answer(); await five.held; return a; }
            fails('Network error');
        };
        if (savedFive) { move(5); await t.flush(); }                             // landed; its answer is held
        const enable = t.ctx.aivSetEnabled(true);                                // refused; its reread waits for the 5 still out
        await settle();
        five.release(); await enable; await settle();                            // the older answer comes back, then the reread
        t.net.get = () => fails('offline');
        move(7); await t.flush();                                                // refused, and the server cannot be read
        const want = savedFive ? '5' : '3';
        assert.ok(controls(t, 'roster_size').every((el) => String(el.value) === want), `the sliders go back to the last confirmed ${want} (${controls(t, 'roster_size').map((el) => el.value)})`);
        assert.strictEqual(String(t.page.byId['aivs-roster_size-val'].textContent), want);
        assert.strictEqual(String(t.page.byId['aivslot-roster-val'].textContent), want);
        assert.ok(/Not known right now/.test(state(t)), `the line says it is not known (${state(t)})`);
    }

    // ── late-saved-label: an older save's success lands after a newer save failed unknown ──
    for (const lone of [true, false]) {
        const t = await open();
        const move = (v) => { for (const el of controls(t, 'roster_size')) el.value = String(v); t.ctx.aivSet('roster_size', v); };
        const older = gate();
        t.net.put = async (body, answer) => {
            if (body.settings.roster_size === 5) { Object.assign(t.server.settings, body.settings); const a = answer(); await older.held; return a; }
            fails('Network error');
        };
        t.net.get = () => fails('offline');
        move(5); await t.flush();                                                // its answer is held
        if (!lone) { move(7); await t.flush(); assert.strictEqual(state(t), 'Saving…', 'the refused 7 waits for the 5 still out'); }
        older.release(); await settle();
        if (lone) assert.strictEqual(state(t), 'Saved ✓', 'a lone success says Saved');
        else assert.ok(/Not known right now/.test(state(t)), `an older success replaced "Not known" (${state(t)})`);
    }

    // ── older-write-lands-after: an older save is still on its way when a newer one is refused; the recovery read
    //    must not be read before that older save lands, or the control shows what the server no longer holds ──
    for (const what of ['enable', 'setting']) {
        const t = await open();
        const older = gate();
        if (what === 'enable') {
            const boxes = t.ctx.document.querySelectorAll('#aiv-enabled, input[data-aiv-enabled]');
            t.net.put = async (body, answer) => {
                if (body.enabled === 1) { await older.held; t.server.config.enabled = 1; return answer(); }   // lands late
                throw new Error('Failed to save AI viewer config');                                           // refused
            };
            for (const el of boxes) el.checked = true;
            const first = t.ctx.aivSetEnabled(true);
            await settle();
            for (const el of boxes) el.checked = false;
            const second = t.ctx.aivSetEnabled(false);
            await settle();
            older.release(); await first; await second; await settle();
            assert.strictEqual(t.server.config.enabled, 1);
            assert.ok(boxes.every((el) => el.checked === true && !el.indeterminate), `the Enable switches show off while the server has AI viewers on (${boxes.map((el) => el.checked)})`);
        } else {
            const move = (v) => { for (const el of controls(t, 'roster_size')) el.value = String(v); t.ctx.aivSet('roster_size', v); };
            t.net.put = async (body, answer) => {
                if (body.settings.roster_size === 5) { await older.held; Object.assign(t.server.settings, body.settings); return answer(); }
                throw new Error('Failed to save AI viewer config');
            };
            move(5); await t.flush();                                                // on its way
            move(7); await t.flush();                                                // refused while 5 is out
            older.release(); await settle();
            assert.strictEqual(t.server.settings.roster_size, 5);
            assert.ok(controls(t, 'roster_size').every((el) => String(el.value) === '5'), `the sliders show what the server held before the older save landed (${controls(t, 'roster_size').map((el) => el.value)})`);
            assert.strictEqual(String(t.page.byId['aivs-roster_size-val'].textContent), '5');
            assert.strictEqual(String(t.page.byId['aivslot-roster-val'].textContent), '5');
        }
    }

    // ── older-write-lands-after::both-success: On is still on its way when Off saves and answers; once every write
    //    answered the Enable switches show what the server holds, and the older answer paints nothing itself ──
    for (const when of ['before commit', 'after commit', 'unreadable']) {
        const t = await open();
        const older = gate();
        const boxes = t.ctx.document.querySelectorAll('#aiv-enabled, input[data-aiv-enabled]');
        t.net.put = async (body, answer) => {
            if (body.enabled === 1) {
                if (when !== 'after commit') await older.held;                   // On lands after Off
                t.server.config.enabled = 1; const a = answer();
                if (when === 'after commit') await older.held;                   // On landed first; its answer is held
                return a;
            }
            t.server.config.enabled = body.enabled; return answer();            // Off saves and answers
        };
        if (when === 'unreadable') t.net.get = () => fails('offline');
        const from = t.calls.length;
        for (const el of boxes) el.checked = true;
        const first = t.ctx.aivSetEnabled(true);
        await settle();
        for (const el of boxes) el.checked = false;
        const second = t.ctx.aivSetEnabled(false);
        await settle();
        assert.ok(boxes.every((el) => el.checked === false), `Off's own answer shows off meanwhile (${when})`);
        older.release(); await first; await second; await settle();
        const want = when === 'after commit' ? 0 : 1;
        assert.strictEqual(t.server.config.enabled, want);
        if (when === 'unreadable') {
            assert.ok(boxes.every((el) => el.indeterminate), `an older click may have landed last and the server cannot be read: not known (${when})`);
            continue;
        }
        assert.ok(boxes.every((el) => el.checked === !!want && !el.indeterminate), `the Enable switches show ${want ? 'on' : 'off'} as the server holds it (${when}: ${boxes.map((el) => el.checked)})`);
        assert.strictEqual(t.calls.slice(from).filter(([m, p]) => m === 'GET' && p === '/ai-viewers/config').length, 1, `one reread once the writes answered (${when})`);
    }

    finished = true;
    console.log('ai-viewers-save-failed-puts-back: ok');
})().catch((e) => { console.error(e); process.exit(1); });

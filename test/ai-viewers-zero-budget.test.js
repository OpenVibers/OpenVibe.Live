'use strict';
// A $0 daily budget for AI viewers on the site's AI means they spend nothing (12-24 audit). On the real test database:
//   - a saved budget is $0 to $100: 0, nonsense and less than 0 are $0 (no budget, never raised to a 1¢ one that
//     runs), more than $100 is $100
//   - unrelated-save-keeps-no-budget (12-27 review): the dashboard's own code (public/js/ai-viewers.js, loaded here with
//     a small stand-in page) saving an unrelated change through the real PUT /api/ai-viewers/config leaves a stored $0
//     or none as it is and quiet; GET says none as null, not the 20¢ a new channel starts with; a budget the streamer
//     types is saved and runs
//   - typed-budget-before-config-read (12-27 review): on a page just opened, a $0 or 35¢ typed before the first config
//     read answered is sent and saved; untouched it is not; a late read never paints over it, also after the save's
//     answer; a failed save keeps it for the retry with no "Saved"; another account never gets it, nor sees the last
//     one's budget from a save that answered after the switch
//   - a channel row saved before that with 0 (or none) on the site's AI is quiet: budgetStatus says 'no_budget', the
//     v3 status is silent, no look is reserved, and a look's run has no room
//   - the same 0 under their own key changes nothing (their provider's budget rules there)
//   - the agent-stream voice reads the same budget: $0 is spent, not "no limit"
//   node --import ./test/helpers/pg-preload.mjs test/ai-viewers-zero-budget.test.js
const assert = require('assert');

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    await db.setSetting('ai_enabled', 'true');
    await db.setSetting('ai_max_cost_usd_per_day', '100');
    const raw = db.getDb();
    const U = 991, OWN = 992;
    for (const [id, name] of [[U, 'zerobudget'], [OWN, 'ownkeyzero']]) {
        await raw.prepare('INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?)')
            .run(id, name, name, name.padEnd(32, 'k'));
        await db.ensureChannel(id);
    }
    const ai = require('../server/ai/ai-analysis');
    assert.strictEqual(await ai.sharedKeyReady(), true, 'the site\'s AI is on for this test');
    const budget = require('../server/ai/viewers/budget');
    const saved = async (id) => Number((await db.getChannelAiConfig(id)).daily_budget_cents);

    // ── What can be saved ──
    await db.upsertChannelAiConfig(U, { enabled: 1, use_shared_key: 1, daily_budget_cents: 0 });
    assert.strictEqual(await saved(U), 0, 'a $0 budget is saved as $0, not raised to a 1¢ budget that runs');
    assert.deepStrictEqual([(await budget.budgetStatus(U)).active, (await budget.budgetStatus(U)).reason], [false, 'no_budget'], 'a saved $0 is no budget');
    await db.upsertChannelAiConfig(U, { daily_budget_cents: -50 });
    assert.strictEqual(await saved(U), 0, 'a negative budget is saved as $0');
    await db.upsertChannelAiConfig(U, { daily_budget_cents: 'lots' });
    assert.strictEqual(await saved(U), 0, 'a budget that is not a number is saved as $0');
    await db.upsertChannelAiConfig(U, { daily_budget_cents: 999999 });
    assert.strictEqual(await saved(U), 10000, 'more than $100 is saved as $100');
    await db.upsertChannelAiConfig(U, { daily_budget_cents: 35 });
    assert.strictEqual(await saved(U), 35, 'a budget inside the range is kept');
    let st = await budget.budgetStatus(U);
    assert.deepStrictEqual([st.active, st.reason, st.capUsd], [true, null, 0.35], 'a 35¢ budget runs');

    // ── A row saved before the range, with 0 or nothing: quiet ──
    for (const legacy of [0, null]) {
        await raw.prepare('UPDATE channel_ai_config SET daily_budget_cents = ? WHERE user_id = ?').run(legacy, U);
        st = await budget.budgetStatus(U);
        assert.strictEqual(st.active, false, `a stored budget of ${legacy} on the site's AI is not active`);
        assert.strictEqual(st.reason, 'no_budget', `a stored budget of ${legacy}: the reason is no_budget, not ${st.reason}`);
        const v3 = await budget.status(U);
        assert.deepStrictEqual([v3.mode, v3.active], ['silent', false], `a stored budget of ${legacy}: the v3 status is silent`);
        assert.strictEqual(await budget.reserveLook(U), null, `a stored budget of ${legacy}: no look is reserved`);
    }

    // A look admitted under a real budget has no room once the stored budget reads 0 (a row changed under it).
    await db.upsertChannelAiConfig(U, { daily_budget_cents: 500 });
    const look = await budget.reserveLook(U);
    assert.ok(look, 'a $5 budget reserves a look');
    await raw.prepare('UPDATE channel_ai_config SET daily_budget_cents = 0 WHERE user_id = ?').run(U);
    assert.strictEqual(await look.begin({ role: 'vision' }), null, 'with the budget now 0, the look sends no run');
    look.close();

    // ── Their own key: Live puts no cap on it, so 0 changes nothing here ──
    await db.upsertChannelAiConfig(OWN, { enabled: 1, use_shared_key: 0, byo_in_ai: 1 });
    await raw.prepare('UPDATE channel_ai_config SET daily_budget_cents = 0 WHERE user_id = ?').run(OWN);
    st = await budget.budgetStatus(OWN);
    assert.deepStrictEqual([st.active, st.reason], [true, null], 'their own key with 0 still runs (billed by their provider)');

    // ── The agent-stream voice: a $0 allowance is spent ──
    const voice = require('../server/agent-streams/voice');
    await raw.prepare('UPDATE channel_ai_config SET daily_budget_cents = 0 WHERE user_id = ?').run(U);
    assert.strictEqual(await voice.allowanceSpent(U), true, 'a $0 allowance is spent');
    await db.upsertChannelAiConfig(U, { daily_budget_cents: 500 });
    assert.strictEqual(await voice.allowanceSpent(U), false, 'a $5 allowance with nothing spent is not');
    // unreadable-allowance (12-27): a ceiling or a spend that could not be read is no "no limit": the voice writes no
    // paid line, and is not marked as spent either.
    {
        let asked = 0;
        const w = new voice.Writer({ now: () => 1e12, generate: async () => { asked++; return 'The tests are green.'; } });
        const vrow = { managed_stream_id: 987654, user_id: U, mode: 'narrated', personality: 'calm', task: { title: 'A task' } };
        const realCfg = db.getChannelAiConfig, realCost = db.getAiCostTodayForUser;
        try {
            db.getChannelAiConfig = async () => { throw new Error('database unreachable'); };
            assert.strictEqual(await w.onStep(vrow, { title: 'Step', status: 'passed' }), null, 'an unreadable allowance writes no line');
            assert.strictEqual(await w.maybeIdle(vrow), null, 'an unreadable allowance writes no idle line');
            db.getChannelAiConfig = realCfg;
            db.getAiCostTodayForUser = async () => { throw new Error('database unreachable'); };
            assert.strictEqual(await w.onStep(vrow, { title: 'Step', status: 'passed' }), null, 'an unreadable spend writes no line');
        } finally { db.getChannelAiConfig = realCfg; db.getAiCostTodayForUser = realCost; }
        assert.strictEqual(asked, 0, `an allowance that could not be read asked the model for ${asked} paid lines`);
        assert.ok(!vrow.voice_paused, 'an unreadable allowance does not mark the voice as spent');
        assert.ok(await w.onStep(vrow, { title: 'Step', status: 'passed' }), 'readable again with room: the line is written');
        assert.strictEqual(asked, 1, 'readable again: one line asked for');
    }

    // ── unrelated-save-keeps-no-budget: the dashboard's own Save, through the real route ──
    const auth = require('../server/auth/auth');
    auth.requireAuth = (req, res, next) => {
        db.getUserById(Number(req.headers['x-test-user'] || 0)).then((u) => {
            if (!u) return res.status(401).json({ error: 'Authentication required' });
            req.user = u; req.authSource = 'network'; next();
        }).catch(next);
    };
    const fs = require('fs'), path = require('path'), vm = require('vm'), http = require('http'), express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/ai-viewers', require('../server/ai/viewers/routes'));
    const server = http.createServer(app).listen(0, '127.0.0.1');
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const request = (method, p, body) => new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: server.address().port, path: p, method, headers: { 'content-type': 'application/json', 'x-test-user': String(U) } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode, json }); });
        });
        req.on('error', reject);
        req.end(body === undefined ? undefined : JSON.stringify(body));
    });
    // The page: only the fields the AI viewers card's key and budget part needs; anything else is absent.
    const field = (value = '') => ({ dataset: {}, value, checked: false, disabled: false, textContent: '', innerHTML: '', hidden: false, indeterminate: false, style: {}, classList: { contains: () => false, add() {}, remove() {}, toggle() {} } });
    const page = { 'dash-aibot-card': field(), 'aiv-keymode': field('shared'), 'aiv-budget': field('0.20'), 'aiv-byo-url': field(''), 'aiv-byo-model': field('gpt-4o-mini'), 'aiv-byo-provider': field('openai') };
    const puts = [];
    let hold = null;   // while set, a PUT waits for it: a save on its way
    const ctx = {
        document: { getElementById: (id) => page[id] || null, querySelectorAll: () => [], addEventListener() {} },
        addEventListener() {},
        toast: () => {}, esc: (s) => String(s), console, setTimeout, clearTimeout, setInterval, clearInterval,
        api: async (p, opts = {}) => {
            const method = opts.method || 'GET';
            if (method === 'PUT') { puts.push(opts.body); if (hold) await hold; }
            const r = await request(method, `/api${p}`, opts.body);
            if (r.status >= 400) throw new Error((r.json && r.json.error) || `HTTP ${r.status}`);
            return r.json;
        },
    };
    ctx.window = ctx;
    vm.createContext(ctx);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public/js/ai-viewers.js'), 'utf8'), ctx);
    const quietWarn = console.warn;
    console.warn = () => {};   // the cap sync to OpenVibe.AI has no AI to reach here
    try {
        // ── save-before-config: Save pressed while the first config read has not answered (or failed) ──
        // The field holds the page's own default (here the old 20¢); it is no budget the streamer chose and is not sent.
        await raw.prepare('UPDATE channel_ai_config SET daily_budget_cents = 0, use_shared_key = 1 WHERE user_id = ?').run(U);
        page['aiv-byo-model'].value = 'gpt-4o-mini';
        await ctx.saveAiViewers(null);
        assert.strictEqual(puts.length, 1, 'the dashboard saved once before its settings loaded');
        assert.ok(!('daily_budget_cents' in puts[0]), `a save before the settings loaded sent the field's default as a budget (${JSON.stringify(puts[0].daily_budget_cents)})`);
        assert.strictEqual(await saved(U), 0, 'a stored $0 is kept by a save before the settings loaded');
        assert.strictEqual((await budget.budgetStatus(U)).reason, 'no_budget', 'a stored $0 stays quiet after a save before the settings loaded');
        page['aiv-budget'].value = '0.20';
        for (const legacy of [0, null]) {
            await raw.prepare('UPDATE channel_ai_config SET daily_budget_cents = ?, use_shared_key = 1 WHERE user_id = ?').run(legacy, U);
            const got = await request('GET', '/api/ai-viewers/config');
            assert.strictEqual(got.json.config.daily_budget_cents, legacy, `GET says a stored ${legacy} as ${legacy}, not ${got.json.config.daily_budget_cents}`);
            await ctx.loadAiViewers();
            assert.strictEqual(page['aiv-budget'].value, legacy === null ? '' : '0.00', `a stored ${legacy} shows as ${JSON.stringify(page['aiv-budget'].value)}`);
            // An unrelated change: the model.
            page['aiv-byo-model'].value = legacy === null ? 'gpt-4.1-mini' : 'gpt-4o';
            puts.length = 0;
            await ctx.saveAiViewers(null);
            assert.strictEqual(puts.length, 1, 'the dashboard saved once');
            assert.ok(!('daily_budget_cents' in puts[0]), `an unrelated save sent the budget (${JSON.stringify(puts[0].daily_budget_cents)})`);
            assert.strictEqual((await db.getChannelAiConfig(U)).daily_budget_cents === null ? null : await saved(U), legacy, `a stored ${legacy} is kept by an unrelated save`);
            st = await budget.budgetStatus(U);
            assert.deepStrictEqual([st.active, st.reason], [false, 'no_budget'], `a stored ${legacy}: still quiet after an unrelated save`);
        }
        // The streamer types a budget: saved, and it runs.
        page['aiv-budget'].value = '0.35';
        await ctx.saveAiViewers(null);
        assert.strictEqual(puts.at(-1).daily_budget_cents, 35, 'a typed budget is sent');
        assert.strictEqual(await saved(U), 35, 'a typed budget is saved');
        assert.strictEqual((await budget.budgetStatus(U)).active, true, 'a typed positive budget runs');
        assert.strictEqual(page['aiv-budget'].value, '0.35', 'the field shows what was saved');
        // Saved again with no change: the budget is not sent again.
        await ctx.saveAiViewers(null);
        assert.ok(!('daily_budget_cents' in puts.at(-1)), 'an unchanged budget is not sent');
        // The streamer types $0: no budget, quiet.
        page['aiv-budget'].value = '0';
        await ctx.saveAiViewers(null);
        assert.strictEqual(await saved(U), 0, 'a typed $0 is saved as $0');
        assert.strictEqual((await budget.budgetStatus(U)).reason, 'no_budget', 'a typed $0 is quiet');
        // ── budget-edit-during-save: an unrelated save on its way, the streamer types 0.35, then the save answers $0 ──
        assert.strictEqual(page['aiv-budget'].value, '0.00', 'the field shows the saved $0');
        page['aiv-byo-model'].value = 'gpt-4.1';
        let release;
        hold = new Promise((r) => { release = r; });
        const onItsWay = ctx.saveAiViewers(null);
        page['aiv-budget'].value = '0.35';
        hold = null; release();
        await onItsWay;
        assert.ok(!('daily_budget_cents' in puts.at(-1)), 'the unrelated save did not carry the budget');
        assert.strictEqual(page['aiv-budget'].value, '0.35', `the save's answer wrote over a budget typed while it was on its way (${JSON.stringify(page['aiv-budget'].value)})`);
        assert.strictEqual(await saved(U), 0, 'the unrelated save kept the stored $0');
        await ctx.saveAiViewers(null);
        assert.strictEqual(puts.at(-1).daily_budget_cents, 35, 'the budget typed during the earlier save is sent by the next one');
        assert.strictEqual(await saved(U), 35, 'and saved');
        assert.strictEqual(page['aiv-budget'].value, '0.35', 'the field shows what was saved');

        // ── typed-budget-before-config-read (12-27 review): the field is enabled before the first config read answers ──
        // Each case is a fresh dashboard (a page just opened). What the streamer types there is a budget they chose: Save
        // sends it, a late read keeps it, a failed save keeps it for the retry, and nothing says "Saved" over a budget
        // that was not sent. A budget typed for one account is never sent for the next.
        const fresh = () => {
            const pg = { 'dash-aibot-card': field(), 'aiv-keymode': field('shared'), 'aiv-budget': field(''), 'aiv-byo-url': field(''), 'aiv-byo-model': field('gpt-4o-mini'), 'aiv-byo-provider': field('openai') };
            for (const [id, el] of Object.entries(pg)) el.id = id;
            const d = { page: pg, puts: [], toasts: [], docListeners: [], winListeners: [], getHold: null, putFails: 0 };
            const c = {
                document: { getElementById: (id) => pg[id] || null, querySelectorAll: () => [], addEventListener: (type, fn) => d.docListeners.push([type, fn]) },
                addEventListener: (type, fn) => d.winListeners.push([type, fn]),
                currentUser: { id: U },
                toast: (msg, kind) => d.toasts.push(`${kind}:${msg}`), esc: (x) => String(x), console, setTimeout, clearTimeout, setInterval, clearInterval,
                api: async (p, opts = {}) => {
                    const method = opts.method || 'GET';
                    if (method === 'PUT') { d.puts.push(opts.body); if (d.putFails > 0) { d.putFails--; throw new Error('Network down'); } if (d.putHold) await d.putHold; }
                    const hold = method === 'GET' ? d.getHold : null;
                    const r = await request(method, `/api${p}`, opts.body);
                    if (hold) await hold;   // the read answered on the server; its reply reaches the page late
                    if (r.status >= 400) throw new Error((r.json && r.json.error) || `HTTP ${r.status}`);
                    return r.json;
                },
            };
            c.window = c;
            vm.createContext(c);
            vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public/js/ai-viewers.js'), 'utf8'), c);
            d.ctx = c;
            // The streamer types into the field: the value changes and the page's input listeners hear it.
            d.type = (value) => { pg['aiv-budget'].value = value; for (const [t, fn] of d.docListeners) if (t === 'input') fn({ target: pg['aiv-budget'] }); };
            d.switchAccount = (id) => { c.currentUser = { id }; for (const [t, fn] of d.winListeners) if (t === 'openvibe-auth-changed') fn({ detail: { user: { id } } }); };
            d.holdReads = () => { let release; d.getHold = new Promise((r) => { release = r; }); return () => { d.getHold = null; release(); }; };
            return d;
        };
        const store = (cents) => raw.prepare('UPDATE channel_ai_config SET daily_budget_cents = ?, use_shared_key = 1 WHERE user_id = ?').run(cents, U);
        const lastBudget = (d) => d.puts.at(-1).daily_budget_cents;

        // A fresh $0 typed over a stored 35¢: sent, saved, quiet; the field shows the saved $0.
        await store(35);
        let d = fresh();
        d.type('0');
        await d.ctx.saveAiViewers(null);
        assert.strictEqual(lastBudget(d), 0, `a $0 typed before the settings loaded was not sent (${JSON.stringify(lastBudget(d))})`);
        assert.strictEqual(await saved(U), 0, 'a $0 typed before the settings loaded is saved');
        assert.strictEqual((await budget.budgetStatus(U)).reason, 'no_budget', 'a $0 typed before the settings loaded stops spend');
        assert.strictEqual(d.page['aiv-budget'].value, '0.00', `the field shows the saved $0, not ${JSON.stringify(d.page['aiv-budget'].value)}`);
        assert.deepStrictEqual(d.toasts, ['success:Saved'], 'one Saved, for a save that carried the budget');

        // A fresh 35¢ typed over a stored $0: sent, saved, runs.
        await store(0);
        d = fresh();
        d.type('0.35');
        await d.ctx.saveAiViewers(null);
        assert.strictEqual(lastBudget(d), 35, 'a 35¢ budget typed before the settings loaded is sent');
        assert.strictEqual(await saved(U), 35, 'and saved, not erased by the stored $0');
        assert.strictEqual((await budget.budgetStatus(U)).active, true, 'and it runs');
        assert.strictEqual(d.page['aiv-budget'].value, '0.35', 'the field shows the saved 35¢');

        // Untouched before the read: no budget sent, the stored $0 kept, the field then shows it.
        await store(0);
        d = fresh();
        await d.ctx.saveAiViewers(null);
        assert.ok(!('daily_budget_cents' in d.puts.at(-1)), 'an untouched field before the settings loaded is not sent');
        assert.strictEqual(await saved(U), 0, 'the stored $0 is kept');
        assert.strictEqual(d.page['aiv-budget'].value, '0.00', 'the save\'s answer shows the stored $0');

        // A late read: typed $0 while the first read was on its way; the read (35¢) does not paint over it, Save sends $0.
        await store(35);
        d = fresh();
        release = d.holdReads();
        let loading = d.ctx.loadAiViewers();
        d.type('0');
        release(); await loading;
        assert.strictEqual(d.page['aiv-budget'].value, '0', `the late read painted ${JSON.stringify(d.page['aiv-budget'].value)} over the typed $0`);
        await d.ctx.saveAiViewers(null);
        assert.strictEqual(lastBudget(d), 0, 'the $0 typed during the read is sent');
        assert.strictEqual(await saved(U), 0, 'and saved');

        // A late read after the save's answer: the read went out with 35¢ stored, the typed $0 was saved meanwhile; the
        // read's old 35¢ is not shown, and the next Save (nothing changed) keeps $0.
        await store(35);
        d = fresh();
        release = d.holdReads();
        loading = d.ctx.loadAiViewers();
        d.type('0');
        await d.ctx.saveAiViewers(null);
        assert.strictEqual(await saved(U), 0, 'the typed $0 is saved while the read is on its way');
        release(); await loading;
        assert.strictEqual(d.page['aiv-budget'].value, '0.00', `a read sent before the save painted ${JSON.stringify(d.page['aiv-budget'].value)} over the saved $0`);
        d.page['aiv-byo-model'].value = 'gpt-4o';
        await d.ctx.saveAiViewers(null);
        assert.ok(!('daily_budget_cents' in d.puts.at(-1)), 'the next unrelated Save does not send the budget');
        assert.strictEqual(await saved(U), 0, 'the saved $0 stays $0');
        d.page['aiv-byo-model'].value = 'gpt-4o-mini';

        // A failed save keeps the draft and says so; the retry sends it.
        await store(35);
        d = fresh();
        d.type('0');
        d.putFails = 1;
        await d.ctx.saveAiViewers(null);
        assert.deepStrictEqual(d.toasts, ['error:Network down'], 'a failed save says it failed, not Saved');
        assert.strictEqual(d.page['aiv-budget'].value, '0', 'the typed $0 stays in the field');
        assert.strictEqual(await saved(U), 35, 'nothing was saved');
        await d.ctx.saveAiViewers(null);
        assert.strictEqual(lastBudget(d), 0, `the retry sent ${JSON.stringify(lastBudget(d))}, not the typed $0`);
        assert.strictEqual(await saved(U), 0, 'the retry saved $0');

        // Another account: a budget typed for the last one is not sent for this one.
        await store(35);
        d = fresh();
        d.type('0');
        d.switchAccount(U + 100);
        await d.ctx.saveAiViewers(null);
        assert.ok(!('daily_budget_cents' in d.puts.at(-1)), `a budget typed for another account was sent (${JSON.stringify(lastBudget(d))})`);
        assert.strictEqual(await saved(U), 35, 'the stored budget is kept');

        // Another account while a save was on its way: its answer (the last account's budget) is not shown for this one.
        await store(35);
        d = fresh();
        d.type('0');
        let releasePut;
        d.putHold = new Promise((r) => { releasePut = r; });
        const putting = d.ctx.saveAiViewers(null);
        d.switchAccount(U + 100);
        d.putHold = null; releasePut();
        await putting;
        assert.strictEqual(await saved(U), 0, 'the save that went out for the first account is saved there');
        assert.strictEqual(d.page['aiv-budget'].value, '', `the first account's budget was shown for the next (${JSON.stringify(d.page['aiv-budget'].value)})`);
        await d.ctx.saveAiViewers(null);
        assert.ok(!('daily_budget_cents' in d.puts.at(-1)), `the next account's unrelated save sent a budget (${JSON.stringify(lastBudget(d))}) measured against the last one's`);
    } finally {
        console.warn = quietWarn;
        server.close();
    }

    console.log('ai-viewers-zero-budget: a $0 budget on the site\'s AI spends nothing; saved budgets are $0 to $100; an unrelated save keeps no budget: passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });

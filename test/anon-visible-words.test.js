'use strict';
// The Live-owned wording, not wire values, third-party content or identifiers. Run with node.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parse } = require('acorn');
const { Parser } = require('htmlparser2');
const ROOT = path.join(__dirname, '..');
const term = /\bguests?\b/i;
const visibleAttr = /^(?:alt|title|placeholder|aria-label|aria-description|aria-valuetext)$/;
const allowedMeaning = /\b(?:guest pass(?:es)?|(?:stream|call) guests?|guests? (?:on|in) (?:a|the) (?:stream|call))\b/gi;
const titlePrompts = new Map([
    ['server/streaming/title-ideas.js', 'and no made-up facts (no guests, numbers or events the past titles do not show).'],
    ['server/streaming/auto-title.js', "(no guests, numbers or events their titles do not show). Follow the streamer's own instructions when they give some."],
    ['server/streaming/title-suggestions.js', 'Give specific, short, plain titles resembling the creator’s language and style. Never invent a name, location, guest, time, number, event, topic or fact.'],
]);

function findings(file, input) {
    const wrong = [];
    const report = (value, line) => {
        if (term.test(value.replace(allowedMeaning, '')) && titlePrompts.get(file) !== value) wrong.push(`${file}:${line} ${value.trim().slice(0, 100)}`);
    };
    const html = (content, line) => {
        let script = null, style = false;
        const parser = new Parser({
            onopentag(name, attrs) {
                for (const [attr, value] of Object.entries(attrs)) {
                    if (visibleAttr.test(attr) || (name === 'input' && attr === 'value' && /^(submit|button|reset)$/i.test(attrs.type || '')) ||
                        (name === 'meta' && attr === 'content' && /(?:description|title)$/i.test(attrs.name || attrs.property || ''))) report(value, line);
                }
                if (name === 'script') script = !attrs.type || /^(?:module|(?:text|application)\/(?:java|ecma)script)$/i.test(attrs.type) ? '' : null;
                if (name === 'style') style = true;
            },
            ontext(value) {
                if (script !== null) script += value;
                else if (!style) report(value, line);
            },
            onclosetag(name) {
                if (name === 'script' && script !== null) { const value = script; script = null; js(value, line); }
                if (name === 'style') style = false;
            },
        });
        parser.end(content);
    };
    function js(source, offset = 1) {
        if (!term.test(source)) return;
        // Ignore the exact SSO hint expressions, not every occurrence of a bare UI label.
        if (file === 'server/auth/routes.js') source = source
            .replaceAll("res.cookie('ov_sso_hint', 'guest',", "res.cookie('ov_sso_hint', '',")
            .replaceAll("localStorage.setItem('ov_sso_hint','guest')", "localStorage.setItem('ov_sso_hint','')");
        if (file === 'public/js/app.js') source = source
            .replaceAll("_ssoHint() === 'guest'", "_ssoHint() === ''").replaceAll("_setSsoHint('guest')", "_setSsoHint('')");
        function visit(node, parent) {
            const value = node.type === 'Literal' && typeof node.value === 'string' ? node.value
                : node.type === 'TemplateLiteral' ? node.quasis.map(q => q.value.cooked ?? q.value.raw).join('…') : '';
            if (term.test(value)) {
                const code = (
                    (file === 'public/js/ov-navbar-live.js' && value === 'guest' && parent?.type === 'Property' && parent.key.name === 'id') ||
                    (file === 'server/admin/ban-rows.js' && value === 'guest' && parent?.type === 'ReturnStatement') ||
                    (file === 'public/js/broadcast.js' && value === 'bc-guest' && parent?.callee?.property?.name === 'toggle') ||
                    (file === 'public/js/popout-guests.js' && value === 'pc-guests') ||
                    (file === 'server/web/assets.js' && /^\/(?:js|css)\/popout-guests\.(?:js|css)$/.test(value))
                );
                if (!code) {
                    const line = offset + node.loc.start.line - 1;
                    if (/<\/?[a-z][^>]*>/i.test(value)) html(value, line);
                    else report(value, line);
                }
            }
            for (const v of Object.values(node)) {
                if (Array.isArray(v)) { for (const n of v) if (n && typeof n.type === 'string') visit(n, node); }
                else if (v && typeof v.type === 'string') visit(v, node);
            }
        }
        visit(parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowReturnOutsideFunction: true, locations: true }));
    }
    if (/\.js$/.test(file)) js(input);
    else if (/\.html$/.test(file)) html(input, 1);
    else {
        const prose = input.replace(/^[ \t]*```[^\n]*\n[\s\S]*?^[ \t]*```/gm, block => block.replace(/[^\n]/g, '')).replace(/`[^`\n]+`/g, '');
        prose.split('\n').forEach((line, i) => report(line, i + 1));
    }
    return wrong;
}
function from(dir) {
    return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap(entry => {
        if (['vendor', 'node_modules'].includes(entry.name)) return [];
        const file = path.posix.join(dir, entry.name);
        return entry.isDirectory() ? from(file) : /\.(?:html|js|md|txt)$/.test(file) && !/\.min\.js$/.test(file) ? [file] : [];
    });
}

assert.equal(findings('public/fragments/example.html', '<button aria-label="1 guest">3 guests</button>').length, 2);
assert.equal(findings('public/js/example.js', 'banner.textContent = "Browse as guest";').length, 1);
assert.equal(findings('server/example.js', 'const page = `<p>1 guest</p>`;').length, 1);
assert.equal(findings('docs/example.md', 'A guest can read this page.').length, 1);
assert.equal(findings('public/example.html', '<!-- guest --><button data-role="guest">Invite a stream guest or use a guest pass</button>').length, 0);
const errors = ['README.md', ...['public', 'server', 'docs'].flatMap(from)]
    .flatMap(file => findings(file, fs.readFileSync(path.join(ROOT, file), 'utf8')));
assert.deepEqual(errors, [], 'Visible Live copy uses anon/anons for people who are not signed in');
// The two chat-writing workflows get the wording in their real input, without contacting a provider.
(async () => {
    const calls = [];
    const module = { exports: {} };
    const src = fs.readFileSync(path.join(ROOT, 'server/ai/viewers/director.js'), 'utf8');
    vm.runInNewContext(src, { module, require(name) {
        // The director's typed context comes from its own allow-list module; only the AI call is stubbed.
        if (name === '../context/viewer-plan') return require(path.join(ROOT, 'server/ai/context/viewer-plan.js'));
        assert.equal(name, './ai-run');
        return { viewerRun: async (workflow, input) => { calls.push([workflow, input.stable]); return null; } };
    } });
    const viewer = module.exports;
    const long = 'x'.repeat(40000);
    await viewer.plan({ stableText: long });
    await viewer.quickReply({ stableText: long, bot: { username: 'fixture' } });
    assert.deepEqual(calls.map(([type]) => type), ['live.viewers.plan', 'live.viewers.reply']);
    for (const [, stable] of calls) {
        assert.match(stable, /^Call a viewer who is not signed in an anon \(plural: anons\)\.\nx/);
        assert.equal(stable.length, 40000);
    }
    console.log('anon wording: fragments, browser/server strings, prompts, discovery and docs checked');
})().catch(error => { console.error(error); process.exitCode = 1; });
